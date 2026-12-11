"""LongMemEval-S (Wu et al., ICLR 2025, arXiv 2410.10813).

What the official protocol fixes, and how this adapter follows it:

* Data: `longmemeval_s_cleaned.json`, the authors' current release (it replaced
  the original in September 2025), pinned by revision and sha256. All 500
  questions are run, including the 30 abstention questions.
* Judge: the authors' `evaluate_qa.py`. The prompt for each question type is
  produced by calling the authors' own `get_anscheck_prompt` function, loaded
  from the pinned file. Model `gpt-4o-2024-08-06` (the snapshot the script maps
  "gpt-4o" to), temperature 0, max_tokens 10, n 1. A response is correct when
  it contains "yes", exactly as in the script.
* Aggregation: as `print_qa_metrics.py`: per-type accuracy, task-averaged
  accuracy (macro over the six types), overall accuracy (micro over all 500),
  and abstention accuracy (the 30 `_abs` questions).

What the protocol leaves free, per the authors' README ("you may directly feed
the timestamped history to your own chat system, collect the output, and
evaluate with the evaluation script we provide"): the memory system, the reader
model, and the reader prompt. Those choices are in this file and in the run
config, and are recorded in every trace.
"""

from __future__ import annotations

import json
import re
from collections import defaultdict
from datetime import datetime
from pathlib import Path

from protocol import official
from protocol.ledger import sha256_text
from protocol.types import Doc, JudgeOutcome, Question, Unit, call_to_judgecall

DATA = ("longmemeval_data", "longmemeval_s_cleaned.json")
EVAL = ("longmemeval_code", "src/evaluation/evaluate_qa.py")
METRICS = ("longmemeval_code", "src/evaluation/print_qa_metrics.py")

# Order used by the authors' print_qa_metrics.py
QTYPES = ["single-session-user", "single-session-preference", "single-session-assistant", "multi-session",
          "temporal-reasoning", "knowledge-update"]

# Judge call parameters, as in evaluate_qa.py (kwargs passed to chat.completions.create).
JUDGE_PARAMS = {"n": 1, "temperature": 0, "max_tokens": 10}

# Describes the data to Supermemory's memory extraction (the documented per-namespace
# `supportingContext`). It is identical for every question, was written from the
# dataset's format alone, and contains nothing about any question or answer.
SUPPORTING_CONTEXT = (
    "This namespace holds the chat history between one person (the user) and their AI assistant. "
    "Each document is one chat session and begins with the date and time the session took place. "
    "Lines starting with 'user:' are written by the user; lines starting with 'assistant:' are the assistant's replies. "
    "The memories belong to the user. Record what the user says about themselves and their life: facts, events and "
    "when they happened, plans, purchases, people and places, quantities, opinions and preferences, and any change "
    "to something stated earlier. Resolve relative dates such as 'yesterday' or 'last week' against the session date. "
    "Also record specific information, recommendations and details the assistant gave the user, since the user may "
    "ask about them later. Keep exact names, numbers and dates."
)

READER_SYSTEM = (
    "You are a personal assistant with long-term memory. You answer the user using what your memory system "
    "retrieved from your past chat sessions with them."
)

READER_TEMPLATE = """Here is what your memory system retrieved from your past chat sessions with the user. \
"Memories" are facts recorded from past sessions. "Conversation excerpts" are verbatim passages from those sessions. \
Each item is headed by its session date: the date of the session it comes from, which is when it was said. \
A memory can also show an event date: the date the memory system worked out for when the thing it describes \
happened. The system has already resolved expressions such as "yesterday" or "last week" to get it, and it is shown \
when it differs from the session date. To say when something happened, use the event date where one is shown; \
where none is shown, work it out from the item's own words and its session date. A memory marked "inferred" was \
deduced by the memory system, not stated outright. Indented lines under a memory are other memories the system \
linked to it: an earlier version it replaced, a later version that replaces it, or related detail. Where two \
versions of a fact differ, the one from the later session is the current state.

{context}

Current date: {question_date}
Question: {question}

Answer step by step:
1. List the retrieved facts that bear on the question, each with its session date.
2. Reason over them. For questions about time, work from the session dates and the current date and show the \
arithmetic. When two facts conflict, the one from the later session describes the current state. For questions \
that need counting or combining, go through every relevant item before totalling.
3. Give the final answer on a last line starting with "Answer:".

Two kinds of message are handled differently.
- A question about the past sessions (what the user told you, what happened, when, how many, what you said) is \
answered only from the retrieved information. If it does not contain what is asked, say that this was not \
mentioned in your past conversations instead of guessing.
- A request for a recommendation, a suggestion or advice is answered as a helpful assistant would: give concrete \
suggestions from your general knowledge, shaped by what the retrieved information shows about this user (their \
stated preferences, interests, constraints and past experiences), and say which of those you took into account. \
Do not ask them to repeat what they have already told you, and do not decline because the past sessions do not \
contain the answer."""

