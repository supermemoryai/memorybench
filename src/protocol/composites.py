"""Project complete upstream executions onto the common envelope without re-running an agent or judge."""

from __future__ import annotations

import hashlib
import json
from collections import defaultdict
from datetime import datetime
from pathlib import Path

from . import composite_ledger as ledger
from .envelope import brick
from .interactions import audit
from .pipeline import read_json, safe_name, write_json


def is_composite(root: Path) -> bool:
    return any((root / name).exists() for name in ("artifacts.jsonl", "scope.json", "output/run.json"))


def _v2(root):
    scope = read_json(root / "scope.json")
    args = read_json(root / "run_args.json")
    qs = read_json(root / "runtime_inputs/questions.json")
    histories = read_json(root / "runtime_inputs/haystack.json")
    inputs = hashlib.sha256(json.dumps([qs, histories], sort_keys=True).encode()).hexdigest()
    if inputs != scope["inputs_sha256"] or scope["data_revision"] != ledger.V2_DATA:
        raise ValueError("V2 input revision or contents changed")
    metrics = read_json(root / "aggregated_metrics.json")
    if read_json(root / "scores.json")["results"] != metrics:
        raise ValueError("V2 scores disagree with the upstream aggregate")
    cases = []
    with (root / "per_question.jsonl").open() as results:
        for q, line in zip(qs, results, strict=True):
            row = json.loads(line)
            passed = row["score_bool"]
            if (q["id"] != row["question_id"] or row["haystack_ids"] != histories[q["id"]]
                    or row["answer_gold"] != q["answer"] or row["eval_function"] != q["eval_function"]
                    or row["question_type"] != q["question_type"] or not row["response_raw"].strip()
                    or type(passed) is not bool or row["score"] != float(passed)):
                raise ValueError("V2 input, response or verdict mismatch")
            cases.append({
                "case_id": row["question_id"], "category": row["category"], "task": row["question_text"],
                "reference": row["answer_gold"], "metadata": {"question_type": row["question_type"],
                    "eval_function": row["eval_function"], "question_image": row.get("question_image")},
                "attempt": {"answer": row["response_raw"], "hypothesis": row.get("response_parsed_boxed"), "usage": row.get("usage")},
                "verdict": {"passed": passed, "score": row["score"]},
                "evidence": {"stored_memories": row["memory_post_query_metadata"], "retrieved_context": row["memory_context"],
                             "agent_trace": row["prompt_messages"], "tool_results": [], "final_output": row["response_raw"]},
            })
    overall = metrics["overall"]
    if len(cases) != scope["questions"] or overall["count_all_questions"] != len(cases):
        raise ValueError("V2 result coverage differs from requested scope")
    changes = {}
    for part, key, expected in (("agent_harness", "reader", "gpt-4.1"), ("grader", "judge", "gpt-5.2")):
        if scope[key] != expected:
            changes[part] = {"model": {"from": expected, "to": scope[key]}}
    duration = datetime.fromisoformat(metrics["completed_at_utc"]) - datetime.fromisoformat(args["started_at_utc"])
    return {
        "bricks": {
            "task_set": brick("longmemeval-v2", ledger.V2_DATA, {k: scope.get(k) for k in ("domain", "tier", "question_types")}),
            "memory_target": brick("supermemory", "v5", scope["memory_params"]),
            "agent_harness": brick("longmemeval-v2", ledger.V2_CODE, {"model": scope["reader"]}),
            "grader": brick("longmemeval-v2", ledger.V2_CODE, {"model": scope["judge"]}),
        },
        "created_at": args["started_at_utc"], "bricks_diff": changes, "stage_refs": {},
        "partial": any(scope.get(k) for k in ("smoke", "question_limit", "question_types")),
        "scoreboard": {"primary_metric": "overall_full_set", "score": overall["overall_full_set"],
                       "duration_s": duration.total_seconds(), "cost_usd": None},
    }, cases


