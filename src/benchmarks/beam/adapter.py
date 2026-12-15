"""BEAM (Tavakoli et al., ICLR 2026, arXiv 2510.27246), one size tier per run.

What the official protocol fixes, and how this adapter follows it:

* Data: the authors' repository at the commit pinned in pins.toml beside this file.
  For each conversation the chat file is the one their `answer_generation.py`
  reads: `chat_trunecated.json` (their spelling) where it exists, otherwise
  `chat.json`. Questions and rubrics come from
  `chats/<tier>/<n>/probing_questions/probing_questions.json`, the file their
  `run_evaluation.py` reads the rubric from. All 20 questions of every
  conversation in the tier are run.
* Scoring: the authors' `compute_metrics.py`, executed unmodified. For each
  question the adapter calls the same `evaluate_<ability>` function that
  `run_evaluation.py` dispatches to (the dispatch table is read from that file),
  handing it a stand-in for their model object whose `invoke` goes through the
  harness's recorded judge call. So the judge prompt
  (`unified_llm_judge_base_prompt` from the pinned `prompts.py`), the parsing of
  the judge's JSON, the averaging over rubric nuggets, the event-ordering
  alignment calls and the Kendall tau-b computation are all the authors' code.
  Judge model and temperature are read from the pinned `src/llm.py`
  (`gpt-4.1-mini`, temperature 0, nothing else set).
* Per-question score: what `report_results.py` reads. `tau_norm` for
  event_ordering, `llm_judge_score` (mean nugget score) for the other nine.
* Aggregation: as `report_results.py`: mean over a conversation's questions of
  one ability, then mean over conversations, per tier. The headline "Average" is
  the unweighted mean of the ten ability scores, as in the paper's Table 1.
  There is no cross-tier number and no pass rate.

What the protocol leaves free: the memory system, how a conversation is cut
into documents, the reader model, and the reader prompt. Those choices are in
this file and in the run config and are recorded in every trace.
PROTOCOL.md beside this file lists them, with every place the official code is
ambiguous and how this adapter reads it.
"""

from __future__ import annotations

import ast
import json
import re
import typing
from collections import defaultdict
from datetime import date
from importlib import metadata
from pathlib import Path

from scipy.stats import kendalltau

from protocol import official
from protocol.ledger import sha256_text
from protocol.transport import CallFailed
from protocol.types import Doc, JudgeOutcome, Question, Unit, call_to_judgecall

CODE = "beam_code"
CHATS = "beam_chats"
RUN_EVALUATION = (CODE, "src/evaluation/run_evaluation.py")
COMPUTE_METRICS = (CODE, "src/evaluation/compute_metrics.py")
REPORT_RESULTS = (CODE, "src/evaluation/report_results.py")
PROMPTS = (CODE, "src/prompts.py")
LLM = (CODE, "src/llm.py")
REQUIREMENTS = (CODE, "requirements.txt")
ANSWER_GENERATION = (CODE, "src/answer_probing_questions/answer_generation.py")
REFERENCE_ONLY = [REQUIREMENTS[1], ANSWER_GENERATION[1], "src/answer_probing_questions/long_term_memory_methods.py",
                  "src/beam/download_dataset.py"]

# Tier names are the repository's directory names (and the Hugging Face split names).
# The paper and README call the smallest tier "128K".
TIERS = {"100K": 20, "500K": 35, "1M": 35, "10M": 10}  # conversations per tier
# Conversations per tier for which the authors ship chat_trunecated.json.
TRUNCATED = {"100K": 10, "500K": 0, "1M": 16, "10M": 10}
QUESTIONS_PER_ABILITY = 2

# Column order of report_results.py (tests check this against the pinned file).
ABILITIES = ["abstention", "contradiction_resolution", "event_ordering", "information_extraction",
             "instruction_following", "knowledge_update", "multi_session_reasoning", "preference_following",
             "summarization", "temporal_reasoning"]
# The key of an evaluation result that report_results.py sums for each ability.
EVENT_ORDERING = "event_ordering"
SCORE_KEY = {a: ("tau_norm" if a == EVENT_ORDERING else "llm_judge_score") for a in ABILITIES}
# Where each ability's probing-question object keeps its reference answer. Never shown to any model by this
# harness; stored in traces so a reader of the run can see what the rubric was written from.
REFERENCE_KEYS = ["ideal_response", "ideal_answer", "answer", "ideal_summary", "expected_compliance"]

