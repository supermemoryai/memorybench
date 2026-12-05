"""LoCoMo (Maharana et al., ACL 2024, arXiv 2402.17753), the `locomo10.json` release.

LoCoMo is reported in two ways that want differently shaped answers, so this
adapter runs one or the other, chosen by `[benchmark].protocol`, and never
blends them. PROTOCOL.md beside this file is the reviewer's version of this text.

protocol = "official_f1" (default): the authors' own metric. What it fixes, and
how this adapter follows it:

* Data: `data/locomo10.json`, pinned by commit and sha256. All 1,986 questions
  are asked: categories 1 multi-hop (282), 2 temporal (321), 3 open-domain (96),
  4 single-hop (841), 5 adversarial (446).
* Reader prompt: the authors' `QA_PROMPT` / `QA_PROMPT_CAT_5` and question
  suffixes from the pinned `gpt_utils.py`, assembled as that file does for its
  retrieval-augmented setting: `context + '\\n\\n' + QA_PROMPT.format(question)`,
  with no preamble (the "Below is a conversation..." header is used only when
  the whole conversation is the context). The retrieved context stands where
  the script puts its retrieved text. Generation at temperature 0 with 32
  answer tokens, one question per call. The retrieval query is the bare
  question, as in the script.
* Post-processing: the response is stripped; category 5 responses go through
  the authors' `get_cat_5_answer`.
* Scoring: the authors' `eval_question_answering` from the pinned
  `evaluation.py`, executed unmodified (normalisation, Porter stemming, token F1
  for categories 2/3/4, multi-answer F1 for category 1, the "not mentioned"
  check for category 5), then `round(score, 3)` as `evaluate_qa.py` stores it.
  There is no judge model and no judge call.
* Aggregation: as `evaluation_stats.analyze_aggr_acc`: per-category mean and
  overall = sum of all scores / number of questions, category 5 included.

protocol = "llm_judge_mem0": NOT the official metric. It is the "J" score from
Mem0's paper (arXiv 2504.19413) that most memory vendors report: an LLM judge
over categories 1-4 only (1,540 questions; category 5 is not asked). Mem0's
`evaluate_llm_judge` is executed unmodified from the pinned `llm_judge.py`, so
the prompt, the model (gpt-4o-mini), temperature 0, the JSON response format
and the label parsing are the file's own. `[benchmark].judge_runs` repeats the
judge call per question; the per-question score is the mean of its labels.

What the official protocol leaves free: the memory system and how the
conversation is fed to it, and the reader model. Under "llm_judge_mem0" the
reader prompt is free as well (LoCoMo's prompt asks for a short phrase for token
F1; Mem0's and Zep's answer prompts are theirs, and are not used here). Those
choices are in this file and the run config and are recorded in every trace.

Three things in the official code cannot be followed as written; each is
handled in the least inventive way and recorded in `provenance()["necessities"]`:
the category 5 answer key, the unseeded category 5 option order, and the absence
of a timezone on session dates.
"""

from __future__ import annotations

import ast
import hashlib
import json
import math
import re
import shlex
import string
import threading
from collections import Counter
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import regex
from nltk.stem import PorterStemmer

from protocol import official
from protocol.ledger import sha256_text
from protocol.types import Doc, JudgeOutcome, Question, Unit, call_to_judgecall

DATA = ("locomo", "data/locomo10.json")
EVAL = ("locomo", "task_eval/evaluation.py")
GEN = ("locomo", "task_eval/gpt_utils.py")
STATS = ("locomo", "task_eval/evaluation_stats.py")
DRIVER = ("locomo_driver", "task_eval/evaluate_qa.py")
CLIENT = ("locomo_driver", "global_methods.py")
RAG_SCRIPT = ("locomo_driver", "scripts/evaluate_rag_gpts.sh")
MEM0_JUDGE = ("mem0_locomo_judge", "evaluation/metrics/llm_judge.py")
MEM0_UTILS = ("mem0_locomo_support", "mem0/memory/utils.py")
MEM0_EVALS = ("mem0_locomo_support", "evaluation/evals.py")
MEM0_SCORES = ("mem0_locomo_support", "evaluation/generate_scores.py")

PROTOCOLS = ("official_f1", "llm_judge_mem0")

# Category ids are the dataset's. The names follow the comments in the pinned evaluation.py
# ("multi-hop" for 1, "adversarial" for 5, "single-hop, temporal, open-domain" for 2/3/4) and
# the paper's category sizes; results are keyed by id so nothing depends on the names.
CATEGORY_NAMES = {1: "multi-hop", 2: "temporal", 3: "open-domain", 4: "single-hop", 5: "adversarial"}
CATEGORY_OF = {name: cat for cat, name in CATEGORY_NAMES.items()}
STATS_ORDER = [4, 1, 2, 3, 5]  # the order analyze_aggr_acc sums and prints categories in

