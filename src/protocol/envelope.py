"""Portable scored runs. Preserve official aggregates even when a metric is non-binary or macro-averaged."""

from __future__ import annotations

from collections import defaultdict
from copy import deepcopy
from datetime import datetime
from pathlib import Path
from statistics import fmean

from . import artifacts, audit
from .context import recorded_context
from .ledger import canonical, sha256_text
from .pipeline import StageError, judge_settings, read_json, safe_name, write_json
from .types import Benchmark
from .verify import verify_run


def brick(name: str, version: str, config: dict) -> dict:
    return {"id": name, "version": version, "config": config}


def resolved_bricks(cfg: dict, source: dict, *, judge: dict | None = None) -> dict:
    """Describe the pinned benchmark without running it or claiming verification.

    Call with the resolved run configuration and the loaded adapter's provenance.
    A caller replacing one stage can keep the other three identities intact.
    """
    name = cfg["run"]["benchmark"]
    params = cfg.get("benchmark", {})
    dataset = source["dataset"]
    target = cfg["run"].get("memory_provider", "supermemory")
    provider = {k: v for k, v in cfg.get(target, {}).items() if k not in {"api_key_env", "rpm", "reference_date_rationale"}}
    provider.update(search=cfg.get("search", {}), ingest=cfg.get("ingest", {}).get("body", {}))
    task = {k: params[k] for k in ("tier", "question_set", "max_items", "chat_variant", "max_doc_bytes") if k in params}
    if cfg["run"].get("subset"):
        task["subset"] = cfg["run"]["subset"]
    if cfg.get("ingest", {}).get("omit_supporting_context"):
        provider["omit_supporting_context"] = True
    reader = {k: v for k, v in cfg["reader"].items() if k != "rationale"}
    reader.update(prompt=source.get("free_choices", {}).get("reader_prompt_sha256"),
                  context=cfg.get("context", {}), recall=cfg.get("recall", {}))
    protocol = source.get("protocol", "official")
    if name == "locomo":
        # The protocol also determines the question set. Keep it when the grader is replaced.
        task["protocol"] = source["protocol"]
    grader = {"protocol": protocol, **(judge if judge is not None else judge_settings(cfg))}
    pinned = source["official_evaluation"]
    if isinstance(pinned, list):
        grader["sources"] = [item["commit"] for item in pinned]
        version = sha256_text(canonical(pinned))
    else:
        version = pinned["commit"]
    grader.update({k: v for k, v in params.items() if k.startswith("judge_")})
    grader["model"] = grader.get("model_override") or source.get("official_protocol", {}).get("judge_model")
    if protocol == "llm_judge_mem0":
        grader["model"] = grader.get("model_override") or source["community_protocol"]["judge_model"]
        grader["sources"] = [p["commit"] for p in source["community_protocol"]["sources"]]
        version = sha256_text(canonical(grader["sources"]))
    bricks = {
        "task_set": brick(name, dataset["commit"], task),
        "memory_target": brick(target, "v5" if target == "supermemory" else "1", provider),
        "agent_harness": brick("upstream-reader", "2", reader),
        "grader": brick("upstream", version, grader),
    }
    return deepcopy(bricks)


def _composition(manifest: dict) -> tuple[dict, dict]:
    from .cli import load_config, resolve_config_path

    cfg = manifest["config"]
    source = manifest["provenance"]
    name = manifest["benchmark"]
    params = cfg.get("benchmark", {})
    preset = "beam" + source["tier"].lower() if name == "beam" else None
    if name == "locomo" and source.get("protocol") == "official_f1":
        preset = "official-f1"
    defaults = load_config(resolve_config_path(None, name, preset), manifest["run_id"])
    bricks = resolved_bricks(cfg, source, judge=manifest["model_choices"]["judge"])
    grader = bricks["grader"]["config"]
    changes: dict[str, dict] = {}

    def compare(part, key, before, after):
        if before != after:
            changes.setdefault(part, {})[key] = {"from": before, "to": after}

    for key in ("model", "params", "provider", "drop_params"):
        compare("agent_harness", key, defaults["reader"].get(key), cfg["reader"].get(key))
    for key in ("context", "recall"):
        compare("agent_harness", key, defaults.get(key, {}), cfg.get(key, {}))
    for key in ("reader_prompt", "chat_variant", "max_items", "judge_model_override", "judge_params_override", "judge_runs"):
        part = "agent_harness" if key == "reader_prompt" else "grader" if key.startswith("judge") else "task_set"
        compare(part, key, defaults.get("benchmark", {}).get(key), params.get(key))
    if params.get("max_doc_bytes"):
        compare("task_set", "max_doc_bytes", defaults.get("benchmark", {}).get("max_doc_bytes"), params["max_doc_bytes"])
    if name == "locomo":
        compare("grader", "protocol", "official_f1", grader["protocol"])
        if grader["protocol"] != "official_f1":
            compare("agent_harness", "protocol", "official_f1", grader["protocol"])
            compare("task_set", "categories", [1, 2, 3, 4, 5], [1, 2, 3, 4])
            compare("grader", "judge_runs", None, grader.get("judge_runs", 1))
        else:
            changes.get("grader", {}).pop("judge_runs", None)
            if not changes.get("grader"):
                changes.pop("grader", None)
    subset = cfg["run"].get("subset", {})
    for key in ("max_docs_per_unit", "only_questions_with_evidence_in_kept_docs"):
        compare("task_set", key, None, subset.get(key))
    return bricks, changes