# Supermemory documents its per-document limit as 1 MB of text. Sessions are kept whole unless their document
# would pass DEFAULT_MAX_DOC_BYTES of UTF-8; the margin below the limit allows for JSON escaping of the body.
SUPERMEMORY_DOC_LIMIT_BYTES = 1_000_000
DEFAULT_MAX_DOC_BYTES = 900_000
PART_LINE_RESERVE = 64  # room for the "Part i of n" header line

OFFICIAL_RESULT_FILE = "results-memorybench.json"  # run_evaluation.py writes "evaluation-" + this name
OFFICIAL_EVALUATION_FILE = "evaluation-" + OFFICIAL_RESULT_FILE  # report_results.py reads files containing "evaluation-results"

MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
               "November", "December"]
MONTHS = {m: i + 1 for i, m in enumerate(MONTH_NAMES)}

# Describes the data to Supermemory's memory extraction (the documented per-namespace
# `supportingContext`). It is identical for every conversation of every tier, was written from the
# dataset's format and the paper's list of ten abilities, and contains nothing about any question or answer.
SUPPORTING_CONTEXT = (
    "This namespace holds one long-running chat between one person (the user) and their AI assistant, cut into "
    "sessions. Each document is one session, or a consecutive part of one, and begins with the date of the session. "
    "Paragraphs starting with 'user:' are written by the user; paragraphs starting with 'assistant:' are the "
    "assistant's replies. The memories belong to the user. Record what the user says about themselves, their work "
    "and their plans: facts, decisions, events and when they happened, people, tools, quantities, deadlines, and any "
    "later change to something stated earlier, keeping both the old and the new value. Record every standing "
    "instruction the user gives about how the assistant should answer (for example 'always ...', 'never ...', a "
    "required format) and every preference they state. Record which topics the user raised and in what order. "
    "Also record specific information, plans and recommendations the assistant gave. Resolve relative dates against "
    "the session date. Keep exact names, numbers, versions and dates. Some user messages end with a marker such as "
    "'->-> 3,12'; it is an artifact of how the dataset was built and has no meaning."
)

READER_SYSTEM = (
    "You are the AI assistant in a long-running conversation with one user. You no longer have the conversation "
    "itself, only what your memory system retrieved from it. You reply to the user's new message as that assistant."
)


def _reader_template(contradiction: str, summary: str) -> str:
    return f"""Here is what your memory system retrieved from your earlier conversation with the user. \
"Memories" are facts recorded from the conversation. "Conversation excerpts" are verbatim passages from it. \
Each item is headed by its session date: the date of the session it comes from, which is when it was said. \
A memory can also show an event date: the date the memory system worked out for when the thing it describes \
happened. The system has already resolved expressions such as "yesterday" or "last week" to get it, and it is shown \
when it differs from the session date. To say when something happened, use the event date where one is shown; \
where none is shown, work it out from the item's own words and its session date. A memory marked "inferred" was \
deduced by the memory system, not stated outright. Indented lines under a memory are other memories the system \
linked to it: an earlier version it replaced, a later version that replaces it, or related detail. Where two \
versions of a fact differ, the one from the later session is the current state.

{{context}}

The user's new message:
{{question}}

Before you reply, check four things:
- which retrieved items bear on the message, and the session date of each;
- every standing instruction the user gave about how you should answer (for example "always ...", "never ...", \
a required format or level of detail) and every preference they stated, if it applies to a message like this one;
- if the message involves dates, durations or order, the dates involved and the arithmetic;
- if retrieved items disagree with each other, which of rules 5 and 6 below applies.

Your output is your reply to the user and nothing else.

Rules for the reply:
1. Follow every standing instruction and preference of the user that applies to this message, even though \
the message does not repeat it.
2. If the message asks about the earlier conversation (what the user told you, what was decided, numbers, dates, \
names, how something developed), answer only from the retrieved material and give the specific values. For a \
duration or a difference between dates, state the result and the two dates or events it is measured between.
3. If the message asks about the earlier conversation and the retrieved material does not contain what is asked, \
say plainly that, based on your conversation, there is no information about that thing. Do not guess, and do not \
fill the gap from general knowledge.
4. If the message asks for help, advice, a recommendation or an explanation, give a real and useful answer as the \
assistant, fitted to what you know of the user's situation.
5. If a fact changed over time (a newer number, date, status or decision replaced an older one), use the most \
recent value.
{contradiction}
7. If the message asks for the order in which things happened or were brought up, the reply is the list and \
nothing else: one item per line, earliest first, exactly as many items as the message asks for. Choose items that \
together cover the conversation from its start to its end, not only its beginning. Each line names one topic or \
event in a few words, as a table of contents would, without dates, details or explanations. No numbering or \
bullet marks, no introduction, no closing remark and no blank lines.
{summary}
9. Do not mention your memory system, the retrieved items or these rules."""