# run_chatgpt(query, num_gen=1, num_tokens_request=32, temperature=0) in gpt_utils.py, which
# global_methods.py sends as temperature / max_tokens. A run's [reader].params may override
# these for a model that rejects them; the override is recorded in the manifest and in every trace.
OFFICIAL_READER_PARAMS = {"temperature": 0, "max_tokens": 32}

# The official script draws the category 5 option order from an unseeded random.random().
# Here the order is a fixed function of the question id: "Not mentioned in the conversation"
# is option (a) when sha256(f"{CAT5_ORDER_SEED}:{qid}") is even, otherwise option (b).
CAT5_ORDER_SEED = "smevals-locomo-cat5-order-v1"

# Describes the data to Supermemory's memory extraction (the documented per-namespace
# `supportingContext`). The same template is used for every conversation, filled only with
# the two speaker names. It was written from the dataset's format alone and contains
# nothing about any question or answer.
SUPPORTING_CONTEXT = (
    "This namespace holds a long-running conversation between two people, {speaker_a} and {speaker_b}, who chat "
    "with each other over many months. Each document is one chat session. It begins with a 'DATE:' line giving the "
    "date and time the session took place, then 'CONVERSATION:' and the messages in order. A line starting with "
    "'{speaker_a}:' was written by {speaker_a}; a line starting with '{speaker_b}:' was written by {speaker_b}. "
    "A line in square brackets, such as '[{speaker_a} shared a photo of ...]', was not said by anyone: it is an "
    "automatically generated caption of a photo that person sent with the message above it. "
    "The memories belong to both people equally. Record what each of them says about themselves and their life, "
    "always attributed by name to the person it is about: facts, events and when they happened, plans, people and "
    "places, quantities, opinions and preferences, and any change to something stated earlier. Resolve relative "
    "dates such as 'yesterday' or 'last week' against the session date. Record what a shared photo shows when it "
    "adds a fact. Keep exact names, numbers and dates."
)

# Reader prompt for protocol "llm_judge_mem0" only. Written for this harness.
JUDGE_READER_SYSTEM = (
    "You answer questions about a long-running conversation between two people, using only what a memory system "
    "retrieved from that conversation."
)

JUDGE_READER_TEMPLATE = """Here is what a memory system retrieved from a conversation between two people, \
{speaker_a} and {speaker_b}, that ran over many chat sessions across several months. \
"Memories" are facts recorded from those sessions. "Conversation excerpts" are verbatim passages: a line starting \
with a name was written by that person, and a line in square brackets describes a photo that person shared. \
Each item is headed by its session date: the date of the session it comes from, which is when it was said. \
A memory can also show an event date: the date the memory system worked out for when the thing it describes \
happened. The system has already resolved expressions such as "yesterday" or "last week" to get it, and it is shown \
when it differs from the session date. To say when something happened, use the event date where one is shown; \
where none is shown, work it out from the item's own words and its session date. A memory marked "inferred" was \
deduced by the memory system, not stated outright. Indented lines under a memory are other memories the system \
linked to it: an earlier version it replaced, a later version that replaces it, or related detail. Where two \
versions of a fact differ, the one from the later session is the current state.

{context}

Question: {question}

Answer step by step:
1. List the retrieved items that bear on the question, each with its session date and the person it is about.
2. Reason over them. Keep {speaker_a} and {speaker_b} apart: check which of them said or did each thing. \
Expressions such as "yesterday", "last week" or "next month" are relative to the date of the session they appear \
in, so work out the actual date, month or year from that session date. When two items conflict, the one from the \
later session describes the current state. For questions that need counting or listing, go through every relevant \
item first.
3. Give the final answer on a last line starting with "Answer:". Keep it short, and give dates as actual dates \
rather than relative expressions.

Two kinds of question are handled differently. A question about something that was said or done (who, what, \
when, where, how many) is answered only from the retrieved items; if they do not contain it, say that this was not \
mentioned in the conversation instead of guessing. A question about what a person would likely do, want or think \
(for example one starting "Would ...") is not answered in the conversation in so many words: answer it by \
inference, saying which is more probable and why, from what the retrieved items show about that person."""

# [benchmark] reader_prompt = "neutral": the same prompt without the paragraph about questions on what a person
# "would" do. That paragraph was added for the open-domain category on dev data; the neutral prompt has no rule
# aimed at a category.
_head, _sep, _ = JUDGE_READER_TEMPLATE.partition("Two kinds of question are handled differently.")
assert _sep
READER_TEMPLATES = {
    "tuned": JUDGE_READER_TEMPLATE,
    "neutral": _head + ("Answer from the retrieved items. If they do not contain what is asked, say that this was "
                        "not mentioned in the conversation instead of guessing."),
}

JUDGE_READER_PARAMS = {"temperature": 0, "max_tokens": 800}

_MONTHS = {m: i for i, m in enumerate(
    ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
     "November", "December"], 1)}
_ANSWER_LINE = re.compile(r"^[ \t>*_#-]*answer[ \t]*:[ \t*_]*", re.IGNORECASE | re.MULTILINE)

