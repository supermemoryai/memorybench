# /// script
# requires-python = "==3.11.*"
# dependencies = [
#   "longmemeval-v2-artifact @ git+https://github.com/xiaowu0162/LongMemEval-V2@2cc8c540bdb87fe6761629b585e727e1c4704520",
#   "httpx", "torch==2.7.1", "torchvision==0.22.1", "transformers==5.3.0",
# ]
# [tool.uv.sources]
# torch = [{ index = "pytorch-cpu", marker = "sys_platform == 'linux'" }]
# torchvision = [{ index = "pytorch-cpu", marker = "sys_platform == 'linux'" }]
# [[tool.uv.index]]
# name = "pytorch-cpu"
# url = "https://download.pytorch.org/whl/cpu"
# explicit = true
# ///
"""Run the pinned official V2 harness with a Supermemory backend."""

import argparse
import json
import os
import sys
import tempfile
from pathlib import Path

DATA_REV = "f152293e235517d504809563c833d7190b8c713b"
SMOKE_IDS = ["00aa905a", "0574c69a"]  # multiple choice and a screenshot with an LLM grader


def reader_options(model, base_url):
    # Upstream switches to legacy max_tokens whenever --base-url is present.
    options = []
    if base_url and base_url.rstrip("/") != "https://api.openai.com/v1":
        options += ["--base-url", base_url]
    if not model.lower().startswith(("gpt-5", "o1", "o3", "o4")):
        options += ["--temperature", "0.6", "--top-p", "0.95"]
    if model.lower().endswith("qwen3.5-9b"):
        options += ["--top-k", "20"]
    return options