READER_TEMPLATE = _reader_template(
    """6. If two things the user said cannot both be true, and the later one was not presented as a change (for example \
they said they had never done something, and elsewhere described doing it), do not pick one. Say that there is \
contradictory information, state both statements, and ask the user which is correct.""",
    """8. If the message asks for a summary, cover the main developments in the order they happened, with their concrete \
details.""",
)
# Developed on released 10M questions. Only the experimental preset opts in.
EXPERIMENTAL_10M = _reader_template(
    """6. Only when two statements about the exact fact the user is asking for directly negate each other (for example \
they explicitly said they had never done something, and elsewhere described doing it — not a normal update over \
time), do not pick one. In one concise paragraph without separate headings or bullet lists, say that there is \
contradictory information, state both statements, and ask the user which is correct.""",
    """8. If the message asks for a summary, always give the full summary covering the main developments in the order \
they happened, with their concrete details (never withhold a summary to ask for clarification).""",
)

# [benchmark] reader_prompt = "neutral": the same description of the retrieved material, followed by one general
# instruction instead of the checklist and the nine rules. Several of those rules are each aimed at one of BEAM's
# ten abilities (contradictions, event order, summaries) and two use wording close to the scoring rubrics; the
# neutral prompt has no rule aimed at an ability.
_head, _sep, _ = READER_TEMPLATE.partition("Before you reply, check four things:")
assert _sep
READER_TEMPLATES = {
    "tuned": READER_TEMPLATE,
    "experimental_10m": EXPERIMENTAL_10M,
    "neutral": _head + ("Reply to the user's new message as their assistant, using the retrieved material and what it "
                        "shows about this user. If the message asks about the earlier conversation and the retrieved "
                        "material does not contain what is asked, say so instead of guessing. Do not mention your "
                        "memory system or the retrieved items.\n\n"
                        "Your output is your reply to the user and nothing else."),
}

READER_PARAMS = {"temperature": 0, "max_tokens": 4000}


class BeamJudgeError(Exception):
    """The official evaluator raised on a judge reply. Its driver has no score for that case, and neither do we."""


def parse_time_anchor(value: str) -> date:
    """'March-15-2024' -> date. The only format in the dataset; no time of day, no timezone."""
    m = re.fullmatch(r"([A-Z][a-z]+)-(\d{1,2})-(\d{4})", value.strip())
    if not m or m.group(1) not in MONTHS:
        raise ValueError(f"unexpected BEAM time_anchor format: {value!r}")
    return date(int(m.group(3)), MONTHS[m.group(1)], int(m.group(2)))


def sessions_of(chat: list, tier: str) -> list[list[list[dict]]]:
    """The chat file as sessions -> turns -> messages, in conversation order.

    A session is one element of the chat file's top-level list (the paper's "sub-plan"; `batch_number` in
    the file). The 10M files nest sessions under ten `{"plan-N": [...]}` objects; they are walked exactly as
    the authors' `long_term_memory_methods.py` walks them.
    """
    batches = [batch for plan in chat for batch in next(iter(plan.values()))] if tier == "10M" else chat
    return [batch["turns"] for batch in batches]


def session_date(turns: list[list[dict]]) -> date | None:
    """A session's date is the `time_anchor` of its first message, the only message of a session that has one.

    Returns None when the dataset explicitly sets `time_anchor: null` on the first message (e.g. 10M-07 session 1).
    """
    messages = [m for turn in turns for m in turn]
    anchors = [(i, m["time_anchor"]) for i, m in enumerate(messages) if m.get("time_anchor")]
    if not anchors and messages and "time_anchor" in messages[0] and messages[0]["time_anchor"] is None:
        return None
    if len(anchors) != 1 or anchors[0][0] != 0:
        raise ValueError(f"expected exactly one time_anchor, on the first message of the session; found {anchors[:5]}")
    return parse_time_anchor(anchors[0][1])


def _message_text(message: dict) -> str:
    # Only `role` and `content` are used, and the content is not altered. `id`, `index` and `question_type`
    # are generation bookkeeping (the gold labels cite message ids) and never leave this machine.
    return f"{message['role']}: {message['content']}"


def _size(text: str) -> int:
    return len(text.encode("utf-8"))