# How to re-run the authors' aggregation on the exported file. evaluation_stats.py's own
# __main__ block hard-codes './data/locomo10_qa.json' and the model key 'gemini-pro-1.0', so
# its function is called with our paths instead, the way the authors' evaluate_qa.py calls it.
RECHECK_SNIPPET = (
    "import importlib.util as u, sys; "
    's = u.spec_from_file_location("evaluation_stats", sys.argv[1]); m = u.module_from_spec(s); '
    "s.loader.exec_module(m); "
    'm.analyze_aggr_acc(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[5] + "_f1", rag=False)'
)


def parse_locomo_date(value: str) -> tuple[int, int, int, int, int]:
    """'1:56 pm on 8 May, 2023' -> (2023, 5, 8, 13, 56). The dataset carries no timezone."""
    m = re.fullmatch(r"(\d{1,2}):(\d{2}) (am|pm) on (\d{1,2}) ([A-Z][a-z]+), (\d{4})", value.strip())
    if not m or m.group(5) not in _MONTHS or not 1 <= int(m.group(1)) <= 12:
        raise ValueError(f"unexpected LoCoMo date format: {value!r}")
    hour = int(m.group(1)) % 12 + (12 if m.group(3) == "pm" else 0)
    return int(m.group(6)), _MONTHS[m.group(5)], int(m.group(4)), hour, int(m.group(2))


def session_text(date_time: str, turns: list[dict]) -> str:
    """One session as sent to the memory system.

    The header is the one the authors' get_input_context writes ('DATE: ...' / 'CONVERSATION:').
    A photo caption is added whenever the turn has `blip_caption`, the condition gpt_utils.py
    uses, in its words ("<speaker> said, ... and shared <caption>"). Only `speaker`, `text` and
    `blip_caption` are used: the authors' context contains nothing else, and in particular not
    `dia_id`, which is what the gold `evidence` lists point at.
    """
    lines = [f"DATE: {date_time}", "CONVERSATION:"]
    for turn in turns:
        lines.append(f"{turn['speaker']}: {turn['text']}")
        if "blip_caption" in turn:
            lines.append(f"[{turn['speaker']} shared {turn['blip_caption']}]")
    return "\n".join(lines)


def final_answer(text: str) -> str:
    """Text after the last line-initial "Answer:" marker, or the whole response if there is none."""
    matches = list(_ANSWER_LINE.finditer(text))
    tail = text[matches[-1].end():].strip() if matches else ""
    return tail or text.strip()


def not_mentioned_is_option_a(qid: str) -> bool:
    return int(hashlib.sha256(f"{CAT5_ORDER_SEED}:{qid}".encode()).hexdigest(), 16) % 2 == 0


def _function(source: str, path: str, name: str) -> ast.FunctionDef:
    file = official.ensure(source, path, download=False)
    for node in ast.parse(file.read_text(encoding="utf-8"), filename=str(file)).body:
        if isinstance(node, ast.FunctionDef) and node.name == name:
            return node
    raise official.PinError(f"{source}:{path} does not define {name}()")


def _literal(fn: ast.FunctionDef, marker: str) -> str:
    """The one string literal inside `fn` that contains `marker`.

    The official question suffixes are literals inside get_gpt_answers(), not top-level names,
    so `official.load_symbols` cannot return them. They are read from the pinned file's syntax
    tree instead of being retyped; the marker only selects, the text is the file's.
    """
    hits = {n.value for n in ast.walk(fn) if isinstance(n, ast.Constant) and isinstance(n.value, str) and marker in n.value}
    if len(hits) != 1:
        raise official.PinError(f"expected exactly one literal containing {marker!r} in {fn.name}(), found {sorted(hits)}")
    return hits.pop()


def _create_call_literals(fn: ast.FunctionDef) -> dict:
    """Literal keyword arguments of the single `...create(...)` call in `fn`, except `messages`."""
    calls = [n for n in ast.walk(fn) if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == "create"]
    if len(calls) != 1:
        raise official.PinError(f"expected exactly one .create() call in {fn.name}(), found {len(calls)}")
    return {k.arg: ast.literal_eval(k.value) for k in calls[0].keywords if k.arg != "messages"}


class _JudgeClient:
    """Stands where the pinned llm_judge.py has `client = OpenAI()`.

    The official `evaluate_llm_judge` calls `client.chat.completions.create(...)`. This object
    passes those exact arguments to the harness's recorded judge call and hands the response
    text back in the shape the function reads, so the official function decides the model, the
    parameters, the prompt and the label, and every call still lands in the ledger.
    """

    def __init__(self) -> None:
        self._bound = threading.local()
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))

    def bind(self, send, model_override: str | None, tags: dict, sink: list) -> None:
        self._bound.value = (send, model_override, tags, sink)

    def _create(self, *, model: str, messages: list[dict], **params):
        send, model_override, tags, sink = self._bound.value
        res = send(model=model_override or model, messages=messages, params=params, tags=tags)
        sink.append(res)
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=res.text))])