def check_answers(output, questions):
    rows = []
    with (output / "per_question.jsonl").open() as source:
        for line in source:
            row = json.loads(line)
            if not (row.get("response_raw") or "").strip():
                raise RuntimeError(f"Empty reader response for {row['question_id']}. Check model settings and provider errors.")
            rows.append(row["question_id"])
    if not rows or sorted(rows) != sorted(str(q["id"]) for q in questions):
        raise RuntimeError("Reader output does not cover the selected questions")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--domain", choices=["web", "enterprise"], default="web")
    p.add_argument("--tier", choices=["small", "medium"], default="small")
    p.add_argument("--output", type=Path, required=True, help="Directory for upstream run artifacts")
    p.add_argument("--allow-existing", action="store_true", help="Allow writing into an existing run directory (e.g. cloud runner)")
    p.add_argument("--answering-model", default=None, help="Override reader model (defaults to READER_MODEL or gpt-4.1)")
    p.add_argument("--judge", default=None, help="Override evaluator model (defaults to gpt-5.2)")
    p.add_argument("--reader-base-url", default=None, help="Override OpenAI-compatible reader base URL")
    p.add_argument("--reader-api-key-env", default=None, help="Env var name holding the reader API key")
    p.add_argument("--question-types", default=None, help="Comma-separated question_type filter (e.g. errors-gotchas,procedure)")
    p.add_argument("--search-limit", type=int, default=10, help="Results per Supermemory search (default: 10)")
    p.add_argument("--include-related", action="store_true", help="Include Supermemory related memories in search")
    p.add_argument("--poll-interval", type=float, default=5.0, help="Seconds between Supermemory status polls (default: 5.0)")
    size = p.add_mutually_exclusive_group(required=True)
    size.add_argument("--smoke", action="store_true", help="Two web questions on one trajectory")
    size.add_argument("--limit", type=int, help="First N questions with their complete histories")
    size.add_argument("--all", action="store_true", help="All questions in the selected domain and tier")
    args = p.parse_args()
    if args.limit is not None and args.limit <= 0:
        p.error("--limit must be positive")
    if args.smoke and (args.domain, args.tier) != ("web", "small"):
        p.error("--smoke uses the web small tier")
    if args.output.exists() and not args.allow_existing:
        p.error("--output must be a new directory")
    reader_url = args.reader_base_url or os.environ.get("READER_BASE_URL")
    if reader_url:
        model = args.answering_model or os.environ.get("READER_MODEL", "Qwen/Qwen3.5-9B")
        reader_key = args.reader_api_key_env or os.environ.get("READER_API_KEY_ENV", "LME_READER_API_KEY")
    else:
        reader_url = "https://api.openai.com/v1"
        model = args.answering_model or os.environ.get("READER_MODEL", "gpt-4.1")
        reader_key = args.reader_api_key_env or os.environ.get("READER_API_KEY_ENV", "OPENAI_API_KEY")
    judge_model = args.judge or "gpt-5.2"
    for key in ("OPENAI_API_KEY", "SUPERMEMORY_API_KEY"):
        if not os.environ.get(key):
            p.error(f"Missing {key}")

    import cloud_memory  # noqa: F401 - register the backend with the upstream harness
    from data.public_data import materialize_runtime_haystack, materialize_runtime_questions
    from evaluation import harness
    from huggingface_hub import snapshot_download

    data_root = Path(snapshot_download(
        repo_id="xiaowu0162/longmemeval-v2", repo_type="dataset", revision=DATA_REV,
        allow_patterns=["questions.jsonl", f"haystacks/lme_v2_{args.tier}.json",
                        "trajectories.jsonl", "question_screenshots/*.png"],
    ))
    args.output.mkdir(parents=True, exist_ok=True)
    inputs = args.output / "runtime_inputs"
    inputs.mkdir(exist_ok=True)
    qpath, hpath = inputs / "questions.json", inputs / "haystack.json"
    questions = materialize_runtime_questions(data_root=data_root, domain=args.domain,
        question_ids=SMOKE_IDS if args.smoke else None, limit=None if args.question_types else args.limit, output_path=qpath)
    if args.question_types:
        wanted = {t.strip() for t in args.question_types.split(",") if t.strip()}
        questions = [q for q in questions if (q.get("question_type") or q.get("category")) in wanted]
        if args.limit is not None:
            questions = questions[:args.limit]
        if not questions:
            p.error(f"No questions matched --question-types={args.question_types!r}")
        qpath.write_text(json.dumps(questions, ensure_ascii=False, indent=2))
    stacks = materialize_runtime_haystack(data_root=data_root, tier=args.tier,
        selected_questions=questions, output_path=hpath)
    if args.smoke:
        stacks = {qid: ids[:1] for qid, ids in stacks.items()}
        hpath.write_text(json.dumps(stacks))
    config = inputs / "memory_config.json"
    memory_params = {
        "search_limit": args.search_limit,
        "include_related": args.include_related,
        "poll_interval_seconds": args.poll_interval,
    }
    config.write_text(json.dumps({"memory_type": "supermemory_cloud", "memory_params": memory_params}))
    scope = {"domain": args.domain, "tier": args.tier, "smoke": args.smoke,
             "question_types": args.question_types, "question_limit": args.limit,
             "questions": len(questions), "data_revision": DATA_REV,
             "reader": model, "judge": judge_model, "trajectory_modality": "text",
             "memory_params": memory_params}
    (args.output / "scope.json").write_text(json.dumps(scope, indent=2))

    # The upstream loader eagerly loads the entire 1.2 GB archive. Pass just
    # the union of selected trajectories, byte-for-byte, in the same JSONL format.
    needed = {tid for ids in stacks.values() for tid in ids}
    with tempfile.TemporaryDirectory() as tmp:
        traj = Path(tmp) / "trajectories.jsonl"
        with (data_root / traj.name).open("rb") as source, traj.open("wb") as dest:
            for line in source:
                tid = json.loads(line)["id"]
                if tid in needed:
                    dest.write(line)
                    needed.remove(tid)
                    if not needed:
                        break
        if needed:
            raise ValueError(f"Missing trajectories: {sorted(needed)}")
        sys.argv = ["evaluation.harness", "--domain", args.domain, "--questions-path", str(qpath),
                    "--haystack-path", str(hpath), "--trajectories-path", str(traj),
                    "--memory-config-path", str(config), "--output-dir", str(args.output),
                    "--model", model, "--api-key-env", reader_key,
                    "--evaluator-model", judge_model, "--evaluator-reasoning-effort", "medium",
                    "--reader-max-concurrent-requests", "16", *reader_options(model, reader_url)]
        harness.main()

    check_answers(args.output, questions)
    metrics_path = args.output / "aggregated_metrics.json"
    if metrics_path.exists():
        metrics = json.loads(metrics_path.read_text())
        (args.output / "scores.json").write_text(json.dumps({"results": metrics}, indent=2))

    if args.smoke:
        rows = [json.loads(line) for line in (args.output / "per_question.jsonl").read_text().splitlines()]
        if ({r["question_id"] for r in rows} != set(SMOKE_IDS) or len(rows) != 2
            or not all(len(r["haystack_ids"]) == 1 and r["response_raw"].strip()
                       and r["memory_post_query_metadata"]["documents_ready"] > 0
                       and isinstance(r["score_bool"], bool) for r in rows)
            or not any(r["memory_context_token_count"] > 0 for r in rows)):
            raise RuntimeError("Smoke needs two scored reader answers, ready documents and live retrieval")


if __name__ == "__main__":
    main()
