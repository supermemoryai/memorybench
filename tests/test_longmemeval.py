"""LongMemEval-S adapter: data handling, official judge parity, official aggregation parity.

Needs the pinned files (`protocol fetch`); skipped if they are absent. No network or paid calls.
"""

from __future__ import annotations

import json
import random
import re
import subprocess
import sys

import httpx
import pytest

from protocol import official
from protocol.fakes import FAKE_ENV, FakeLLM, FakeSupermemory, fake_config, fake_http
from protocol.pipeline import Run
from protocol.verify import verify_run

try:
    official.ensure("longmemeval_data", "longmemeval_s_cleaned.json", download=False)
    official.ensure("longmemeval_code", "src/evaluation/evaluate_qa.py", download=False)
    official.ensure("longmemeval_code", "src/evaluation/print_qa_metrics.py", download=False)
except official.PinError:
    pytest.skip("pinned LongMemEval files not fetched", allow_module_level=True)

from benchmarks.longmemeval.adapter import JUDGE_PARAMS, LongMemEvalS


@pytest.fixture(scope="module")
def bench():
    return LongMemEvalS({}, None)


@pytest.fixture(scope="module")
def loaded(bench):
    return bench.load()


@pytest.fixture(scope="module")
def raw():
    return json.loads(official.local_path("longmemeval_data", "longmemeval_s_cleaned.json").read_text())


def test_all_500_questions_are_loaded(loaded):
    units, questions = loaded
    assert len(units) == len(questions) == 500
    assert sum("_abs" in q.qid for q in questions) == 30
    counts = {}
    for q in questions:
        counts[q.qtype] = counts.get(q.qtype, 0) + 1
    assert counts == {"temporal-reasoning": 133, "multi-session": 133, "knowledge-update": 78,
                      "single-session-user": 70, "single-session-assistant": 56, "single-session-preference": 30}


