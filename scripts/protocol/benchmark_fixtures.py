"""Record what every benchmark adapter produces over its full dataset, for the TypeScript port's tests.

For each benchmark settings table a published config uses (plus the documented variants), this loads the
adapter on the pinned data and records, for every unit and question, digests of: the documents, the question,
the search query and reference date, two reader requests, the hypothesis drawn from a sample reader answer, and
the judge outcome with every judge request, using a deterministic stand-in for the judge model. It also records
provenance, deviations and the aggregate. src/protocol/tests/benchmark-parity.test.ts recomputes all of it.

Usage: PYTHONPATH=src python scripts/protocol/benchmark_fixtures.py [--only NAME] [--dump DIR]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from protocol import registry  # noqa: E402
from protocol.types import call_to_judgecall  # noqa: E402

import port_wording  # noqa: E402

OUT = ROOT / "src" / "protocol" / "tests" / "fixtures" / "benchmarks"

CONTEXT = "## Memories\n- [1] {braces} stay as they are; ünïcödé and   too.\n\n## Conversation excerpts\n(none)"
PROFILE = "Name: Sam. Prefers short answers."

CASES = {
    "longmemeval_s": [
        {},
        {"judge_model_override": "gpt-6-luna", "judge_params_override": {"max_tokens": 2000}},
        {"judge_model_override": "gpt-6.2-sol", "judge_params_override": {"max_tokens": 2000}},
    ],
    "locomo": [
        {"protocol": "official_f1"},
        {"judge_runs": 1, "protocol": "llm_judge_mem0"},
        {"judge_model_override": "gpt-6-luna", "judge_runs": 1, "protocol": "llm_judge_mem0"},
        {"judge_runs": 2, "protocol": "llm_judge_mem0", "reader_prompt": "neutral"},
    ],
    "beam": [
        {"max_doc_bytes": 20000, "tier": "100K"},
        {"judge_model_override": "gpt-6-luna", "max_doc_bytes": 20000, "tier": "100K"},
        {"max_doc_bytes": 20000, "tier": "500K"},
        {"max_doc_bytes": 20000, "tier": "1M"},
        {"tier": "100K", "reader_prompt": "neutral", "chat_variant": "full"},
        {"tier": "1M"},
    ],
    "atm_bench": [
        {"question_set": "full"},
        {"question_set": "hard", "reader_prompt": "authors"},
        {"judge_model_override": "gpt-4.1", "memory_text": "short_caption", "question_set": "full", "reader_prompt": "neutral"},
        {"judge_model_override": "gpt-4o-mini", "max_items": 500, "question_set": "hard"},
    ],
}

# Judge replies, chosen by a hash of the request. They cover the parse paths of each official evaluator:
# well-formed, fenced, malformed (repaired or scored as the evaluator scores it) and, rarely, unusable.
REPLIES = {
    "longmemeval_s": ["yes", "no", "Yes, the response is correct.", "No.", "YES"],
    "locomo": ['{"label": "CORRECT"}', '{"label": "WRONG"}', '```json\n{"label": "CORRECT"}\n```',
               "The answer is CORRECT", '{"label": "correct"}'],
    "beam": ['{"score": 1.0, "reason": "covered"}', '{"score": 0.5, "reason": "partly"}', '{"score": 0, "reason": "no"}',
             '```json\n{"score": 0.5, "reason": "fenced"}\n```', '{\n  "score": 1.0,\n  "reason": "uses \\(x\\) notation"\n}',
             'Here: {"score": "1", "reason": "string score"} done', '{"score": 0.0, "reason": "trailing comma",}',
             "{'score': 0.5, 'reason': 'single quotes'}", '{"score": 1, "reason": "ok"}', '{"score": 0.0, "reason": "none"}',
             '{"score": 1.0, "reason": "a"} {"score": 0.0, "reason": "b"}', '{"reason": "no score field"}'],
    "beam_alignment": ["YES", "no", "Yes.", "NO", "yes, same event"],
    # ATM-Bench judges through the Responses API. A [text, raw] entry also carries the raw response body, whose
    # `output` items the authors' client reads when the text is empty (output text parts, refusals).
    "atm_bench": [
        '{"explanation": "The prediction matches.", "accuracy": "true"}', '{"accuracy": false, "explanation": "Different date."}',
        '```json\n{"explanation": "ok", "accuracy": true}\n```', "The prediction is correct.", "No: the numbers differ.",
        '"accuracy": false because the time differs', '{"accuracy": "TRUE", "explanation": {"steps": [1, 2.5, "x"]}}',
        '{"accuracy": null}', '{"verdict": "yes"}', "", "   ", "",
        ["", {"output": [{"type": "message", "content": [
            {"type": "output_text", "text": '  {"accuracy": true, "explanation": "from output items"}  '}]}]}],
        ["", {"output": [{"type": "message", "content": [{"type": "refusal", "refusal": "I can't help with that."}]}]}],
        ["", {"output": [{"type": "refusal", "refusal": ["Refused", " (code 429) "]}, "junk", 7]}],
        "\u00fc" * 260 + " accurate " + "\u00e9" * 260,
    ],
}


def norm(v):
    """Integral floats as ints: JSON from JavaScript cannot tell 1.0 from 1 (a declared difference)."""
    if isinstance(v, float) and math.isfinite(v) and v.is_integer() and abs(v) < 2**53:
        return int(v)
    if isinstance(v, (list, tuple)):
        return [norm(x) for x in v]
    if isinstance(v, dict):
        return {k: norm(x) for k, x in v.items()}
    return v


def canonical(v) -> str:
    return json.dumps(norm(v), sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def digest(v) -> str:
    return hashlib.sha256(canonical(v).encode("utf-8")).hexdigest()[:16]


class FakeResult:
    def __init__(self, text, request, seq, raw=None):
        self.text, self.request, self.seq, self.raw = text, request, seq, raw
        self.served_model, self.usage = "fake-judge", None


def fake_chat(benchmark: str, calls: list):
    def chat(*, model=None, messages=None, params=None, tags=None, api="chat", body=None):
        request = {"api": api, "body": body} if api == "responses" else {"model": model, "messages": messages,
                                                                          "params": params or {}}
        request["tags"] = tags or {}
        pool = REPLIES[benchmark]
        if benchmark == "beam" and messages and messages[0]["role"] == "system":
            pool = REPLIES["beam_alignment"]
        reply = pool[int(digest(request), 16) % len(pool)]
        text, raw = reply if isinstance(reply, list) else (reply, None)
        res = FakeResult(text, request, len(calls) + 1, raw)
        calls.append(res)
        return res
    return chat


# ATM-Bench sample answers: the gold answer, variants of it that its scorers treat differently, and one answer
# full of what Python's and JavaScript's text handling disagree on (fullwidth letters, Arabic-Indic digits, long s).
ATM_ODD_ANSWER = ("\uff34\uff4f\uff44\uff41\uff59 at \u0661\u0662:\u0663\u0660 pm: \u00a31,234.50 on 3rd Sept 2023, "
                  "\u017feven items; 20220703_210745, EMAIL202201010001")


def atm_sample(q) -> str:
    gold = q.gold
    first_digit = next((i for i, c in enumerate(gold) if c in "0123456789"), None)
    bumped = gold if first_digit is None else (
        gold[:first_digit] + str((int(gold[first_digit]) + 1) % 10) + gold[first_digit + 1:])
    variants = [gold, gold.upper(), f"It was {gold} (as far as I can tell).", bumped, "Unknown", f"**{gold}**",
                gold.replace(", ", " and "), ATM_ODD_ANSWER]
    return variants[int(digest(q.qid), 16) % len(variants)]


def fake_search(q, item_ids: list) -> dict:
    """Search results for ATM-Bench's retrieval metrics: evidence and other items, in the shapes the API returns."""
    h = int(digest(q.qid), 16)
    pool = list(q.meta["evidence_ids"]) + [item_ids[(h // 7 + 13 * i) % len(item_ids)] for i in range(10)]
    r = h % len(pool)
    pool = pool[r:] + pool[:r]
    results = []
    for i, item in enumerate(pool):
        kind = (h // (i + 1)) % 5
        if kind == 0:
            results.append({"metadata": {"itemId": item}})
        elif kind == 1:
            results.append({"metadata": {}, "included": {"document": {"metadata": {"itemId": item}}}})
        elif kind == 2:
            results += [{"metadata": {"itemId": item}}, {"metadata": {"itemId": item}}]
        elif kind == 3:
            results.append({"metadata": None})
    return {"request": {"limit": 30}, "response": {"results": results}}


def sample_answer(name: str, q) -> str:
    if name == "atm_bench":
        return f"Let me think about this.\nAnswer: {atm_sample(q)}"
    gold = q.gold
    if name == "beam" and q.qtype == "event_ordering":
        rubric = list(gold["rubric"])
        return "\n".join(rubric[::-1] + ["An item that is not in the rubric"])
    if isinstance(gold, dict):
        gold = gold.get("answer", gold.get("reference_answer", gold.get("correct", "")))
    text = gold if isinstance(gold, str) else canonical(gold)
    return f"Let me think about this.\nAnswer: {text}"


def run_case(name: str, settings: dict, dump: Path | None) -> dict:
    bench = registry.get(name)(dict(settings), ROOT / "data" / "protocol")
    units, questions = bench.load()
    out = {
        "settings": settings,
        "provenance": port_wording.in_provenance(norm(bench.provenance())),
        "deviations": bench.deviations(),
        "context_options": norm(bench.context_options()) if hasattr(bench, "context_options") else None,
        "units": [{"key": u.key, "n_docs": len(u.docs), "docs": digest([vars(d) for d in u.docs]),
                   "supporting_context": digest(u.supporting_context), "meta": norm(u.meta)} for u in units],
        "questions": {},
    }
    rows, records = [], []
    for q in questions:
        calls: list = []
        answer_text = sample_answer(name, q)
        hyp = bench.hypothesis(q, answer_text)
        try:
            outcome = bench.judge(q, hyp, fake_chat(name, calls))
            judged = {"score": outcome.score, "label": outcome.label, "detail": outcome.detail,
                      "calls": [vars(c) for c in outcome.calls]}
            row = {"qid": q.qid, "unit": q.unit, "qtype": q.qtype, "score": outcome.score, "label": outcome.label,
                   "detail": outcome.detail, "meta": q.meta, "status": "ok", "restarts": 0}
            if hasattr(bench, "row_extras"):
                trace = {"qid": q.qid, "qtype": q.qtype, "meta": q.meta, "gold": q.gold, "judge": judged, "hypothesis": hyp}
                if name == "atm_bench":
                    trace["search"] = fake_search(q, [d.metadata["itemId"] for d in units[0].docs])
                row.update(bench.row_extras(trace))
            rows.append(row)
        except Exception as exc:  # noqa: BLE001 - recorded and compared, like any other outcome
            judged = {"error": f"{type(exc).__name__}: {exc}", "requests": [c.request for c in calls]}
        record = {
            "question": {"qid": q.qid, "unit": q.unit, "text": q.text, "gold": q.gold, "qtype": q.qtype,
                         "question_date": q.question_date, "meta": q.meta},
            "search_query": bench.search_query(q),
            "reference_date": bench.reference_date(q) if hasattr(bench, "reference_date") else None,
            "answer": [bench.answer_request(q, CONTEXT, None), bench.answer_request(q, CONTEXT, PROFILE)],
            "hypothesis": hyp,
            "judge": judged,
        }
        out["questions"][q.qid] = digest(record)
        records.append(record)
    out["aggregate"] = norm(bench.aggregate(rows))
    if dump:
        dump.mkdir(parents=True, exist_ok=True)
        tag = hashlib.sha256(canonical(settings).encode()).hexdigest()[:8]
        (dump / f"{name}-{tag}.json").write_text(json.dumps(norm(records), ensure_ascii=False, indent=1))
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", action="append")
    ap.add_argument("--dump", type=Path)
    args = ap.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    for name, cases in CASES.items():
        if args.only and name not in args.only:
            continue
        result = {"benchmark": name, "context": CONTEXT, "profile": PROFILE, "replies": REPLIES,
                  "cases": [run_case(name, s, args.dump) for s in cases]}
        (OUT / f"{name}.json").write_text(json.dumps(result, ensure_ascii=False, indent=1) + "\n")
        print(name, [len(c["questions"]) for c in result["cases"]])


if __name__ == "__main__":
    main()
