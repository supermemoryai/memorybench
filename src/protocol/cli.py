"""MemoryBench CLI: list | fetch | run | verify | audit | report | compare.

Run via `memorybench <command>` (after `pip install -e .` or `uv run memorybench`)
or `PYTHONPATH=src python -m protocol.cli <command>`.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tomllib
from pathlib import Path

from . import audit, compare, official, registry
from .pipeline import STAGES, Run, StageError
from .verify import verify_run

DEFAULT_CONFIGS: dict[str, str] = {
    "beam": "src/benchmarks/beam/configs/beam100k.toml",
    "longmemeval": "src/benchmarks/longmemeval/configs/lme.toml",
    "longmemeval_s": "src/benchmarks/longmemeval/configs/lme.toml",
    "locomo": "src/benchmarks/locomo/configs/locomo.toml",
    "atmbench": "src/benchmarks/atmbench/configs/atm.toml",
    "atm_bench": "src/benchmarks/atmbench/configs/atm.toml",
}

BENCHMARK_FOLDERS: dict[str, str] = {
    "beam": "beam",
    "longmemeval": "longmemeval",
    "longmemeval_s": "longmemeval",
    "locomo": "locomo",
    "atmbench": "atmbench",
    "atm_bench": "atmbench",
}


def resolve_config_path(config: str | None, benchmark: str | None, preset: str | None) -> Path:
    if config:
        return Path(config)
    if not benchmark:
        raise SystemExit("pass either -c/--config <file.toml> or -b/--benchmark <name>")
    key = benchmark.strip().lower()
    folder = BENCHMARK_FOLDERS.get(key)
    if not folder:
        if key in {"longmemeval-v2", "longmemeval_v2", "lme-v2"}:
            raise SystemExit("LongMemEval-V2 uses its upstream driver: uv run --script src/benchmarks/longmemeval-v2/run.py --help")
        if key == "dolphinbench":
            raise SystemExit("DolphinBench uses its upstream driver: python src/benchmarks/dolphinbench/mb_run.py --help")
        raise SystemExit(f"unknown benchmark {benchmark!r}; run `memorybench list` to see available benchmarks")
    if preset and preset != "published":
        return official.REPO / "src" / "benchmarks" / folder / "configs" / f"{preset}.toml"
    return official.REPO / DEFAULT_CONFIGS[key]


def load_config(path: Path, run_id: str | None) -> dict:
    with open(path, "rb") as f:
        cfg = tomllib.load(f)
    if run_id:
        cfg.setdefault("run", {})["id"] = run_id
    if not cfg.get("run", {}).get("id"):
        raise SystemExit("a run id is required: set [run].id or pass -r/--run-id")
    return cfg


def cmd_list(_args) -> int:
    print("Protocol benchmarks (run with `memorybench run -b <name> --preset <preset> -r <run-id>`):\n")
    for bench_key, (folder, _cls) in registry.REGISTRY.items():
        cfg_dir = official.SRC / "benchmarks" / folder / "configs"
        presets = sorted(p.stem for p in cfg_dir.glob("*.toml") if not p.stem.startswith("template")) if cfg_dir.exists() else []
        print(f"  {folder:16s}  id={bench_key:14s}  presets: {', '.join(presets)}")
    print("\nUpstream-harness benchmarks (pinned authors' runners):\n")
    print("  longmemeval-v2    memorybench longmemeval-v2 --help")
    print("  dolphinbench      memorybench dolphinbench --help")
    return 0


def cmd_longmemeval_v2(extra: list[str]) -> int:
    script = official.SRC / "benchmarks" / "longmemeval-v2" / "run.py"
    uv = shutil.which("uv")
    cmd = [uv, "run", "--script", str(script), *extra] if uv else [sys.executable, str(script), *extra]
    return subprocess.call(cmd)


def cmd_dolphinbench(extra: list[str]) -> int:
    script = official.SRC / "benchmarks" / "dolphinbench" / "mb_run.py"
    venv_py = official.REPO / "data" / "dolphinbench" / ".venv" / "bin" / "python"
    py = str(venv_py) if venv_py.exists() else sys.executable
    return subprocess.call([py, str(script), *extra])


def cmd_fetch(args) -> int:
    for source, path, local in official.fetch_all(args.source, args.prefix):
        print(f"ok  {source}:{path}  ->  {local}")
    return 0


def cmd_run(args) -> int:
    cfg_path = resolve_config_path(args.config, args.benchmark, args.preset)
    cfg = load_config(cfg_path, args.run_id)
    if args.namespace_suffix:
        run_cfg = cfg["run"]
        run_cfg["namespace_prefix"] = run_cfg.get("namespace_prefix", "memorybench") + "-" + args.namespace_suffix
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


def cmd_audit(args) -> int:
    return audit.audit_runs([Path(p) for p in args.run_dirs])


def cmd_report(args) -> int:
    from .report import build_report

    run_dir = Path(args.run_dir)
    bench = adapter_of(run_dir)
    print(build_report(run_dir, bench.aggregate, getattr(bench, "row_extras", None)))
    return 0


def cmd_compare(args) -> int:
    return compare.compare_runs(Path(args.run_a), Path(args.run_b), args.show)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="memorybench", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)

    ls = sub.add_parser("list", help="list available benchmarks and presets")
    ls.set_defaults(fn=cmd_list)

    f = sub.add_parser("fetch", help="download pinned datasets and official scripts, verifying sha256")
    f.add_argument("--source", help="only this source (a name from a benchmark's pins.toml)")
    f.add_argument("--prefix", help="only files whose path starts with this prefix (e.g. chats/100K/)")
    f.set_defaults(fn=cmd_fetch)

    r = sub.add_parser("run", help="run pipeline stages for one benchmark")
    r.add_argument("-c", "--config", help="path to a TOML run config")
    r.add_argument("-b", "--benchmark", help="benchmark name (beam, longmemeval, locomo, atmbench)")
    r.add_argument("--preset", help="preset config name (e.g. published, beam100k, beam1m, beam10m)")
    r.add_argument("-r", "--run-id", help="run identifier (also used for checkpoint resume)")
    r.add_argument("--runs-dir", default=str(official.RUNS), help="where run directories go (default: data/protocol/runs)")
    r.add_argument("--namespace-suffix", help="isolate a fresh Cloud run with a reused ID")
    r.add_argument("--stage", default="all", help=f"'all' or a comma list of: {', '.join(STAGES)}")
    r.add_argument("--limit", type=int, help="cap total questions (smoke tests)")
    r.add_argument("--benchmark-config", help="JSON overrides merged into [benchmark]")
    r.add_argument("--answering-model", help="override [reader].model")
    r.add_argument("--judge", help="override [benchmark].judge_model_override")
    r.set_defaults(fn=cmd_run)

    v = sub.add_parser("verify", help="independently re-check a finished run directory")
    v.add_argument("run_dir")
    v.set_defaults(fn=cmd_verify)

    a = sub.add_parser("audit", help="check finished run(s) for answer leakage and judge prompt integrity")
    a.add_argument("run_dirs", nargs="+")
    a.set_defaults(fn=cmd_audit)

    h = sub.add_parser("report", help="write a browsable HTML report (index + one page per question) into the run directory")
    h.add_argument("run_dir")
    h.set_defaults(fn=cmd_report)

    c = sub.add_parser("compare", help="compare two finished runs question by question")
    c.add_argument("run_a")
    c.add_argument("run_b")
    c.add_argument("--show", type=int, default=8, help="number of changed questions to print per direction")
    c.set_defaults(fn=cmd_compare)

    # Dispatch before argparse consumes flags owned by the upstream CLIs.
    argv = sys.argv[1:] if argv is None else argv
    sub.add_parser("longmemeval-v2", help="run the pinned official V2 harness")
    sub.add_parser("dolphinbench", help="run DolphinBench via its pinned upstream driver")
    if argv and argv[0] == "longmemeval-v2":
        return cmd_longmemeval_v2(argv[1:])
    if argv and argv[0] == "dolphinbench":
        return cmd_dolphinbench(argv[1:])

    args = p.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    raise SystemExit(main())