def session_documents(turns: list[list[dict]], header: str, max_bytes: int) -> list[str]:
    """Text of the document(s) for one session: one document, unless it would pass `max_bytes` of UTF-8.

    Splitting rule: consecutive turns are packed into a part until the next turn would take the part past
    `max_bytes`. A turn is a main user message with the exchange that follows it, as grouped in the chat
    file. A turn that alone passes `max_bytes` is packed message by message instead. A message is never
    cut: one that alone passes `max_bytes` becomes a part of its own, and loading fails if it would pass
    Supermemory's documented limit.
    """
    body = "\n\n".join(_message_text(m) for turn in turns for m in turn)
    whole = f"{header}\n\n{body}" if header else body
    if _size(whole) <= max_bytes:
        return [whole]
    overhead = _size(header) + PART_LINE_RESERVE
    budget = max_bytes - overhead
    blocks: list[str] = []
    for turn in turns:
        text = "\n\n".join(_message_text(m) for m in turn)
        blocks.extend([text] if _size(text) <= budget else [_message_text(m) for m in turn])
    parts: list[list[str]] = [[]]
    used = 0
    for block in blocks:
        need = _size(block) + 2
        if need + overhead > SUPERMEMORY_DOC_LIMIT_BYTES:
            raise ValueError(f"a single message of {_size(block)} bytes passes Supermemory's document limit")
        if parts[-1] and used + need > budget:
            parts.append([])
            used = 0
        parts[-1].append(block)
        used += need
    prefix = f"{header}\n" if header else ""
    return [f"{prefix}Part {i} of {len(parts)} of this session\n\n" + "\n\n".join(p) for i, p in enumerate(parts, 1)]


def _plain(value):
    """JSON-ready copy of an official result (scipy returns numpy floats)."""
    if isinstance(value, dict):
        return {k: _plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain(v) for v in value]
    if isinstance(value, float):
        return float(value)
    return value


def _dispatch_table() -> dict[str, str]:
    """ability -> name of the compute_metrics.py function, read from the if/elif chain of run_evaluation()."""
    tree = ast.parse(official.ensure(*RUN_EVALUATION, download=False).read_text(encoding="utf-8"))
    fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "run_evaluation")
    table: dict[str, str] = {}
    for node in ast.walk(fn):
        if (isinstance(node, ast.If) and isinstance(node.test, ast.Compare) and isinstance(node.test.left, ast.Name)
                and node.test.left.id == "key" and isinstance(node.test.ops[0], ast.Eq)):
            call = node.body[0].value  # result = evaluate_<ability>(rubric=..., llm_response=..., ...)
            table[node.test.comparators[0].value] = call.func.id
    return table


def _driver_model_name() -> str:
    """The name run_evaluation.py passes as `model=` to its batch function ('gpt_llm', defined in src/llm.py)."""
    tree = ast.parse(official.ensure(*RUN_EVALUATION, download=False).read_text(encoding="utf-8"))
    names = {kw.value.id for node in ast.walk(tree) if isinstance(node, ast.Call)
             and getattr(node.func, "id", None) == "batch_run_evaluation"
             for kw in node.keywords if kw.arg == "model" and isinstance(kw.value, ast.Name)}
    if len(names) != 1:
        raise official.PinError(f"expected one judge model object in run_evaluation.py, found {sorted(names)}")
    return names.pop()


class _RecordedClient:
    """Stands in for langchain's ChatOpenAI while src/llm.py is executed, to read how the judge is configured."""

    def __init__(self, **kwargs):
        self.kwargs = kwargs


class _Reply:
    def __init__(self, content: str):
        self.content = content


class _JudgeModel:
    """Stands in for the authors' model object inside their evaluate_* functions.

    They call `model.invoke(prompt)` with a string (one rubric nugget) or with a system+user message list
    (one event-alignment question) and read `.content`. langchain sends a string as a single user message.
    """

    def __init__(self, chat, model: str, params: dict):
        self._chat, self._model, self._params = chat, model, params
        self.results: list = []
        self.steps: list[str] = []

    def invoke(self, prompt):
        if isinstance(prompt, str):
            step, messages = "nugget", [{"role": "user", "content": prompt}]
        else:
            step, messages = "event_alignment", [dict(m) for m in prompt]
        res = self._chat(model=self._model, messages=messages, params=dict(self._params),
                         tags={"step": step, "call": len(self.results) + 1})
        self.results.append(res)
        self.steps.append(step)
        return _Reply(res.text)


