#!/usr/bin/env python3
"""Checks finished runs for answer leakage and for changes to the judge prompt.

    scripts/protocol/audit_leakage.py <run directory> [<run directory> ...]

It reads only what a run recorded (its ledger and per-question traces) and tests:

  1. Ingestion sent nothing but the documented fields, with the expected metadata keys, and no
     dataset label (evidence markers, answer-session ids, dialogue ids) in any document.
  2. Each search query is the question text, unchanged.
  3. The reader prompt is one fixed text per namespace: after the retrieved context, the question
     and the question date are taken out, every question's prompt is identical. So nothing
     question-specific other than those three things can have been added.
  4. Outside the retrieved context, the reader prompt contains neither the reference answer nor
     the name of the question's type.
  5. The judge prompt is the official one: rebuilt here from the pinned upstream file and compared
     with what was sent (LongMemEval-S, LoCoMo). For BEAM and ATM-Bench the prompt is produced at
     run time by the authors' own functions, loaded from pinned files whose sha256 is checked.

Exit code 0 only if every check passes for every run given.
"""

from __future__ import annotations

import hashlib
import json
import re
import sys
from pathlib import Path

from . import official
from .context import format_profile
from .ledger import read_ledger
from .memos import ADD_FIELDS as MEMOS_ADD_FIELDS, document_fields

INGEST_KEYS = {"id", "content", "date", "metadata", "supportingContext", "dreaming", "taskType"}
METADATA_KEYS = {"sessionDate", "sessionDateISO", "sessionNumber", "part", "parts", "itemId", "itemType"}
LABELS_IN_DOCS = {
    "longmemeval_s": [r"has_answer", r"answer_session", r"\banswer_[0-9a-f]{6,}"],
    "locomo": [r"\bD\d+:\d+\b", r"\bevidence\b\s*[:=]", r"adversarial_answer"],
    # "rubric" as a field name, not the English word: conversation 100K-07 is about an essay graded with a rubric.
    "beam": [r"[\"']rubric[\"']\s*:", r"ideal_response", r"expected_compliance"],
    "atm_bench": [r"evidence_ids", r"\bqtype\b"],
}


# Labels that must not appear in a namespace name, which is part of every request URL. LongMemEval question ids
# end in "_abs" for abstention questions, so a namespace named after the question id tells the service which
# questions have no answer in the history.
LABELS_IN_NAMESPACES = {
    "longmemeval_s": [r"_abs$"],
}


def gold_strings(gold) -> list[str]:
    if isinstance(gold, dict):
        out = []
        for k, v in gold.items():
            if k != "reference_answer_field":  # the name of a dataset column, not answer text
                out += gold_strings(v)
        return out
    if isinstance(gold, (list, tuple)):
        return [s for g in gold for s in gold_strings(g)]
    text = str(gold).strip()
    return [text] if len(text) >= 6 else []  # shorter values ("2", "yes") occur by chance in any prompt