def test_every_session_is_ingested_once_oldest_first(loaded, raw):
    units, _ = loaded
    by_key = {u.key: u for u in units}
    for entry in raw:
        unit = by_key[entry["question_id"]]
        assert len(unit.docs) == len(entry["haystack_sessions"])
        assert len({d.id for d in unit.docs}) == len(unit.docs)
        dates = [d.date for d in unit.docs]
        assert dates == sorted(dates)
        assert all(re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", d) for d in dates)


def test_gold_labels_never_reach_the_memory_system(loaded, raw):
    """Dataset session ids (some start with 'answer_') and `has_answer` flags are gold labels."""
    units, _ = loaded
    session_ids = {sid for e in raw for sid in e["haystack_session_ids"]} | {sid for e in raw for sid in e["answer_session_ids"]}
    for unit in units[:60]:
        assert unit.supporting_context and len(unit.supporting_context) <= 1500
        for doc in unit.docs:
            assert not doc.id.startswith("answer") and doc.id not in session_ids
            assert not (set(map(str, doc.metadata.values())) & session_ids)
            assert set(doc.metadata) == {"sessionDate", "sessionDateISO", "sessionNumber"}
    # Document text is exactly: date header + role-prefixed turns. Nothing else is added.
    entry = raw[0]
    unit = units[0]
    first = min(range(len(entry["haystack_dates"])), key=lambda i: (entry["haystack_dates"][i], i))
    expected = "Session date: " + entry["haystack_dates"][first] + "\n\n" + "\n".join(
        f"{t['role']}: {t['content']}" for t in entry["haystack_sessions"][first])
    assert unit.docs[0].content == expected


def test_supporting_context_is_identical_for_every_question(loaded):
    units, _ = loaded
    assert len({u.supporting_context for u in units}) == 1


def test_judge_uses_the_official_prompt_model_and_parameters(bench, loaded):
    _, questions = loaded
    syms = official.load_symbols("longmemeval_code", "src/evaluation/evaluate_qa.py", ["get_anscheck_prompt"])
    calls = []

    class Res:
        text, served_model, usage, seq, request = " Yes.", "gpt-4o-2024-08-06", None, 1, {}

    def chat(*, model, messages, params=None, tags=None):
        calls.append((model, messages, params))
        return Res()

    seen_types = set()
    for q in questions:
        kind = (q.qtype, "_abs" in q.qid)
        if kind in seen_types:
            continue
        seen_types.add(kind)
        outcome = bench.judge(q, "some model response", chat)
        model, messages, params = calls[-1]
        assert model == "gpt-4o-2024-08-06"
        assert params == {"n": 1, "temperature": 0, "max_tokens": 10} == JUDGE_PARAMS
        assert messages == [{"role": "user", "content": syms["get_anscheck_prompt"](
            q.qtype, q.text, q.gold, "some model response", abstention="_abs" in q.qid)}]
        assert outcome.score == 1.0 and outcome.label is True
    assert len(seen_types) == 10  # six types, four of which also have abstention questions
    abstention_prompts = [m[0]["content"] for _, m, _ in calls if "unanswerable question" in m[0]["content"]]
    assert len(abstention_prompts) == 4


def test_label_rule_matches_official_script(bench, loaded):
    _, questions = loaded

    def chat_returning(text):
        class Res:
            served_model, usage, seq, request = "gpt-4o-2024-08-06", None, 1, {}
        Res.text = text
        return lambda **kw: Res()

    for text, expected in [("yes", True), ("Yes.", True), ("no", False), ("No.", False), ("", False)]:
        assert bench.judge(questions[0], "x", chat_returning(text)).label is expected


def test_aggregation_matches_the_authors_print_qa_metrics(bench, loaded, tmp_path):
    """Score 500 synthetic verdicts both ways: this adapter, and the authors' unmodified script."""
    _, questions = loaded
    rng = random.Random(7)
    rows, traces = [], []
    for q in questions:
        label = rng.random() < 0.8
        rows.append({"qid": q.qid, "qtype": q.qtype, "unit": q.unit, "score": 1.0 if label else 0.0, "label": label})
        traces.append({"qid": q.qid, "hypothesis": "h", "judge": {"label": label, "calls": [{"served_model": "gpt-4o-2024-08-06"}]}})
    mine = bench.aggregate(rows)
    export = bench.export_official(tmp_path, traces)
    script = official.local_path("longmemeval_code", "src/evaluation/print_qa_metrics.py")
    data = official.local_path("longmemeval_data", "longmemeval_s_cleaned.json")
    out = subprocess.run([sys.executable, "-I", str(script), str(tmp_path / export["files"][1]), str(data)],
                         capture_output=True, text=True, check=True).stdout
    assert float(re.search(r"Task-averaged Accuracy: ([\d.]+)", out).group(1)) == round(mine["task_averaged_accuracy"], 4)
    assert float(re.search(r"Overall Accuracy: ([\d.]+)", out).group(1)) == round(mine["overall_accuracy"], 4)
    m = re.search(r"Abstention Accuracy: ([\d.]+) \((\d+)\)", out)
    assert float(m.group(1)) == round(mine["abstention_accuracy"], 4) and int(m.group(2)) == mine["n_abstention"] == 30
    for qtype, acc, n in re.findall(r"\t([\w-]+): ([\d.]+) \((\d+)\)", out):
        assert float(acc) == round(mine["by_question_type"][qtype]["accuracy"], 4)
        assert int(n) == mine["by_question_type"][qtype]["n"]


def test_export_retains_only_the_profile_sections_in_the_reader_context(tmp_path):
    from protocol.cli import main

    class ProfileTarget(FakeSupermemory):
        def handle(self, request):
            if request.url.path.endswith("/profile"):
                return httpx.Response(200, json={"profile": {
                    "static": [{"memory": "Retained profile fact"}],
                    "dynamic": [{"memory": "Withheld profile fact"}],
                }})
            return super().handle(request)

    cfg = fake_config("longmemeval_s", "profile-run", subset={"limit": 1})
    cfg.update(recall={"profile": True}, context={"profile_sections": ["static"]})
    run = Run(tmp_path / "profile-run", cfg, LongMemEvalS, http_client=fake_http(ProfileTarget(), FakeLLM(lambda _: "yes")),
              env=FAKE_ENV, sleep=lambda s: None, log=lambda m: None)
    try:
        run.run()
    finally:
        run.close()
    assert main(["export-envelope", str(run.dir)]) == 0
    row = json.loads(next((run.dir / "envelope/cases").glob("*.json")).read_text())
    evidence = row["evidence"]
    prompt = evidence["agent_trace"]["messages"][-1]["content"]
    assert "Retained profile fact" in prompt and "Withheld profile fact" not in prompt
    assert "Retained profile fact" in evidence["retrieved_context"]
    assert "Withheld profile fact" not in evidence["retrieved_context"]
    assert evidence["retrieved_context"] in prompt
    assert evidence["profile"]["response"]["profile"]["dynamic"][0]["memory"] == "Withheld profile fact"


def test_end_to_end_offline_on_three_real_questions(tmp_path):
    def responder(body):
        prompt = body["messages"][-1]["content"]
        if "Answer yes or no only" in prompt:
            return "yes" if "REPLY-A" in prompt else "no"
        return "REPLY-A" if len(prompt) % 2 == 0 else "REPLY-B"

    cfg = fake_config("longmemeval_s", "lme-offline", subset={"max_units": 3})
    sm, llm = FakeSupermemory(), FakeLLM(responder)
    run = Run(tmp_path / "lme-offline", cfg, LongMemEvalS, http_client=fake_http(sm, llm), env=FAKE_ENV,
              sleep=lambda s: None, log=lambda m: None)
    try:
        run.run()
    finally:
        run.close()
    plan = json.loads((run.dir / "plan.json").read_text())
    assert plan["n_questions"] == 3 and sum(len(u["docs"]) for u in plan["units"]) == sum(len(v) for v in sm.namespaces.values())
    report = verify_run(run.dir, LongMemEvalS({}, None).aggregate)
    assert report["ok"], [c for c in report["checks"] if not c["ok"]]
    trace = json.loads(next((run.dir / "questions").glob("*.json")).read_text())
    assert trace["answer"]["request"]["messages"][1]["content"].count("Current date: " + trace["question_date"]) == 1
    judge_bodies = [b for b in llm.requests if "Answer yes or no only" in b["messages"][-1]["content"]]
    assert all(b["model"] == "gpt-4o-2024-08-06" and b["max_tokens"] == 10 and b["temperature"] == 0 for b in judge_bodies)

    from protocol.cli import main

    assert main(["export-envelope", str(run.dir)]) == 0
    output = run.dir / "envelope"
    exported = json.loads((output / "run.json").read_text())
    from protocol.envelope import resolved_bricks

    manifest = json.loads((run.dir / "manifest.json").read_text())
    assert exported["bricks"] == resolved_bricks(manifest["config"], manifest["provenance"])
    assert exported["origin"] == "modded"  # The test double replaced the reader.
    assert "agent_harness" in exported["bricks_diff"]
    assert exported["verification"]["partial"] is True
    assert exported["scoreboard"]["primary_metric"] == "overall_accuracy"
    assert exported["scoreboard"]["total"] == 3
    assert exported["scoreboard"]["score"] == json.loads((run.dir / "scores.json").read_text())["results"]["overall_accuracy"]
    case = json.loads((output / "cases" / f"{trace['qid']}.json").read_text())
    assert case["reference"] == trace["gold"]
    assert case["attempt"]["answer"] == trace["answer"]["response_text"]
    assert case["evidence"]["retrieved_context"] == trace["context"]
    assert case["verdict"]["score"] == trace["judge"]["score"]
    assert "diagnosis" not in case
    regrade = fake_config("longmemeval_s", "regrade", answers_from="lme-offline", subset={"max_units": 3})
    del regrade["reader"]
    rerun = Run(tmp_path / "regrade", regrade, LongMemEvalS, http_client=fake_http(sm, llm), env=FAKE_ENV,
                sleep=lambda s: None, log=lambda m: None)
    try:
        rerun.run()
    finally:
        rerun.close()
    assert main(["export-envelope", str(rerun.dir)]) == 0
    result = json.loads((rerun.dir / "envelope/run.json").read_text())
    assert result["stage_refs"] == {"source_attempts_run_id": "lme-offline"}
    assert result["verification"]["ingest_from"] == "lme-offline"
    assert result["bricks_diff"]["verification"]["to"] == "saved-attempts"
    # Cloud reports roll up the official score sheet and wrap the original traces.
    (run.dir / "report.json").write_text(json.dumps({"official": json.loads((run.dir / "scores.json").read_text())}))
    (run.dir / "scores.json").unlink()
    (run.dir / "verification.json").write_text('{"verifyOk": true, "auditOk": true}')
    (run.dir / "results").mkdir()
    for path in (run.dir / "questions").glob("*.json"):
        (run.dir / "results" / path.name).write_text(json.dumps({"trace": json.loads(path.read_text())}))
        path.unlink()
    assert main(["export-envelope", str(run.dir), "--output", str(tmp_path / "cloud")]) == 0
    assert json.loads((tmp_path / "cloud/run.json").read_text()) == exported
    (run.dir / "ledger.jsonl").write_text("")
    assert main(["export-envelope", str(run.dir), "--output", str(tmp_path / "corrupt")]) == 1
    assert not (tmp_path / "corrupt" / "run.json").exists()
