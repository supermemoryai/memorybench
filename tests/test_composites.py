"""The upstream drivers keep their own data and scoring formats."""

import hashlib
import json
from types import SimpleNamespace

import pytest

from protocol.cli import main
from protocol.pipeline import write_json


def test_v2_uses_saved_upstream_scores_and_checks_ledger(tmp_path):
    from protocol.composite_ledger import V2_CODE, V2_DATA, seal

    q = [{"id": "web", "answer": "A", "question_type": "qa", "eval_function": "choice"}]
    stacks = {"web": ["stream-1"]}
    inputs = hashlib.sha256(json.dumps([q, stacks], sort_keys=True).encode()).hexdigest()
    write_json(tmp_path / "runtime_inputs/questions.json", q)
    write_json(tmp_path / "runtime_inputs/haystack.json", stacks)
    write_json(tmp_path / "scope.json", {
        "reader": "gpt-4.1", "judge": "gpt-5.2", "data_revision": V2_DATA, "inputs_sha256": inputs,
        "questions": 1, "domain": "web", "tier": "small", "question_limit": 1, "memory_params": {"search_limit": 10},
    })
    row = {"question_id": "web", "question_type": "qa", "eval_function": "choice", "answer_gold": "A",
           "haystack_ids": stacks["web"], "question_text": "Question", "response_raw": "A", "score_bool": True, "score": 1,
           "category": "web", "prompt_messages": [{"role": "user", "content": "Question"}],
           "memory_context": "context", "memory_post_query_metadata": {"documents_ready": 1}}
    (tmp_path / "per_question.jsonl").write_text(json.dumps(row) + "\n")
    write_json(tmp_path / "run_args.json", {"started_at_utc": "2026-11-12T00:00:00Z"})
    metrics = {"overall": {"overall_full_set": 1.0, "count_all_questions": 1}, "completed_at_utc": "2026-11-12T00:00:10Z"}
    write_json(tmp_path / "aggregated_metrics.json", metrics)
    write_json(tmp_path / "scores.json", {"results": metrics})
    assert main(["export-envelope", str(tmp_path)]) == 1  # missing completion evidence
    seal(tmp_path, "longmemeval-v2", V2_CODE)
    assert main(["verify", str(tmp_path)]) == 0
    assert main(["audit", str(tmp_path)]) == 0
    assert main(["export-envelope", str(tmp_path)]) == 0
    run = json.loads((tmp_path / "envelope/run.json").read_text())
    assert run["origin"] == "modded" and run["verification"]["partial"]
    assert run["verification"]["scope"] == "upstream_artifacts"
    assert run["verification"]["audit_ok"] is False and "ledger" not in run["verification"]
    assert run["bricks_diff"]["verification"]["to"] == "upstream_artifacts"
    assert run["scoreboard"]["duration_s"] == 10
    assert run["bricks"]["grader"]["version"] == V2_CODE
    assert json.loads((tmp_path / "envelope/cases/web.json").read_text())["evidence"]["retrieved_context"] == "context"
    (tmp_path / "per_question.jsonl").write_text(json.dumps({**row, "response_raw": "B"}) + "\n")
    assert main(["export-envelope", str(tmp_path)]) == 1