# [benchmark] reader_prompt = "neutral": the same prompt without the paragraph that treats a request for a
# recommendation separately. That paragraph was added after preference questions scored 2 of 5 on dev data, so it
# is aimed at one question type; the neutral prompt has no rule aimed at a type.
_head, _sep, _ = READER_TEMPLATE.partition("Two kinds of message are handled differently.")
assert _sep
READER_TEMPLATES = {
    "tuned": READER_TEMPLATE,
    "neutral": _head + ("Answer from the retrieved information. If it does not contain what is asked, say that this "
                        "was not mentioned in your past conversations instead of guessing."),
}


def parse_lme_date(value: str) -> datetime:
    """'2023/05/20 (Sat) 02:21' -> datetime. The dataset carries no timezone."""
    m = re.fullmatch(r"(\d{4})/(\d{2})/(\d{2}) \(\w{3}\) (\d{2}):(\d{2})", value.strip())
    if not m:
        raise ValueError(f"unexpected LongMemEval date format: {value!r}")
    y, mo, d, h, mi = map(int, m.groups())
    return datetime(y, mo, d, h, mi)


def session_text(date: str, turns: list[dict]) -> str:
    lines = [f"Session date: {date}", ""]
    for turn in turns:
        lines.append(f"{turn['role']}: {turn['content']}")
    return "\n".join(lines)