def _repair_json():
    """json_repair.repair_json, the authors' fallback when the judge's reply is not valid JSON."""
    try:
        from json_repair import repair_json
        return repair_json, metadata.version("json_repair")
    except ImportError:
        def missing(_text):
            raise BeamJudgeError("the judge's reply is not valid JSON and json_repair, which the official "
                                 "evaluator falls back to, is not installed")
        return missing, None


def _official_requirement(package: str) -> str | None:
    text = official.ensure(*REQUIREMENTS, download=False).read_text(encoding="utf-8")
    m = re.search(rf"^{re.escape(package)}==(\S+)$", text, re.MULTILINE)
    return m.group(1) if m else None


class Beam:
    name = "beam"

    def __init__(self, cfg: dict, data_dir: Path):
        self.cfg = cfg
        self.tier = cfg.get("tier")
        if self.tier not in TIERS:
            raise ValueError(f"[benchmark].tier must be one of {list(TIERS)} (one tier per run), got {self.tier!r}")
        self.chat_variant = cfg.get("chat_variant", "official")
        if self.chat_variant not in ("official", "full"):
            raise ValueError(f"[benchmark].chat_variant must be 'official' or 'full', got {self.chat_variant!r}")
        self.max_doc_bytes = cfg.get("max_doc_bytes", DEFAULT_MAX_DOC_BYTES)
        if not isinstance(self.max_doc_bytes, int) or not 20_000 <= self.max_doc_bytes <= SUPERMEMORY_DOC_LIMIT_BYTES:
            raise ValueError(f"[benchmark].max_doc_bytes must be an integer from 20000 to {SUPERMEMORY_DOC_LIMIT_BYTES}")
        self._judge_override = cfg.get("judge_model_override")
        self.reader_prompt = cfg.get("reader_prompt", "tuned")
        if self.reader_prompt not in READER_TEMPLATES:
            raise ValueError(f"[benchmark].reader_prompt must be one of {list(READER_TEMPLATES)}, got {self.reader_prompt!r}")
        self.reader_template = READER_TEMPLATES[self.reader_prompt]

        for path in official.source_entry(CODE)["files"]:
            official.ensure(CODE, path)
        self._chat_files = self._select_chat_files()
        self._question_files = {n: f"chats/{self.tier}/{n}/probing_questions/probing_questions.json"
                                for n in self._chat_files}
        for path in [*self._chat_files.values(), *self._question_files.values()]:
            official.ensure(CHATS, path)

        # Judge model and parameters: src/llm.py builds the object that run_evaluation.py passes as `model`.
        client_name = _driver_model_name()
        client = official.load_symbols(*LLM, ["BuildLLm", "gpt_llm_obj", client_name], inject={
            "ChatOpenAI": _RecordedClient, "cfg": {"gpt": {"api_key": None}}})[client_name].kwargs
        if client.get("openai_api_base") is not None or client.get("extra_body") is not None:
            raise official.PinError(f"unexpected judge client configuration in src/llm.py: {client}")
        self.judge_model = client["model"]  # 'gpt-4.1-mini'
        self.judge_params = {"temperature": client["temperature"]}  # {'temperature': 0}; nothing else is set

        # The scoring functions, executed from the pinned file with the modules they reference.
        self._dispatch = _dispatch_table()
        if set(self._dispatch) != set(ABILITIES):
            raise official.PinError(f"run_evaluation.py scores {sorted(self._dispatch)}, expected {ABILITIES}")
        self.judge_prompt = official.load_symbols(*PROMPTS, ["unified_llm_judge_base_prompt"])[
            "unified_llm_judge_base_prompt"]
        repair, self._json_repair_version = _repair_json()
        helpers = ["parse_json_response", "llm_equivalence", "align_with_llm", "event_ordering_score"]
        syms = official.load_symbols(*COMPUTE_METRICS, helpers + sorted(set(self._dispatch.values())), inject={
            # List and Tuple: what the authors' file imports from `typing`, given to it as the same objects
            "re": re, "json": json, "List": typing.List, "Tuple": typing.Tuple,  # noqa: UP006
            "kendalltau": kendalltau, "repair_json": repair,
            "unified_llm_judge_base_prompt": self.judge_prompt})
        self._evaluate = {ability: syms[fn] for ability, fn in self._dispatch.items()}
        self._loaded: tuple[list[Unit], list[Question]] | None = None
        self._probing: dict[str, dict] = {}

    # ------------------------------------------------------------------ data
    def _select_chat_files(self) -> dict[int, str]:
        """Conversation number -> chat file, chosen as answer_generation.py chooses it."""
        pinned = official.source_entry(CHATS)["files"]
        truncated = {n: f"chats/{self.tier}/{n}/chat_trunecated.json" for n in range(1, TIERS[self.tier] + 1)}
        present = {n: p for n, p in truncated.items() if p in pinned}
        if len(present) != TRUNCATED[self.tier]:
            raise official.PinError(
                f"BEAM {self.tier}: the authors ship chat_trunecated.json for {TRUNCATED[self.tier]} conversations but "
                f"{len(present)} are pinned in src/benchmarks/beam/pins.toml. Pin the missing files before running this tier.")
        files = {}
        for n in range(1, TIERS[self.tier] + 1):
            full = f"chats/{self.tier}/{n}/chat.json"
            files[n] = full if self.chat_variant == "full" or n not in present else present[n]
        return files

    def unit_key(self, n: int) -> str:
        return f"{self.tier}-{n:02d}"

    def load(self) -> tuple[list[Unit], list[Question]]:
        if self._loaded is not None:
            return self._loaded
        if len(SUPPORTING_CONTEXT) > 1500:
            raise ValueError("supportingContext is over the documented 1500 characters")
        units: list[Unit] = []
        questions: list[Question] = []
        for n, chat_file in self._chat_files.items():
            key = self.unit_key(n)
            chat = json.loads(official.local_path(CHATS, chat_file).read_text(encoding="utf-8"))
            docs: list[Doc] = []
            # Sessions are ingested in conversation order, which is the order the chat happened in.
            for number, turns in enumerate(sessions_of(chat, self.tier), 1):
                try:
                    day = session_date(turns)
                except ValueError as exc:
                    raise ValueError(f"BEAM {key} session {number}: {exc}") from exc
                if day is not None:
                    shown = f"{MONTH_NAMES[day.month - 1]} {day.day}, {day.year}"
                    iso: str | None = f"{day.isoformat()}T00:00:00Z"
                    header = f"Session date: {shown}"
                    base_meta: dict = {"sessionDate": shown, "sessionDateISO": iso, "sessionNumber": number}
                else:
                    iso = None
                    header = ""
                    base_meta = {"sessionNumber": number}
                texts = session_documents(turns, header, self.max_doc_bytes)
                for part, text in enumerate(texts, 1):
                    meta = dict(base_meta)
                    doc_id = f"session-{number:03d}"
                    if len(texts) > 1:
                        meta.update({"part": part, "parts": len(texts)})
                        doc_id += f"-part-{part:02d}"
                    docs.append(Doc(id=doc_id, content=text, date=iso, metadata=meta))
            units.append(Unit(key=key, docs=docs, supporting_context=SUPPORTING_CONTEXT,
                              meta={"tier": self.tier, "conversation": n, "chat_file": chat_file}))

            probing = json.loads(official.local_path(CHATS, self._question_files[n]).read_text(encoding="utf-8"))
            if set(probing) != set(ABILITIES):
                raise ValueError(f"BEAM {key}: unexpected abilities {sorted(probing)}")
            self._probing[key] = probing
            for ability in ABILITIES:
                for index, item in enumerate(probing[ability]):
                    rubric = item["rubric"]
                    if not rubric or not all(isinstance(r, str) for r in rubric):
                        raise ValueError(f"BEAM {key} {ability}[{index}]: rubric must be a non-empty list of strings")
                    ref_key = next((k for k in REFERENCE_KEYS if k in item), None)
                    questions.append(Question(
                        qid=f"{key}-{ability}-{index + 1}", unit=key, text=item["question"],
                        gold={"rubric": rubric, "reference_answer": item.get(ref_key) if ref_key else None,
                              "reference_answer_field": ref_key},
                        qtype=ability, question_date=None,
                        meta={"conversation": n, "index": index, "difficulty": item.get("difficulty")},
                    ))
        self._loaded = (units, questions)
        return self._loaded

    # ------------------------------------------------------------ provenance
    def provenance(self) -> dict:
        return {
            "paper": "arXiv:2510.27246 (ICLR 2026)",
            "tier": self.tier,
            "dataset": official.provenance(CHATS, [*self._chat_files.values(), *self._question_files.values()]),
            "official_evaluation": official.provenance(CODE, [RUN_EVALUATION[1], COMPUTE_METRICS[1], REPORT_RESULTS[1],
                                                              PROMPTS[1], LLM[1]]),
            "official_reference_files": official.provenance(CODE, REFERENCE_ONLY),
            "official_protocol": {
                "chat_file": "chat_trunecated.json where the authors ship one, else chat.json (answer_generation.py)",
                "judge_model": self.judge_model,
                "judge_params": self.judge_params,
                "judge_prompt": "unified_llm_judge_base_prompt from the pinned src/prompts.py, filled in by the "
                                "pinned evaluate_<ability> functions",
                "judge_prompt_sha256": sha256_text(self.judge_prompt),
                "scoring_functions": dict(self._dispatch),
                "score_per_question": "tau_norm for event_ordering, llm_judge_score for the other nine "
                                      "(what report_results.py sums)",
                "aggregation": "report_results.py: mean per conversation and ability, then mean over conversations; "
                               "headline = unweighted mean of the ten abilities (paper, Table 1); per tier only",
            },
            "free_choices": {
                "document_unit": "one document per session (top-level element of the chat file), split on turn "
                                 "boundaries only when it would pass max_doc_bytes",
                "max_doc_bytes": self.max_doc_bytes,
                "session_date": "time_anchor of the session's first message, sent as midnight UTC",
                "reader_system_prompt": READER_SYSTEM,
                "reader_prompt": self.reader_prompt,
                "reader_prompt_template": self.reader_template,
                "reader_prompt_sha256": sha256_text(READER_SYSTEM + "\n" + self.reader_template),
                "reader_params": READER_PARAMS,
                "hypothesis": "the reader's whole output, which the prompt restricts to the reply to the user",
                "supporting_context": SUPPORTING_CONTEXT,
            },
            "environment": {
                "json_repair": {"installed": self._json_repair_version, "official": _official_requirement("json_repair")},
                "scipy": {"installed": metadata.version("scipy"), "official": _official_requirement("scipy")},
            },
        }

    def deviations(self) -> list[str]:
        out = []
        if self._judge_override:
            out.append(f"Judge model overridden to {self._judge_override}; the official judge is {self.judge_model}.")
        if self.chat_variant == "full" and TRUNCATED[self.tier]:
            out.append(f"chat_variant = 'full': chat.json was ingested for all conversations. The authors' "
                       f"answer_generation.py reads chat_trunecated.json for {TRUNCATED[self.tier]} of the "
                       f"{TIERS[self.tier]} conversations in this tier.")
        if self._json_repair_version is None:
            out.append("json_repair is not installed: the official evaluator's fallback for judge replies that are "
                       "not valid JSON is unavailable, so such a reply stops the judge stage instead of being repaired.")
        return out

    # ---------------------------------------------------------------- reader
    def search_query(self, q: Question) -> str:
        return q.text

    def answer_request(self, q: Question, context: str, profile: str | None) -> dict:
        # One prompt for every question. The ability label is not used here.
        if profile:
            context = f"## User profile\n{profile}\n\n{context}"
        prompt = self.reader_template.format(context=context, question=q.text)
        return {
            "messages": [{"role": "system", "content": READER_SYSTEM}, {"role": "user", "content": prompt}],
            "params": dict(READER_PARAMS),
        }

    def hypothesis(self, q: Question, answer_text: str) -> str:
        return answer_text.strip()

    # ----------------------------------------------------------------- judge
    def judge(self, q: Question, hypothesis: str, chat) -> JudgeOutcome:
        requested = self._judge_override or self.judge_model
        model = _JudgeModel(chat, requested, self.judge_params)
        rubric = list(q.gold["rubric"])
        try:
            result = self._evaluate[q.qtype](rubric=rubric, llm_response=hypothesis, probing_question=q.text,
                                             model=model)
        except CallFailed:
            raise  # a provider outage: the pipeline records it and the judge stage can be resumed
        except Exception as exc:
            last = model.results[-1].text if model.results else ""
            raise BeamJudgeError(
                f"{q.qid}: the official evaluator raised {exc!r} after {len(model.results)} judge call(s); last judge "
                f"reply: {last[:300]!r}. The official driver stops on this and defines no score for it.") from exc
        result = _plain(result)
        key = SCORE_KEY[q.qtype]
        detail = {
            "ability": q.qtype,
            "score_field": key,
            "judge_model_requested": requested,
            "nuggets": [{"nugget": nugget, "score": float(reply["score"]), "reason": reply.get("reason")}
                        for nugget, reply in zip(rubric, result["llm_judge_responses"])],
            "judge_calls": {"nugget": model.steps.count("nugget"),
                            "event_alignment": model.steps.count("event_alignment")},
            "official_result": result,
        }
        if q.qtype == EVENT_ORDERING:
            detail["system_list"] = hypothesis.split("\n")  # as evaluate_event_ordering derives it
        return JudgeOutcome(score=float(result[key]), label=None, detail=detail,
                            calls=[call_to_judgecall(r) for r in model.results])

    # ------------------------------------------------------------- aggregate
    def aggregate(self, rows: list[dict]) -> dict:
        """report_results.py, for one result file: per ability, the mean over conversations of the mean over
        that conversation's questions. The headline is the mean of the ability scores."""
        per_conv: dict[str, dict[str, list[float]]] = defaultdict(lambda: defaultdict(list))
        for r in rows:
            per_conv[r["qtype"]][r["unit"]].append(r["score"])
        conversations = sorted({r["unit"] for r in rows}, key=lambda u: int(u.rsplit("-", 1)[1]))
        by_ability = {}
        for ability in ABILITIES:
            if ability not in per_conv:
                continue
            means = [sum(per_conv[ability][u]) / len(per_conv[ability][u]) for u in conversations
                     if u in per_conv[ability]]
            by_ability[ability] = {"score": sum(means) / len(means), "metric": SCORE_KEY[ability],
                                   "n_conversations": len(means),
                                   "n_questions": sum(len(v) for v in per_conv[ability].values())}
        complete = (len(conversations) == TIERS[self.tier] and len(by_ability) == len(ABILITIES)
                    and all(len(per_conv[a][u]) == QUESTIONS_PER_ABILITY for a in ABILITIES for u in conversations))
        return {
            "tier": self.tier,
            "average": sum(v["score"] for v in by_ability.values()) / len(by_ability) if by_ability else None,
            "by_ability": by_ability,
            "n": len(rows),
            "n_conversations": len(conversations),
            "complete_tier": complete,
            "headline": "average",
        }

    # ---------------------------------------------------------------- export
    def export_official(self, run_dir: Path, traces: list[dict]) -> dict:
        """Write the run in the authors' own layout so their scripts can re-check it.

        `official/<tier>/<n>/results-memorybench.json` is what answer_generation.py writes and run_evaluation.py
        reads (each probing-question object plus `llm_response`). `evaluation-results-memorybench.json` next to it
        is what run_evaluation.py writes and report_results.py reads.
        """
        self.load()
        out = Path(run_dir) / "official" / self.tier
        by_conv: dict[int, dict[tuple[str, int], dict]] = defaultdict(dict)
        for t in traces:
            by_conv[t["meta"]["conversation"]][(t["qtype"], t["meta"]["index"])] = t
        files = []
        for n in sorted(by_conv):
            answers: dict[str, list] = {}
            evaluation: dict[str, list] = {}
            for ability in ABILITIES:
                indices = sorted(i for a, i in by_conv[n] if a == ability)
                if indices != list(range(len(indices))):
                    continue  # run_evaluation.py pairs answers with rubrics by position; a gap cannot be exported
                for i in indices:
                    t = by_conv[n][(ability, i)]
                    answers.setdefault(ability, []).append(
                        {**self._probing[self.unit_key(n)][ability][i], "llm_response": t["hypothesis"]})
                    result = (t["judge"].get("detail") or {}).get("official_result")
                    if result is None:
                        raise BeamJudgeError(f"{t['qid']}: missing official result, cannot export")
                    evaluation.setdefault(ability, []).append(result)
            conv_dir = out / str(n)
            conv_dir.mkdir(parents=True, exist_ok=True)
            for name, payload in ((OFFICIAL_RESULT_FILE, answers), (OFFICIAL_EVALUATION_FILE, evaluation)):
                (conv_dir / name).write_text(json.dumps(payload, indent=4), encoding="utf-8")
                files.append(str((conv_dir / name).relative_to(run_dir)))
        return {
            "files": files,
            "recheck": f"python {official.shell_path(official.local_path(*REPORT_RESULTS))} --evaluation_directory "
                       f"{official.shell_path(out)} --row_names {OFFICIAL_EVALUATION_FILE} --output_filename beam_report.xlsx",
            "recheck_note": "Needs pandas and openpyxl. Writes one row with the ten per-ability means; the paper's "
                            "Average is the mean of that row. It expects every conversation to have all ten abilities.",
            "rejudge": f"from a checkout of the pinned BEAM commit with an OpenAI key in src/llms_config.json: "
                       f"python -m src.evaluation.run_evaluation --input_directory {official.shell_path(out)} --chat_size {self.tier} "
                       f"--start_index 0 --end_index {len(by_conv)} --allowed_result_files {OFFICIAL_RESULT_FILE}",
        }