def test_dolphin_uses_all_checks_and_preserves_tools(tmp_path):
    from protocol.composite_ledger import DOLPHIN_CODE, seal

    out = tmp_path / "output"
    write_json(tmp_path / "provenance.json", {"created": "2026-11-11T00:00:00Z", "dolphinbench_commit": DOLPHIN_CODE})
    write_json(tmp_path / "pilot.json", {"personas": ["alex"], "tests": 1, "sessions": 1, "window": None})
    write_json(out / "run.json", {"release": "a"*64, "configuration": {
        "adapter": {"agent": {"model": "custom-model"}, "memory": {"provider": "none"}},
        "config": {"adapter": "mb_harness:MemorybenchHarness"}, "code": {"runner.py": "b"*64}}})
    write_json(out / "checkpoints/alex.json", {"persona": "alex", "memories": 1, "documents": 1})
    write_json(out / "eval_cases.json", {"alex": {"001": {"task": "Find the event", "reference": {"checks": ["a", "b"]}}}})
    write_json(out / "tests/alex/001.json", {"row": {"persona": "alex", "test_id": "001", "app_calls": [{"tool": "calendar"}],
               "messages": [{"role": "user", "content": "Find the event"}, {"role": "assistant", "content": "Found"}]}})
    write_json(out / "grades/alex/001.json", {"checks": [{"passed": False}, {"passed": True}]})
    write_json(out / "costs/ingestion.json", {"total_cost_usd": 0.11})
    write_json(out / "costs/tests.json", {"total_cost_usd": 0.05})
    seal(tmp_path, "dolphinbench", DOLPHIN_CODE)
    assert main(["export-envelope", str(tmp_path)]) == 0
    run = json.loads((tmp_path / "envelope/run.json").read_text())
    assert run["bricks_diff"]["agent_harness"]["model"] == {"from": "gpt-5.6-luna", "to": "custom-model"}
    assert run["scoreboard"]["passed"] == 0 and run["scoreboard"]["total"] == 1
    case = json.loads((tmp_path / "envelope/cases/alex-001.json").read_text())
    assert case["evidence"]["tool_results"][0]["tool"] == "calendar"
    assert case["reference"]["checks"] == ["a", "b"]
    (out / "grades/alex/001.json").unlink()
    assert main(["export-envelope", str(tmp_path)]) == 1


@pytest.mark.parametrize(("budget", "counts"), [(1, [1, 0, 0]), (5, [2, 2, 1]), (22, [6, 8, 8]), (600, [6, 20, 20])])
def test_pilot_and_retest_bound_is_global_and_stable(budget, counts):
    from benchmarks.dolphinbench import mb_run

    records = {p: {"sessions": [1, 2], "tests": list(range(n))}
               for p, n in zip(mb_run.PERSONAS, (6, 20, 20), strict=True)}
    plan = mb_run.retest_plan(None, budget)
    if budget == 600:
        assert plan is None
    else:
        assert plan is not None
    runner = SimpleNamespace(read_release=lambda _: records)
    if plan:
        mb_run.slice_release(runner, plan)
    for _ in range(2):
        scoped = runner.read_release(None)
        assert [v["tests"] for v in scoped.values()] == [list(range(n)) for n in counts]
        assert all(v["sessions"] == [1, 2] for v in scoped.values())


def test_retest_never_expands_prior_pilot_or_its_session_window():
    from benchmarks.dolphinbench import mb_run

    plan = {"personas": list(mb_run.PERSONAS), "window": None,
            "sessions": 1, "tests": 2, "total_tests": 4}
    assert mb_run.retest_plan(plan, None) == plan
    assert mb_run.retest_plan(plan, 300) == plan
    assert mb_run.retest_plan(plan, 2) == {**plan, "total_tests": 2}
    with pytest.raises(SystemExit):
        mb_run.main(["retest", "prior", "settings.json", "--name", "smoke", "--total-tests", "0"])


def test_driver_records_and_checks_actual_interactions_across_invocations(tmp_path):
    import httpx

    from protocol.interactions import action, audit, recording
    from protocol.ledger import read_ledger

    path = tmp_path / "interactions.jsonl"
    api = "https://example.invalid/v1/read?key=secret-token"
    transport = httpx.MockTransport(lambda _: httpx.Response(200, json={"answer": "yes"}))
    send = httpx.Client.send
    with recording(tmp_path, "longmemeval-v2"), httpx.Client(transport=transport) as client:
        with action("ingest", "doc1", {"token": "secret-token"}) as done:
            done(1)
        with action("retrieve", "q", {}) as done:
            done(["prompt"])
        with action("reader", "q", ["prompt"]) as done:
            done(client.post(api, headers={"Authorization": "Bearer secret-token"}).json()["answer"])
        with pytest.raises(ValueError, match="test-error"), action("grade", "q", {}):
            raise ValueError("test-error secret-token")
    assert httpx.Client.send == send
    original = path.read_bytes()
    case = {"case_id": "q", "attempt": {"answer": "yes"}, "verdict": {"passed": True},
            "evidence": {"agent_trace": ["prompt"]}}
    write_json(tmp_path / "runtime_inputs/haystack.json", {"q": ["doc1"]})
    assert audit(tmp_path, "longmemeval-v2", [case]) is None
    with recording(tmp_path, "longmemeval-v2"), action("grade", "q", {}) as done:
        done(["yes", True])
    assert path.read_bytes().startswith(original)
    assert b"secret-token" not in path.read_bytes()
    assert any(r.get("step") == "http" for r in read_ledger(path))
    assert audit(tmp_path, "longmemeval-v2", [case])["ok"]
    case["attempt"]["answer"] = "changed"
    with pytest.raises(ValueError, match="differs"):
        audit(tmp_path, "longmemeval-v2", [case])
    path.write_bytes(path.read_bytes().replace(b'"reader"', b'"tampered"', 1))
    with pytest.raises(ValueError, match="interaction"), recording(tmp_path, "longmemeval-v2"):
        pytest.fail("must reject damaged history before loading the driver")