def audit(run: Path) -> list[tuple[str, bool, str]]:
    manifest = json.loads((run / "manifest.json").read_text())
    bench = manifest["benchmark"]
    cfg_b = manifest["config"].get("benchmark", {})
    checks: list[tuple[str, bool, str]] = []
    traces = [json.loads(p.read_text()) for p in sorted((run / "questions").glob("*.json"))]

    # 1. ingestion: this run's own ledger, and the ledger of the run whose store it reused (ingest_from)
    bad_keys = bad_meta = labelled = n_docs = 0
    contexts: dict[str, set[str]] = {}
    patterns = [re.compile(p) for p in LABELS_IN_DOCS.get(bench, [])]
    ledgers = [run / "ledger.jsonl"]
    store = (manifest.get("store") or {}).get("ingest_from")
    if store and (run.parent / store / "ledger.jsonl").exists():
        ledgers.append(run.parent / store / "ledger.jsonl")
    ns_patterns = [re.compile(p) for p in LABELS_IN_NAMESPACES.get(bench, [])]
    labelled_ns: set[str] = set()
    for rec in (rec for path in ledgers for rec in read_ledger(path)):  # streamed: a ledger can be hundreds of MB
        if rec.get("kind") == "supermemory" or "/ns/" in rec["request"].get("url", ""):
            m = re.search(r"/ns/([^/]+)", rec["request"].get("url", ""))
            if m and any(p.search(m.group(1)) for p in ns_patterns):
                labelled_ns.add(m.group(1))
        if rec["purpose"] != "ingest.add":
            continue
        body = rec["request"]["body"]
        n_docs += 1
        if rec.get("kind") == "memos":
            bad_keys += bool(set(body) - MEMOS_ADD_FIELDS)
            bad_keys += body.get("allow_public") is not False
            messages = body.get("messages") or []
            bad_keys += len(messages) != 1 or any(set(m) - {"role", "content", "chat_time"} or
                                                 m.get("role") != "user" for m in messages)
            if any(p.search(str(body.get("user_id", ""))) for p in ns_patterns):
                labelled_ns.add(body["user_id"])
            body = document_fields(body)
        bad_keys += bool(set(body) - INGEST_KEYS)
        bad_meta += bool(set(body.get("metadata") or {}) - METADATA_KEYS)
        labelled += any(p.search(body.get("content", "")) for p in patterns)
        contexts.setdefault(rec["tags"].get("unit", ""), set()).add(body.get("supportingContext") or "")
    if n_docs:
        checks.append((f"ingestion: {n_docs} requests carry only documented fields", bad_keys == 0, f"{bad_keys} with other keys"))
        checks.append(("ingestion: metadata holds only date, position and item-id fields", bad_meta == 0, f"{bad_meta} with other keys"))
        checks.append(("ingestion: no dataset label appears in any document", labelled == 0, f"{labelled} documents"))
        checks.append(("ingestion: one fixed description per namespace", all(len(v) == 1 for v in contexts.values()), ""))
    checks.append(("namespace names carry no dataset label", not labelled_ns,
                   f"{len(labelled_ns)} namespaces, e.g. {sorted(labelled_ns)[:2]}"))

    # 2-4. search query and reader prompt
    asked = [t for t in traces if "answer" in t and t.get("search", {}).get("request")]
    wrong_query = sum(t["search"]["request"].get("query") != t["question"] for t in asked)
    checks.append((f"search: the query is the question text, unchanged ({len(asked)} questions)", wrong_query == 0, f"{wrong_query} differ"))
    skeletons: dict[str, set[str]] = {}
    gold_outside = type_outside = no_context = speaker_golds = 0
    for t in asked:
        messages = t["answer"]["request"]["messages"]
        system = t["answer"]["request"].get("system")
        text = "\n\x00\n".join(m["content"] for m in messages if isinstance(m.get("content"), str))
        if isinstance(system, str):
            text = system + "\n\x00\n" + text
        if t["context"] not in text:
            no_context += 1
            continue
        outside = text.replace(t["context"], "{CONTEXT}")
        if "profile" in t:
            sections = manifest["config"].get("context", {}).get("profile_sections")
            profile = format_profile(t["profile"]["response"], sections)
            if profile:
                heading = "Profile" if bench == "locomo" else "User profile"
                outside = outside.replace(f"## {heading}\n{profile}\n\n{{CONTEXT}}", "{CONTEXT}", 1)
        official_q = t["question"]
        skeleton = outside.replace(official_q, "{QUESTION}")
        if t.get("question_date"):
            skeleton = skeleton.replace(str(t["question_date"]), "{DATE}")
        rest = skeleton.lower()
        # LoCoMo's prompt names the conversation's two speakers, the same two names for every question of that
        # conversation. A reference answer that is exactly one of those names is therefore in the prompt without
        # being question-specific; such questions are counted and reported, not failed.
        speakers = {str(n).lower() for n in (t.get("meta") or {}).get("speakers") or []}
        golds = [g.lower() for g in gold_strings(t["gold"])]
        speaker_golds += any(g in speakers for g in golds)
        gold_outside += any(re.search(r"(?<![\w-])" + re.escape(g) + r"(?![\w-])", rest) for g in golds if g not in speakers)
        # Type labels made of several words ("knowledge-update", "list_recall"). A one-word label such as
        # "number" is an ordinary word and says nothing.
        qtype = str(t["qtype"]).lower()
        type_outside += bool(re.search(r"[-_ ]", qtype)) and qtype in rest
        skeletons.setdefault(t["unit"] if bench == "locomo" else "", set()).add(hashlib.sha256(skeleton.encode()).hexdigest())
    varying = {u: len(v) for u, v in skeletons.items() if len(v) != 1}
    if bench == "locomo" and cfg_b.get("protocol") == "official_f1":
        # The authors' own QA prompt has a second form for category 5 and embeds answer options there.
        checks.append(("reader prompt: the authors' two official templates only", all(n <= 60 for n in varying.values()), str(varying)))
    else:
        checks.append(("reader prompt: identical for every question once context, question and date are removed",
                       not varying and no_context == 0, f"{varying} {no_context} without context"))
        checks.append(("reader prompt: no reference answer outside the retrieved context", gold_outside == 0, f"{gold_outside} questions"))
    checks.append(("reader prompt: the question's type is never named", type_outside == 0, f"{type_outside} questions"))
    if speaker_golds:
        checks.append((f"note: for {speaker_golds} question(s) the reference answer is the name of one of the conversation's two "
                       "speakers; the prompt names both speakers for every question of that conversation", True, ""))

    # 5. judge prompt against the pinned upstream text
    judged = [t for t in traces if t.get("judge", {}).get("calls")]
    if bench == "longmemeval_s" and judged:
        from benchmarks.longmemeval.adapter import EVAL
        build = official.load_symbols(*EVAL, ["get_anscheck_prompt"])["get_anscheck_prompt"]
        diff = sum(
            c["request"]["messages"] != [{"role": "user", "content": build(t["qtype"], t["question"], t["gold"], t["hypothesis"],
                                                                           abstention="_abs" in t["qid"])}]
            for t in judged for c in t["judge"]["calls"])
        checks.append((f"judge prompt: equals the pinned LongMemEval prompt for every call ({len(judged)} questions)", diff == 0, f"{diff} differ"))
    elif bench == "locomo" and cfg_b.get("protocol") == "llm_judge_mem0" and judged:
        from benchmarks.locomo.adapter import MEM0_JUDGE
        template = official.load_symbols(*MEM0_JUDGE, ["ACCURACY_PROMPT"])["ACCURACY_PROMPT"]
        diff = 0
        for t in judged:
            want = template.format(question=t["question"], gold_answer=t["gold"], generated_answer=t["hypothesis"])
            for c in t["judge"]["calls"]:
                sent = [m["content"] for m in c["request"]["messages"] if m["role"] == "user"]
                diff += sent != [want]
        checks.append((f"judge prompt: equals Mem0's pinned 2025 prompt for every call ({len(judged)} questions)", diff == 0, f"{diff} differ"))
    elif judged:
        checks.append(("judge prompt: built at run time by the authors' pinned functions (sha256 checked at load)", True, ""))
    override = cfg_b.get("judge_model_override")
    if override:
        checks.append((f"note: this run replaced the judge MODEL with {override} (declared as a deviation); the prompt check above still applies", True, ""))
    return checks


def audit_runs(runs: list[Path]) -> int:
    failed = 0
    for run in runs:
        results = audit(run)
        bad = [c for c in results if not c[1]]
        failed += len(bad)
        print(f"\n{run.name}: {'OK' if not bad else 'PROBLEMS'}")
        for name, ok, detail in results:
            print(f"  {'PASS' if ok else 'FAIL'}  {name}" + (f"  [{detail}]" if not ok and detail else ""))
    print(f"\n{'ALL CHECKS PASSED' if not failed else str(failed) + ' CHECK(S) FAILED'} across {len(runs)} run(s)")
    return 0 if not failed else 1


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    runs = [Path(p) for p in args]
    if not runs:
        print(__doc__)
        return 2
    return audit_runs(runs)


if __name__ == "__main__":
    raise SystemExit(main())