def _quiet(*args, **kwargs) -> None:
    """eval_question_answering prints a progress line per call; it is called once per question here."""


class LoCoMo:
    name = "locomo"

    def __init__(self, cfg: dict, data_dir: Path):
        self.cfg = cfg
        self.protocol = cfg.get("protocol", "official_f1")
        if self.protocol not in PROTOCOLS:
            raise ValueError(f"[benchmark].protocol must be one of {PROTOCOLS}, got {self.protocol!r}")
        self.judge_runs = cfg.get("judge_runs", 1)
        self._judge_override = cfg.get("judge_model_override")
        self.reader_prompt = cfg.get("reader_prompt", "tuned")
        if self.reader_prompt not in READER_TEMPLATES:
            raise ValueError(f"[benchmark].reader_prompt must be one of {list(READER_TEMPLATES)}, got {self.reader_prompt!r}")
        self.reader_template = READER_TEMPLATES[self.reader_prompt]
        if not isinstance(self.judge_runs, int) or isinstance(self.judge_runs, bool) or self.judge_runs < 1:
            raise ValueError(f"[benchmark].judge_runs must be a positive integer, got {self.judge_runs!r}")
        if self.protocol == "official_f1" and (self._judge_override or self.judge_runs != 1):
            raise ValueError("protocol 'official_f1' makes no judge call; remove judge_model_override / judge_runs")

        for pinned in (EVAL, GEN, STATS, DRIVER, CLIENT, RAG_SCRIPT, MEM0_JUDGE, MEM0_UTILS, MEM0_EVALS, MEM0_SCORES):
            official.ensure(*pinned)
        self.data_path = official.ensure(*DATA)

        # Official generation side (gpt_utils.py).
        gen = official.load_symbols(*GEN, ["QA_PROMPT", "QA_PROMPT_CAT_5", "get_cat_5_answer"])
        self.qa_prompt, self.qa_prompt_cat5 = gen["QA_PROMPT"], gen["QA_PROMPT_CAT_5"]
        self._get_cat_5_answer = gen["get_cat_5_answer"]
        get_gpt_answers = _function(*GEN, "get_gpt_answers")
        self.cat2_suffix = _literal(get_gpt_answers, "DATE of CONVERSATION")
        self.cat5_template = _literal(get_gpt_answers, "Select the correct answer")
        self.cat5_not_mentioned = _literal(get_gpt_answers, "Not mentioned")

        # Official scoring side (evaluation.py). `ps = PorterStemmer()` is the file's own line.
        self._eval_qa = official.load_symbols(
            *EVAL, ["ps", "normalize_answer", "f1_score", "f1", "eval_question_answering"],
            inject={"regex": regex, "string": string, "Counter": Counter, "np": np, "PorterStemmer": PorterStemmer,
                    "print": _quiet},
        )["eval_question_answering"]

        # Mem0's judge (llm_judge.py), with extract_json from the mem0 package at the same commit.
        extract_json = official.load_symbols(*MEM0_UTILS, ["extract_json"], inject={"re": re})["extract_json"]
        self._judge_client = _JudgeClient()
        mem0 = official.load_symbols(*MEM0_JUDGE, ["ACCURACY_PROMPT", "evaluate_llm_judge"],
                                     inject={"json": json, "extract_json": extract_json, "client": self._judge_client})
        self.accuracy_prompt, self._evaluate_llm_judge = mem0["ACCURACY_PROMPT"], mem0["evaluate_llm_judge"]
        judge_call = _create_call_literals(_function(*MEM0_JUDGE, "evaluate_llm_judge"))
        self.judge_model = judge_call.pop("model")  # 'gpt-4o-mini'
        self.judge_params = judge_call  # {'response_format': {'type': 'json_object'}, 'temperature': 0.0}

    # ------------------------------------------------------------ provenance
    def provenance(self) -> dict:
        out = {
            "paper": "arXiv:2402.17753 (ACL 2024)",
            "protocol": self.protocol,
            "dataset": official.provenance(DATA[0], [DATA[1]]),
            "official_evaluation": [
                official.provenance(EVAL[0], [EVAL[1], GEN[1], STATS[1]]),
                official.provenance(DRIVER[0], [DRIVER[1], CLIENT[1], RAG_SCRIPT[1]]),
            ],
            "official_protocol": {
                "metric": "token F1 (categories 1-4) and 'not mentioned' selection (category 5); no judge model",
                "questions": "all 1,986; categories 1-5",
                "reader_prompt": "QA_PROMPT / QA_PROMPT_CAT_5 from the pinned gpt_utils.py: "
                                 "context + '\\n\\n' + QA_PROMPT.format(question), as in its retrieval-augmented path",
                "question_suffixes": {"category_2": self.cat2_suffix, "category_5": self.cat5_template,
                                      "category_5_correct_option": self.cat5_not_mentioned},
                "reader_params": OFFICIAL_READER_PARAMS,
                "retrieval_query": "the bare question",
                "post_processing": "response.strip(); category 5 through get_cat_5_answer() from the pinned gpt_utils.py",
                "scoring": "eval_question_answering() from the pinned evaluation.py, executed unmodified; "
                           "round(score, 3) as in evaluate_qa.py",
                "aggregation": "evaluation_stats.analyze_aggr_acc: per-category mean; overall = sum of scores / "
                               "all questions, category 5 included",
            },
            "necessities": [
                "Category 5 answer key: gpt_utils.py and evaluation.py read qa['answer'] for category 5, but 444 of "
                "the 446 category 5 items in locomo10.json have only 'adversarial_answer', so the published script "
                "raises KeyError. The option shown beside 'Not mentioned in the conversation' is qa['answer'] where "
                "that key exists (2 items, as the script reads it) and qa['adversarial_answer'] otherwise (444 items).",
                "Category 5 option order: the script uses an unseeded random.random() < 0.5. The order here is a "
                f"fixed function of the question id (sha256 of '{CAT5_ORDER_SEED}:<qid>', even = 'Not mentioned' is "
                "option (a)) and is recorded per question in the trace.",
                "Session dates carry no timezone in the dataset. The wall-clock time is written unchanged in "
                "ISO 8601 with a 'Z' suffix because the `date` field needs an offset; no conversion is applied.",
            ],
            "free_choices": {
                "ingestion": "one namespace per conversation; one document per session, oldest first; text = "
                             "'DATE:' / 'CONVERSATION:' header, '<speaker>: <text>' lines, '[<speaker> shared "
                             "<caption>]' after a turn with a photo caption. Not sent: dia_id, img_url, query, "
                             "questions, answers, evidence, categories, and the dataset's generated observations, "
                             "session summaries and event summaries.",
                "supporting_context_template": SUPPORTING_CONTEXT,
                "context_format": "protocol.context.format_context, placed where the official script puts retrieved text",
            },
        }
        if self.protocol == "llm_judge_mem0":
            out["community_protocol"] = {
                "status": "NOT the official LoCoMo metric. Mem0's 'J' LLM-judge score (arXiv 2504.19413).",
                "sources": [official.provenance(MEM0_JUDGE[0], [MEM0_JUDGE[1]]),
                            official.provenance(MEM0_UTILS[0], [MEM0_UTILS[1], MEM0_EVALS[1], MEM0_SCORES[1]])],
                "questions": "categories 1-4 only (1,540); category 5 is not asked, as evals.py and llm_judge.py skip it",
                "judge": "evaluate_llm_judge() from the pinned llm_judge.py, executed unmodified",
                "judge_model": self.judge_model,
                "judge_model_note": "an alias, as in the pinned file; each call records the model name and system fingerprint the provider returned, which through a router is the alias and not a dated snapshot",
                "judge_params": self.judge_params,
                "judge_prompt_sha256": sha256_text(self.accuracy_prompt),
                "label_rule": "json.loads(extract_json(response))['label'] == 'CORRECT'; a response the pinned code "
                              "cannot parse (it would raise) is scored WRONG and counted",
                "judge_runs": self.judge_runs,
                "aggregation": "generate_scores.py: mean per category and mean over all judged questions; "
                               "with judge_runs > 1, per-run accuracy and its mean and standard deviation",
            }
            out["free_choices"].update({
                "reader_system_prompt": JUDGE_READER_SYSTEM,
                "reader_prompt": self.reader_prompt,
                "reader_prompt_template": self.reader_template,
                "reader_prompt_sha256": sha256_text(JUDGE_READER_SYSTEM + "\n" + self.reader_template),
                "reader_params": JUDGE_READER_PARAMS,
                "hypothesis": "the text after the last line-initial 'Answer:' (the whole response if absent); the "
                              "judge is not shown the reader's reasoning",
            })
        return out

    def deviations(self) -> list[str]:
        if self.protocol == "official_f1":
            return []
        out = [
            "COMMUNITY PROTOCOL, NOT THE OFFICIAL LoCoMo METRIC: answers are graded by Mem0's LLM judge "
            f"({self.judge_model}, pinned llm_judge.py) on categories 1-4 only (1,540 questions); the 446 category 5 "
            "questions are not asked. The official LoCoMo metric is token F1 over all 1,986 questions "
            "(protocol = 'official_f1'). The two numbers are not comparable.",
            "The reader prompt under this protocol is this harness's own, not LoCoMo's QA_PROMPT.",
        ]
        if self.judge_runs != 10:
            out.append(f"Judge runs per question: {self.judge_runs}. Mem0's paper reports the mean and standard "
                       "deviation over 10 runs.")
        if self._judge_override:
            out.append(f"Judge model overridden to {self._judge_override}; the pinned llm_judge.py uses {self.judge_model}.")
        return out

    # ------------------------------------------------------------------ data
    def _cat5_option(self, qa: dict) -> tuple[str, str]:
        """(text, source key) of the option shown beside "Not mentioned". See provenance()["necessities"]."""
        if "answer" in qa:
            return str(qa["answer"]), "answer"
        return str(qa["adversarial_answer"]), "adversarial_answer"

    def load(self) -> tuple[list[Unit], list[Question]]:
        data = json.loads(self.data_path.read_text(encoding="utf-8"))
        units: list[Unit] = []
        questions: list[Question] = []
        for sample in data:
            key = sample["sample_id"]
            conv = sample["conversation"]
            speakers = [conv["speaker_a"], conv["speaker_b"]]
            # A session is a `session_<n>` key holding turns. (conv-26 also has `session_<n>_date_time`
            # keys with no session; the authors' code ignores them in the same way.)
            numbers = sorted(int(k.split("_")[1]) for k in conv if re.fullmatch(r"session_\d+", k) and conv[k])
            stamped = [(parse_locomo_date(conv[f"session_{n}_date_time"]), n) for n in numbers]
            docs = []
            for (y, mo, d, h, mi), n in sorted(stamped):  # oldest first; ties keep session order
                date_time = conv[f"session_{n}_date_time"]
                iso = f"{y:04d}-{mo:02d}-{d:02d}T{h:02d}:{mi:02d}:00Z"
                docs.append(Doc(
                    id=f"session-{n:03d}",
                    content=session_text(date_time, conv[f"session_{n}"]),
                    date=iso,
                    metadata={"sessionDate": date_time, "sessionDateISO": iso, "sessionNumber": n},
                ))
            context = SUPPORTING_CONTEXT.format(speaker_a=speakers[0], speaker_b=speakers[1])
            if len(context) > 1500:
                raise ValueError(f"{key}: supportingContext is {len(context)} characters; the documented limit is 1500")
            units.append(Unit(key=key, docs=docs, supporting_context=context, meta={"speakers": speakers}))

            for index, qa in enumerate(sample["qa"]):
                cat = qa["category"]
                if cat == 5 and self.protocol == "llm_judge_mem0":
                    continue  # Mem0's evals.py and llm_judge.py skip category 5
                qid = f"{key}-q{index:04d}"  # position in the dataset's qa list; the same id under both protocols
                meta = {"category": cat, "sample_id": key, "qa_index": index, "speakers": speakers}
                if cat == 5:
                    option, source = self._cat5_option(qa)
                    first = not_mentioned_is_option_a(qid)
                    meta["cat5_options"] = ({"a": self.cat5_not_mentioned, "b": option} if first
                                            else {"a": option, "b": self.cat5_not_mentioned})
                    meta["cat5_not_mentioned_option"] = "a" if first else "b"
                    meta["cat5_other_option_source"] = source
                    gold = {"correct": self.cat5_not_mentioned,
                            **{k: qa[k] for k in ("answer", "adversarial_answer") if k in qa}}
                else:
                    gold = qa["answer"]
                questions.append(Question(qid=qid, unit=key, text=qa["question"], gold=gold,
                                          qtype=CATEGORY_NAMES[cat], meta=meta))
        return units, questions

    # ---------------------------------------------------------------- reader
    def search_query(self, q: Question) -> str:
        # gpt_utils.prepare_for_rag embeds q['question'] itself: no suffix and no answer options.
        return q.text

    def official_question(self, q: Question) -> str:
        """The question as get_gpt_answers() rewrites it before prompting."""
        cat = q.meta["category"]
        if cat == 2:
            return q.text + self.cat2_suffix
        if cat == 5:
            options = q.meta["cat5_options"]
            return (q.text + self.cat5_template).format(options["a"], options["b"])
        return q.text

    def answer_request(self, q: Question, context: str, profile: str | None) -> dict:
        if profile:
            context = f"## Profile\n{profile}\n\n{context}"
        if self.protocol == "official_f1":
            template = self.qa_prompt_cat5 if q.meta["category"] == 5 else self.qa_prompt
            # gpt_utils.py: query = query_conv + '\n\n' + QA_PROMPT.format(questions[0]), one user message.
            prompt = context + "\n\n" + template.format(self.official_question(q))
            return {"messages": [{"role": "user", "content": prompt}], "params": dict(OFFICIAL_READER_PARAMS)}
        speaker_a, speaker_b = q.meta["speakers"]
        prompt = self.reader_template.format(speaker_a=speaker_a, speaker_b=speaker_b, context=context, question=q.text)
        return {"messages": [{"role": "system", "content": JUDGE_READER_SYSTEM}, {"role": "user", "content": prompt}],
                "params": dict(JUDGE_READER_PARAMS)}

    def hypothesis(self, q: Question, answer_text: str) -> str:
        if self.protocol == "official_f1":
            if q.meta["category"] == 5:
                # gpt_utils.py: answer = get_cat_5_answer(answer, cat_5_answers[0]); then answer.strip()
                return self._get_cat_5_answer(answer_text, q.meta["cat5_options"]).strip()
            return answer_text.strip()
        return final_answer(answer_text)

    # ----------------------------------------------------------------- score
    def judge(self, q: Question, hypothesis: str, chat) -> JudgeOutcome:
        if self.protocol == "official_f1":
            return self._score_f1(q, hypothesis)
        return self._judge_mem0(q, hypothesis, chat)

    def _score_f1(self, q: Question, hypothesis: str) -> JudgeOutcome:
        cat = q.meta["category"]
        # The official function reads line['answer'] for every category (it is unused for category 5).
        answer = q.meta["cat5_options"]["b" if q.meta["cat5_not_mentioned_option"] == "a" else "a"] if cat == 5 else q.gold
        scores, _, _ = self._eval_qa([{"category": cat, "answer": answer, "prediction": hypothesis}], "prediction")
        score = float(round(scores[0], 3))  # evaluate_qa.py: answers['qa'][i][model_key + '_f1'] = round(exact_matches[i], 3)
        return JudgeOutcome(score=score, label=bool(score) if cat == 5 else None,
                            detail={"metric": "selected_not_mentioned" if cat == 5 else "f1", "unrounded": float(scores[0])},
                            calls=[])

    def _judge_mem0(self, q: Question, hypothesis: str, chat) -> JudgeOutcome:
        results: list = []
        labels: list[int] = []
        unparseable: list[int] = []
        for run in range(1, self.judge_runs + 1):
            self._judge_client.bind(chat, self._judge_override, {"judge_run": run}, results)
            try:
                labels.append(self._evaluate_llm_judge(q.text, q.gold, hypothesis))
            except (ValueError, KeyError, TypeError):
                # The pinned function has no handling for a response that is not JSON with a "label" key: the
                # script would stop. The call is kept in the trace and the answer is scored WRONG.
                labels.append(0)
                unparseable.append(run)
        return JudgeOutcome(
            score=sum(labels) / len(labels), label=labels,
            detail={"judge_model_requested": self._judge_override or self.judge_model, "unparseable_runs": unparseable},
            calls=[call_to_judgecall(r) for r in results],
        )

    def aggregate(self, rows: list[dict]) -> dict:
        return self._aggregate_f1(rows) if self.protocol == "official_f1" else self._aggregate_mem0(rows)

    def _aggregate_f1(self, rows: list[dict]) -> dict:
        # As analyze_aggr_acc: accumulate per category in file order, then sum categories in STATS_ORDER.
        counts: dict[int, int] = {}
        sums: dict[int, float] = {}
        for r in rows:
            cat = CATEGORY_OF[r["qtype"]]
            counts[cat] = counts.get(cat, 0) + 1
            sums[cat] = sums.get(cat, 0) + r["score"]
        total_n, total = 0, 0
        by_category = {}
        for cat in STATS_ORDER:
            if not counts.get(cat):
                continue
            by_category[str(cat)] = {"name": CATEGORY_NAMES[cat], "n": counts[cat], "sum": sums[cat],
                                     "mean": sums[cat] / counts[cat], "mean_rounded": round(sums[cat] / counts[cat], 3)}
            total += sums[cat]
            total_n += counts[cat]
        n_f1 = sum(counts.get(c, 0) for c in (1, 2, 3, 4))
        sum_f1 = sum(sums.get(c, 0) for c in (4, 1, 2, 3))
        return {
            "protocol": "official_f1",
            "overall": total / total_n if total_n else None,
            "overall_rounded": round(total / total_n, 3) if total_n else None,
            "n": total_n,
            "by_category": by_category,
            # Not printed by the official script. Category 5 is a selection accuracy, not an F1, and most
            # third-party reports leave it out; this is the mean over the F1-scored categories alone.
            "f1_categories_1_to_4": sum_f1 / n_f1 if n_f1 else None,
            "n_categories_1_to_4": n_f1,
            "headline": "overall",
            "headline_definition": "evaluation_stats.py 'Overall accuracy': (sum of token F1 over categories 1-4 + "
                                   "number of category 5 questions answered 'not mentioned') / all questions",
        }

    def _aggregate_mem0(self, rows: list[dict]) -> dict:
        runs = self.judge_runs
        labelled = []
        for r in rows:
            labels = [0] * runs if r["label"] == "failed_search" else r["label"]
            if not isinstance(labels, list) or len(labels) != runs:
                raise ValueError(f"{r['qid']}: expected {runs} judge label(s), found {labels!r}")
            labelled.append((CATEGORY_OF[r["qtype"]], labels))

        def summary(items: list[list[int]]) -> dict:
            per_run = [sum(labels[k] for labels in items) / len(items) for k in range(runs)]
            mean = sum(per_run) / runs
            squares = sum((x - mean) ** 2 for x in per_run)
            return {"accuracy_mean": mean, "accuracy_per_run": per_run,
                    "accuracy_sd_sample": math.sqrt(squares / (runs - 1)) if runs > 1 else None,
                    "accuracy_sd_population": math.sqrt(squares / runs) if runs > 1 else None,
                    "n": len(items)}

        by_category = {}
        for cat in (1, 2, 3, 4):  # generate_scores.py groups by numeric category
            items = [labels for c, labels in labelled if c == cat]
            if items:
                by_category[str(cat)] = {"name": CATEGORY_NAMES[cat], **summary(items)}
        overall = summary([labels for _, labels in labelled]) if labelled else {
            "accuracy_mean": None, "accuracy_per_run": [], "accuracy_sd_sample": None, "accuracy_sd_population": None, "n": 0}
        return {
            "protocol": "llm_judge_mem0",
            "judge_runs": runs,
            "llm_judge_accuracy_mean": overall["accuracy_mean"],
            "llm_judge_accuracy_per_run": overall["accuracy_per_run"],
            "llm_judge_accuracy_sd_sample": overall["accuracy_sd_sample"],
            "llm_judge_accuracy_sd_population": overall["accuracy_sd_population"],
            "n": overall["n"],
            "n_judge_responses_unparseable_scored_wrong": sum(len((r.get("detail") or {}).get("unparseable_runs") or [])
                                                             for r in rows),
            "by_category": by_category,
            "headline": "llm_judge_accuracy_mean",
            "headline_definition": "Mem0 'J' (community metric, not the official LoCoMo metric): share of category 1-4 "
                                   "questions the pinned judge labels CORRECT, averaged over judge runs",
        }

    # ---------------------------------------------------------------- export
    def export_official(self, run_dir: Path, traces: list[dict]) -> dict:
        """Write the run in the upstream file format so the authors' scripts can re-check it.

        official_f1: `official/locomo10_qa.json`, the file the authors' evaluate_qa.py writes (a
        list of {sample_id, qa}, each qa item carrying `<model_key>_prediction` and
        `<model_key>_f1`) and their evaluation_stats.analyze_aggr_acc reads.
        llm_judge_mem0: `official/mem0_llm_judge_input.json`, the --input_file of Mem0's llm_judge.py.
        """
        run_dir = Path(run_dir)
        out = run_dir / "official"
        out.mkdir(exist_ok=True)
        data = json.loads(self.data_path.read_text(encoding="utf-8"))
        by_sample: dict[str, dict[int, dict]] = {}
        for t in traces:
            by_sample.setdefault(t["meta"]["sample_id"], {})[t["meta"]["qa_index"]] = t

        if self.protocol == "llm_judge_mem0":
            path = out / "mem0_llm_judge_input.json"
            payload = {}
            for position, sample in enumerate(data):
                picked = by_sample.get(sample["sample_id"])
                if picked:
                    payload[str(position)] = [
                        {"question": sample["qa"][i]["question"], "answer": sample["qa"][i]["answer"],
                         "response": picked[i]["hypothesis"], "category": sample["qa"][i]["category"]}
                        for i in sorted(picked)]
            path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
            return {
                "files": [str(path.relative_to(run_dir))],
                "recheck": f"python {official.local_path(*MEM0_JUDGE)} --input_file {shlex.quote(str(path))}",
                "note": "Re-judging calls the OpenAI API (paid) and needs the mem0ai package. The labels this run "
                        "obtained are in the per-question traces.",
            }

        manifest = run_dir / "manifest.json"
        reader = json.loads(manifest.read_text(encoding="utf-8"))["model_choices"]["reader"]["model"] if manifest.exists() else "reader"
        model_key = f"{reader}_supermemory"  # the authors' keys are '<model>' or '<model>_<rag mode>_top_<k>'
        samples = []
        for sample in data:
            picked = by_sample.get(sample["sample_id"])
            if not picked:
                continue
            items = []
            for i in sorted(picked):
                qa = dict(sample["qa"][i])
                if "answer" not in qa:  # category 5: evaluation.py reads qa['answer']; see provenance()["necessities"]
                    qa["answer"] = self._cat5_option(qa)[0]
                qa[model_key + "_prediction"] = picked[i]["hypothesis"]
                qa[model_key + "_f1"] = picked[i]["judge"]["score"]
                items.append(qa)
            samples.append({"sample_id": sample["sample_id"], "qa": items})
        path = out / "locomo10_qa.json"
        path.write_text(json.dumps(samples, ensure_ascii=False, indent=2), encoding="utf-8")
        stats = out / "locomo10_qa_stats.json"
        args = [official.local_path(*STATS), self.data_path, path, stats, model_key]
        return {
            "files": [str(path.relative_to(run_dir))],
            "model_key": model_key,
            "recheck": f"python -I -c {shlex.quote(RECHECK_SNIPPET)} " + " ".join(shlex.quote(str(a)) for a in args),
            "note": "Runs the authors' analyze_aggr_acc on the exported file (needs tqdm) and prints, per category, "
                    "'<category> <n> <sum> <mean>' and 'Overall accuracy'. rag=False because the official retrieval "
                    "recall is defined over dia_ids, which a memory system does not return.",
        }