@pytest.mark.parametrize("phase", ["ingest", "http"])
def test_cold_restart_requires_the_interrupted_input_and_keeps_original_evidence(tmp_path, phase):
    import httpx

    from protocol.interactions import action, audit, recording
    from protocol.ledger import read_ledger

    kind = "longmemeval-v2"
    live = tmp_path / "live"
    restored = tmp_path / "restored"
    restored.mkdir()
    path = restored / "interactions.jsonl"
    write_json(restored / "runtime_inputs/haystack.json", {"q": ["doc"]})
    case = {"case_id": "q", "attempt": {"answer": "A"}, "verdict": {"passed": True},
            "evidence": {"agent_trace": ["prompt"]}}

    def snapshot():
        path.write_bytes((live / path.name).read_bytes())

    def send(_):
        if phase == "http":
            snapshot()
        return httpx.Response(200, json={})

    with recording(live, kind), action("ingest", "doc", ["original"]) as done:
        if phase == "ingest":
            snapshot()
        with httpx.Client(transport=httpx.MockTransport(send)) as client:
            client.post("https://example.invalid/document")
        done(1)

    prior = path.read_bytes()
    with recording(restored, kind):
        with action("ingest", "doc", ["different"]) as done:
            with httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(200))) as client:
                client.post("https://example.invalid/document")
            done(1)
        for step, output in [("retrieve", ["prompt"]), ("reader", "A"), ("grade", ["A", True])]:
            with action(step, "q", {}) as done:
                done(output)
    assert audit(restored, kind, [case]) is None
    with recording(restored, kind), action("ingest", "doc", ["original"]) as done:
        done(1)
    assert audit(restored, kind, [case])["ok"]
    assert path.read_bytes().startswith(prior)
    assert sum(r.get("error") == "Interrupted" for r in read_ledger(path)) == (2 if phase == "http" else 1)


def test_unrelated_or_nested_http_success_cannot_close_a_standalone_write(tmp_path):
    import httpx

    from protocol.interactions import action, audit, recording

    live, restored = tmp_path / "live", tmp_path / "restored"
    restored.mkdir()
    url = "https://fixture.invalid/store"
    kind = "dolphinbench"

    def snapshot(_):
        (restored / "interactions.jsonl").write_bytes((live / "interactions.jsonl").read_bytes())
        return httpx.Response(200)

    with recording(live, kind), httpx.Client(transport=httpx.MockTransport(snapshot)) as client:
        client.post(url, json={"id": "original"})
    with recording(restored, kind), httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(200))) as client:
        client.post(url, json={"id": "another"})
        with action("tests", "case", {}) as done:
            client.post(url, json={"id": "original"})
            done("ok")
        assert audit(restored, kind, []) is None
        with httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(503))) as failed:
            failed.post(url, json={"id": "original"})
        assert audit(restored, kind, []) is None
        client.post(url, json={"id": "original"})
    assert audit(restored, kind, [])["ok"]


def test_recording_does_not_take_over_an_active_writer(tmp_path):
    import fcntl

    from protocol.interactions import recording

    with (tmp_path / "interactions.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with pytest.raises(BlockingIOError), recording(tmp_path, "dolphinbench"):
            pytest.fail("a second recorder must not run")
    assert not (tmp_path / "interactions.jsonl").exists()