def _export_case(trace: dict, store: Path, binary: bool, manifest: dict) -> dict:
    unit = read_json(store / "ingest" / f"{safe_name(trace['unit'])}.json")
    states = unit["ready"]["docs"]
    counts = [s.get("memoryCount") for s in states.values()]
    judge = trace["judge"]
    answer = trace["answer"]
    return {
        "case_id": trace["qid"], "category": trace["qtype"], "task": trace["question"],
        "reference": trace["gold"], "metadata": {"unit": trace["unit"], "question_date": trace.get("question_date")},
        "attempt": {"answer": answer["response_text"], "hypothesis": trace["hypothesis"],
                    "usage": answer.get("usage"), "latency_ms": answer.get("latency_ms"), "tool_calls": []},
        "verdict": {"score": judge["score"], "passed": bool(judge["score"]) if binary else None,
                    "label": judge["label"], "detail": judge.get("detail"), "calls": judge.get("calls", [])},
        "evidence": {
            "stored_memories": {"documents": len(states), "namespace": trace["namespace"],
                                "count": sum(counts) if all(isinstance(v, int) for v in counts) else None},
            "retrieved_context": recorded_context(trace, manifest), "search": trace["search"], "profile": trace.get("profile"),
            "agent_trace": answer["request"], "tool_results": [], "final_output": answer["response_text"],
        },
    }


def export_run(directory: Path, bench: Benchmark, out: Path) -> Path:
    manifest = read_json(directory / "manifest.json")
    verified = verify_run(directory, bench.aggregate, getattr(bench, "row_extras", None))
    if not verified["ok"]:
        raise StageError("verification failed: " + ", ".join(c["check"] for c in verified["checks"] if not c["ok"]))
    failures = [title for title, ok, _ in audit.audit(directory) if not ok]
    if failures:
        raise StageError("audit failed: " + ", ".join(failures))
    if (directory / "verification.json").exists():
        record = read_json(directory / "verification.json")
        if any(record.get(k) is False for k in ("ok", "verifyOk", "auditOk")):
            raise StageError("the recorded verification or audit failed")
    scores = artifacts.scores(directory)
    if not scores or not scores["n_questions"]:
        raise StageError("no scored questions")
    bricks, diff = _composition(manifest)
    results = scores["results"]
    metric = results["headline"]
    binary = metric == "overall_accuracy"  # ATM-Bench QS includes fractional Jaccard scores.
    store = (manifest.get("store") or {}).get("ingest_from")
    answers = (manifest.get("answers") or {}).get("answers_from")
    if answers:
        diff["verification"] = {"from": "upstream-ledger", "to": "saved-attempts"}
    refs = {"source_attempts_run_id": answers} if answers else {"frozen_namespace_id": store}
    categories = defaultdict(list)
    files = set()
    if out.resolve() == directory.resolve():
        raise StageError("use a separate directory for the envelope")
    plan = read_json(directory / "plan.json")
    for question in plan["questions"]:
        qid = question["qid"]
        key = safe_name(qid)
        if key in files or not key:
            raise StageError("duplicate or empty case filename")
        files.add(key)
        case = _export_case(artifacts.trace(directory, qid), directory.parent / store if store else directory, binary, manifest)
        categories[case["category"]].append(case["verdict"]["score"])
        write_json(out / "cases" / f"{key}.json", case)
    by_category = []
    for category, values in sorted(categories.items()):
        score = results.get("by_ability", {}).get(category, {}).get("score", fmean(values))
        by_category.append({"category": category, "total": len(values), "score": score,
                            "passed": int(sum(values)) if binary else None})
    duration = datetime.fromisoformat(scores["scored_at"]) - datetime.fromisoformat(manifest["created_at"])
    envelope = {
        "schema_version": 2, "id": manifest["run_id"], "slug": manifest["benchmark"], "created_at": manifest["created_at"],
        "bricks": bricks, "origin": "modded" if diff else "stock", "bricks_diff": diff,
        "stage_refs": {k: v for k, v in refs.items() if v}, "git_sha": manifest["code"].get("commit"),
        "verification": {"ok": True, "audit_ok": True, "ledger": scores["ledger"], "partial": manifest["is_subset"],
                         **({"ingest_from": store} if answers and store else {}),
                         "plan_sha256": manifest["plan_sha256"], "config_sha256": manifest["config_sha256"],
                         "pins_sha256": sha256_text(canonical([manifest["provenance"][k] for k in ("dataset", "official_evaluation")])),
                         "source_sha256": manifest["code"]["source_sha256"],
                         "deviations": manifest["deviations_from_official_protocol"]},
        "scoreboard": {"primary_metric": metric, "score": results[metric], "total": scores["n_questions"],
                       "passed": sum(c["passed"] for c in by_category) if binary else None,
                       "categories": by_category, "duration_s": duration.total_seconds(), "cost_usd": scores.get("cost_usd")},
    }
    write_json(out / "run.json", envelope)
    return out / "run.json"
