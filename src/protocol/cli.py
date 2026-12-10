"""Command line of the protocol runner: fetch | run | verify | report.

Reached through memorybench's CLI as `bun run src/index.ts protocol <command>` (which also has `setup`), or
directly as `python -m protocol.cli <command>` with src/ on PYTHONPATH."""

from __future__ import annotations

import argparse
import json
import sys
import tomllib
from pathlib import Path

from . import official, registry
from .pipeline import STAGES, Run, StageError
from .verify import verify_run


def load_config(path: Path, run_id: str | None) -> dict:
    with open(path, "rb") as f:
        cfg = tomllib.load(f)
    if run_id:
        cfg.setdefault("run", {})["id"] = run_id
    if not cfg.get("run", {}).get("id"):
        raise SystemExit("a run id is required: set [run].id or pass --run-id")
    return cfg


def cmd_fetch(args) -> int:
    for source, path, local in official.fetch_all(args.source, args.prefix):
        print(f"ok  {source}:{path}  ->  {local}")
    return 0


def cmd_run(args) -> int:
    cfg = load_config(Path(args.config), args.run_id)
    if args.benchmark_config:
        cfg.setdefault("benchmark", {}).update(json.loads(args.benchmark_config))
    if args.limit is not None:
        cfg.setdefault("run", {}).setdefault("subset", {})["limit"] = args.limit
    if args.answering_model:
        cfg.setdefault("reader", {})["model"] = args.answering_model
    if args.judge:
        cfg.setdefault("benchmark", {})["judge_model_override"] = args.judge
        cfg.setdefault("judge", {}).setdefault("override_rationale", "Judge model overridden on the command line.")
    run_dir = Path(args.runs_dir) / cfg["run"]["id"]
    factory = registry.get(cfg["run"]["benchmark"])
    stages = STAGES if args.stage == "all" else args.stage.split(",")
    run = Run(run_dir, cfg, factory)
    try:
        run.run(stages)
    except StageError as exc:
        print(f"STOPPED: {exc}", file=sys.stderr)
        return 1
    finally:
        run.close()
    scores = run_dir / "scores.json"
    if "score" in stages and scores.exists():
        print(json.dumps(json.loads(scores.read_text())["results"], indent=1))
    return 0


def adapter_of(run_dir: Path):
    """The benchmark adapter a finished run was made with, built from the run's own manifest."""
    manifest = json.loads((run_dir / "manifest.json").read_text(encoding="utf-8"))
    cfg = manifest["config"]
    factory = registry.get(manifest["benchmark"])
    return factory(cfg.get("benchmark", {}), Path(cfg["run"].get("data_dir", official.DATA)))


def cmd_verify(args) -> int:
    run_dir = Path(args.run_dir)
    bench = adapter_of(run_dir)
    report = verify_run(run_dir, bench.aggregate, getattr(bench, "row_extras", None))
    for c in report["checks"]:
        print(("PASS  " if c["ok"] else "FAIL  ") + c["check"] + (f"  [{c['detail']}]" if c["detail"] and not c["ok"] else ""))
    print(f"\n{'VERIFIED' if report['ok'] else 'NOT VERIFIED'}: {report['n_questions']} questions, "
          f"{report['ledger_records']} ledger records")
    return 0 if report["ok"] else 1


def cmd_report(args) -> int:
    from .report import build_report

    run_dir = Path(args.run_dir)
    bench = adapter_of(run_dir)
    print(build_report(run_dir, bench.aggregate, getattr(bench, "row_extras", None)))
    return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="protocol", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    f = sub.add_parser("fetch", help="download pinned datasets and official scripts, verifying sha256")
    f.add_argument("--source", help="only this source (a name from a benchmark's pins.toml)")
    f.add_argument("--prefix", help="only files whose path starts with this prefix (e.g. chats/100K/)")
    f.set_defaults(fn=cmd_fetch)
    r = sub.add_parser("run", help="run pipeline stages for one benchmark")
    r.add_argument("-c", "--config", required=True)
    r.add_argument("-r", "--run-id")
    r.add_argument("--runs-dir", default=str(official.RUNS), help="where run directories go (default: data/protocol/runs)")
    r.add_argument("--stage", default="all", help=f"'all' or a comma list of: {', '.join(STAGES)}")
    r.add_argument("--limit", type=int, help="cap total questions (smoke tests)")
    r.add_argument("--benchmark-config", help="JSON overrides merged into [benchmark]")
    r.add_argument("--answering-model", help="override [reader].model")
    r.add_argument("--judge", help="override [benchmark].judge_model_override")
    r.set_defaults(fn=cmd_run)
    v = sub.add_parser("verify", help="independently re-check a finished run directory")
    v.add_argument("run_dir")
    v.set_defaults(fn=cmd_verify)
    h = sub.add_parser("report", help="write a browsable HTML report (index + one page per question) into the run directory")
    h.add_argument("run_dir")
    h.set_defaults(fn=cmd_report)
    args = p.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    raise SystemExit(main())