class LongMemEvalS:
    name = "longmemeval_s"

    def __init__(self, cfg: dict, data_dir: Path):
        self.cfg = cfg
        official.ensure(*EVAL)
        official.ensure(*METRICS)
        self.data_path = official.ensure(*DATA)
        syms = official.load_symbols(*EVAL, ["get_anscheck_prompt", "model_zoo"])
        self._anscheck = syms["get_anscheck_prompt"]
        self.judge_model = syms["model_zoo"]["gpt-4o"][0]  # 'gpt-4o-2024-08-06'
        # Optional, and always recorded as a deviation: a different judge model (for example once the
        # official snapshot is retired), with parameter changes that model requires.
        self._judge_override = cfg.get("judge_model_override")
        self._judge_params_override = cfg.get("judge_params_override")
        self.reader_prompt = cfg.get("reader_prompt", "tuned")
        if self.reader_prompt not in READER_TEMPLATES:
            raise ValueError(f"[benchmark].reader_prompt must be one of {list(READER_TEMPLATES)}, got {self.reader_prompt!r}")
        self.reader_template = READER_TEMPLATES[self.reader_prompt]

    def provenance(self) -> dict:
        return {
            "paper": "arXiv:2410.10813 (ICLR 2025)",
            "dataset": official.provenance(DATA[0], [DATA[1]]),
            "official_evaluation": official.provenance(EVAL[0], [EVAL[1], METRICS[1]]),
            "official_protocol": {
                "judge_model": self.judge_model,
                "judge_params": JUDGE_PARAMS,
                "judge_prompt": "get_anscheck_prompt() from the pinned evaluate_qa.py, called unmodified",
                "label_rule": "'yes' in response.lower()",
                "aggregation": "print_qa_metrics.py: per-type, task-averaged, overall, abstention",
            },
            "free_choices": {
                "reader_system_prompt": READER_SYSTEM,
                "reader_prompt": self.reader_prompt,
                "reader_prompt_template": self.reader_template,
                "reader_prompt_sha256": sha256_text(READER_SYSTEM + "\n" + self.reader_template),
                "supporting_context": SUPPORTING_CONTEXT,
            },
        }

    def deviations(self) -> list[str]:
        out = []
        if self._judge_override:
            out.append(f"Judge model overridden to {self._judge_override}; the official judge is {self.judge_model}. "
                       "The judge prompt and the yes/no label rule are unchanged.")
        if self._judge_params_override is not None:
            out.append(f"Judge call parameters {self._judge_params_override} replace the official {JUDGE_PARAMS}.")
        return out

    def load(self) -> tuple[list[Unit], list[Question]]:
        data = json.loads(self.data_path.read_text(encoding="utf-8"))
        units: list[Unit] = []
        questions: list[Question] = []
        for entry in data:
            qid = entry["question_id"]
            sessions = list(zip(entry["haystack_dates"], entry["haystack_sessions"]))
            # Oldest first, as Supermemory's ingestion guidance asks; ties keep dataset order.
            order = sorted(range(len(sessions)), key=lambda i: (parse_lme_date(sessions[i][0]), i))
            docs = []
            for rank, i in enumerate(order):
                date, turns = sessions[i]
                iso = parse_lme_date(date).strftime("%Y-%m-%dT%H:%M:%SZ")
                # Only `role` and `content` are used. `has_answer` and the dataset's session ids (some of which
                # start with "answer_") are gold labels and never leave this machine.
                clean = [{"role": t["role"], "content": t["content"]} for t in turns]
                docs.append(Doc(
                    id=f"session-{rank + 1:03d}",
                    content=session_text(date, clean),
                    date=iso,
                    metadata={"sessionDate": date, "sessionDateISO": iso, "sessionNumber": rank + 1},
                ))
            units.append(Unit(key=qid, docs=docs, supporting_context=SUPPORTING_CONTEXT))
            questions.append(Question(
                qid=qid, unit=qid, text=entry["question"], gold=entry["answer"], qtype=entry["question_type"],
                question_date=entry["question_date"], meta={"abstention": "_abs" in qid},
            ))
        return units, questions

    def search_query(self, q: Question) -> str:
        return q.text

    def reference_date(self, q: Question) -> str | None:
        """The date the question is asked, from the dataset; used only when a run opts into the reference-date header."""
        return parse_lme_date(q.question_date).strftime("%Y-%m-%dT%H:%M:%SZ")

    def answer_request(self, q: Question, context: str, profile: str | None) -> dict:
        if profile:
            context = f"## User profile\n{profile}\n\n{context}"
        prompt = self.reader_template.format(context=context, question_date=q.question_date, question=q.text)
        return {
            "messages": [{"role": "system", "content": READER_SYSTEM}, {"role": "user", "content": prompt}],
            "params": {"temperature": 0, "max_tokens": 800},
        }

    def hypothesis(self, q: Question, answer_text: str) -> str:
        # The official judge is given the model's whole response, reasoning included.
        return answer_text.strip()

    def judge(self, q: Question, hypothesis: str, chat) -> JudgeOutcome:
        prompt = self._anscheck(q.qtype, q.text, q.gold, hypothesis, abstention="_abs" in q.qid)
        model = self._judge_override or self.judge_model
        params = dict(JUDGE_PARAMS if self._judge_params_override is None else self._judge_params_override)
        res = chat(model=model, messages=[{"role": "user", "content": prompt}], params=params)
        label = "yes" in res.text.strip().lower()
        return JudgeOutcome(score=1.0 if label else 0.0, label=label,
                            detail={"judge_model_requested": model}, calls=[call_to_judgecall(res)])

    def aggregate(self, rows: list[dict]) -> dict:
        by_type: dict[str, list[float]] = defaultdict(list)
        abstention: list[float] = []
        for r in rows:
            by_type[r["qtype"]].append(r["score"])
            if "_abs" in r["qid"]:
                abstention.append(r["score"])
        present = [t for t in QTYPES if by_type.get(t)]
        per_type = {t: {"accuracy": sum(by_type[t]) / len(by_type[t]), "correct": int(sum(by_type[t])),
                        "n": len(by_type[t])} for t in present}
        all_scores = [s for t in present for s in by_type[t]]
        return {
            "overall_accuracy": sum(all_scores) / len(all_scores) if all_scores else None,
            "task_averaged_accuracy": sum(v["accuracy"] for v in per_type.values()) / len(per_type) if per_type else None,
            "abstention_accuracy": sum(abstention) / len(abstention) if abstention else None,
            "n": len(all_scores),
            "n_correct": int(sum(all_scores)),
            "n_abstention": len(abstention),
            "by_question_type": per_type,
            "headline": "overall_accuracy",
        }

    def export_official(self, run_dir: Path, traces: list[dict]) -> dict:
        """Write the run in the authors' own file formats so their scripts can re-check it.

        `official/hypotheses.jsonl` is the input format of evaluate_qa.py;
        `official/hypotheses.jsonl.eval-results-gpt-4o` is its output format and
        is what print_qa_metrics.py reads. The file keeps that name whatever
        model judged; each line records the model the provider reported.
        """
        out = Path(run_dir) / "official"
        out.mkdir(exist_ok=True)
        hyp, res = out / "hypotheses.jsonl", out / "hypotheses.jsonl.eval-results-gpt-4o"
        with open(hyp, "w", encoding="utf-8") as fh, open(res, "w", encoding="utf-8") as fr:
            for t in traces:
                entry = {"question_id": t["qid"], "hypothesis": t["hypothesis"]}
                fh.write(json.dumps(entry) + "\n")
                served = (t["judge"]["calls"][0]["served_model"] if t["judge"]["calls"] else None) or self.judge_model
                entry = {**entry, "autoeval_label": {"model": served, "label": bool(t["judge"]["label"] is True)}}
                fr.write(json.dumps(entry) + "\n")
        return {
            "files": [str(hyp.relative_to(run_dir)), str(res.relative_to(run_dir))],
            "recheck": f"python {official.shell_path(official.local_path(*METRICS))} {official.shell_path(res)} "
                       f"{official.shell_path(self.data_path)}",
            "recheck_note": "print_qa_metrics.py asserts that every label was produced by gpt-4o-2024-08-06 under that "
                            "exact name. It stops on a run whose judge was replaced, and on one whose judge was reached "
                            "through a router that reports the model under a prefixed name.",
        }
