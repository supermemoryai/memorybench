"""The upstream drivers keep their own data and scoring formats."""

import hashlib
import json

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
    assert run["origin"] == "stock" and run["verification"]["partial"]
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
        "adapter": {"agent": {"model": "gpt-5.6-luna"}, "memory": {"provider": "none"}},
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
    assert run["scoreboard"]["passed"] == 0 and run["scoreboard"]["total"] == 1
    case = json.loads((tmp_path / "envelope/cases/alex-001.json").read_text())
    assert case["evidence"]["tool_results"][0]["tool"] == "calendar"
    assert case["reference"]["checks"] == ["a", "b"]
    (out / "grades/alex/001.json").unlink()
    assert main(["export-envelope", str(tmp_path)]) == 1