def _dolphin(root):
    provenance = read_json(root / "provenance.json")
    output = root / "output"
    identity = read_json(output / "run.json")
    if provenance["dolphinbench_commit"] != ledger.DOLPHIN_CODE or not identity["release"]:
        raise ValueError("unexpected DolphinBench release")
    cfg = identity["configuration"]
    adapter = cfg["adapter"]
    name = cfg["config"]["adapter"]
    memory = adapter.get("memory", {})
    agent = adapter.get("agent", {})
    tasks = read_json(output / "eval_cases.json")
    partial = (root / "pilot.json").exists()
    cases = []
    for path in sorted((output / "tests").glob("*/*.json")):
        persona, item = path.parent.name, path.stem
        row = read_json(path)["row"]
        spec = tasks[persona][item]
        grade = read_json(output / "grades" / persona / path.name)
        if (row["persona"] != persona or row["test_id"] != item or not grade["checks"]
                or not all(type(c["passed"]) is bool for c in grade["checks"])):
            raise ValueError("invalid DolphinBench verdict or identity")
        passed = all(c["passed"] for c in grade["checks"])
        messages = row["messages"]
        answer = next((m.get("content") for m in reversed(messages) if m["role"] == "assistant"), None)
        checkpoint = read_json(output / "checkpoints" / f"{persona}.json")
        cases.append({
            "case_id": f"{persona}-{item}", "category": persona, "task": spec["task"], "reference": spec["reference"],
            "attempt": {"answer": answer, "tool_calls": row.get("app_calls", []), "duration_ms": row.get("duration_ms")},
            "verdict": {"passed": passed, "score": int(passed), "detail": grade},
            "evidence": {"stored_memories": {k: checkpoint.get(k) for k in ("documents", "memories", "namespace")},
                         "retrieved_context": [m for m in messages if m["role"] in ("system", "tool")],
                         "agent_trace": messages, "tool_results": row.get("app_calls", []), "final_output": answer},
        })
    if len(cases) != sum(len(items) for items in tasks.values()) or (not partial and len(cases) != 600):
        raise ValueError("incomplete DolphinBench release or pilot")
    refs = {}
    if (root / "retest.json").exists():
        refs["frozen_namespace_id"] = read_json(root / "retest.json")["source"]
    cost = sum(read_json(output / f"costs/{phase}.json")["total_cost_usd"]
               for phase in (["tests"] if refs else ["ingestion", "tests"]))
    default = "mb_harness:MemorybenchHarness"
    diff = {} if name == default else {"agent_harness": {"id": {"from": default, "to": name}}}
    defaults = Path(__file__).resolve().parents[1] / "benchmarks" / "dolphinbench" / "configs" / "supermemory-instant.json"
    expected = read_json(defaults)["agent"]
    for key in (agent.keys() | expected.keys()) - {"api_key_env", "prices_per_1m"}:
        if agent.get(key) != expected.get(key):
            diff.setdefault("agent_harness", {})[key] = {"from": expected.get(key), "to": agent.get(key)}
    transport = adapter.get("judge_transport", provenance.get("judge_transport"))
    if transport and transport not in {"azure", "openai"}:
        diff["grader"] = {"transport": {"from": "azure", "to": transport}}
    if partial:
        diff["task_set"] = {"scope": {"from": "release", "to": read_json(root / "pilot.json")}}
    return {
        "bricks": {
            "task_set": brick("dolphinbench", ledger.DOLPHIN_CODE, {"release": identity["release"]}),
            "memory_target": brick(memory.get("provider", "none"), "1", memory),
            "agent_harness": brick(name, ledger.DOLPHIN_CODE, agent),
            "grader": brick("tool_trace", ledger.DOLPHIN_CODE, {"transport": transport}),
        },
        "created_at": provenance["created"], "git_sha": provenance.get("memorybench_git_sha"),
        "bricks_diff": diff, "stage_refs": refs, "partial": partial,
        "scoreboard": {"primary_metric": "pass_rate", "duration_s": None, "cost_usd": cost, "cost_scope": "agent_and_memory"},
    }, cases


def check(root: Path, out: Path | None = None) -> dict:
    kind, chain = ledger.verify(root)
    run, cases = (_v2 if kind == "longmemeval-v2" else _dolphin)(root)
    groups = defaultdict(list)
    names = set()
    for case in cases:
        key = safe_name(case["case_id"])
        if not key or key in names:
            raise ValueError("empty or duplicate case identifier")
        names.add(key)
        groups[case["category"]].append(case["verdict"]["score"])
    if not cases:
        raise ValueError("no completed cases")
    passed = sum(c["verdict"]["passed"] for c in cases)
    board = run["scoreboard"]
    if board.setdefault("score", passed / len(cases)) != passed / len(cases):
        raise ValueError("inconsistent aggregate")
    board.update(total=len(cases), passed=passed, categories=[
        {"category": k, "score": sum(vals) / len(vals), "total": len(vals), "passed": int(sum(vals))}
        for k, vals in sorted(groups.items())])
    interactions = audit(root, kind, cases)
    verification = {"ok": True, "audit_ok": interactions is not None, "artifact_manifest": chain,
                    "partial": run.pop("partial"), "upstream_commit": ledger.PINS[kind]}
    if interactions:
        verification.update(scope="upstream_interactions", ledger=interactions)
    else:
        verification["scope"] = "upstream_artifacts"
        run["bricks_diff"]["verification"] = {"from": "upstream_interactions", "to": "upstream_artifacts"}
    run.update(schema_version=2, id=root.resolve().name, slug=kind, origin="modded" if run["bricks_diff"] else "stock",
               verification=verification)
    if out is not None:
        for case in cases:
            write_json(out / "cases" / f"{safe_name(case['case_id'])}.json", case)
        write_json(out / "run.json", run)
    return run
