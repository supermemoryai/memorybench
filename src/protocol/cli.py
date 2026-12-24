"""MemoryBench CLI: list | fetch | run | verify | audit | report | compare | export-envelope.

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

from . import audit, compare, composites, official, registry
from .pipeline import STAGES, Run, StageError, safe_name
from .verify import verify_run

DEFAULT_CONFIGS: dict[str, str] = {
    "beam": "benchmarks/beam/configs/beam100k.toml",
    "longmemeval": "benchmarks/longmemeval/configs/lme.toml",
    "longmemeval_s": "benchmarks/longmemeval/configs/lme.toml",
    "locomo": "benchmarks/locomo/configs/locomo.toml",
    "atmbench": "benchmarks/atmbench/configs/atm.toml",
    "atm_bench": "benchmarks/atmbench/configs/atm.toml",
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
    if preset and (preset != safe_name(preset) or preset in {".", ".."}):
        raise SystemExit("preset must be a single name")
    if preset and preset != "published":
        return official.SRC / "benchmarks" / folder / "configs" / f"{preset}.toml"
    return official.SRC / DEFAULT_CONFIGS[key]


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


def _run_driver(cmd: list[str]) -> int:
    # sys.exit(-signal) wraps to 256-signal, hiding interruptions from the parent runner.
    status = subprocess.call(cmd)
    return 128 - status if status < 0 else status


def cmd_longmemeval_v2(extra: list[str]) -> int:
    script = official.SRC / "benchmarks" / "longmemeval-v2" / "run.py"
    uv = shutil.which("uv")
    cmd = [uv, "run", "--script", str(script), *extra] if uv else [sys.executable, str(script), *extra]
    return _run_driver(cmd)


def cmd_dolphinbench(extra: list[str]) -> int:
    script = official.SRC / "benchmarks" / "dolphinbench" / "mb_run.py"
    venv_py = official.REPO / "data" / "dolphinbench" / ".venv" / "bin" / "python"
    py = str(venv_py) if venv_py.exists() else sys.executable
    return _run_driver([py, str(script), *extra])


def cmd_fetch(args) -> int:
    for source, path, local in official.fetch_all(args.source, args.prefix):
        print(f"ok  {source}:{path}  ->  {local}")
    return 0


def cmd_run(args) -> int:
    cfg_path = resolve_config_path(args.config, args.benchmark, args.preset)
    cfg = load_config(cfg_path, args.run_id)
    if args.provider:
        cfg["run"]["memory_provider"] = args.provider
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
    try:
        run = Run(run_dir, cfg, factory)
        try:
            run.run(stages)
        finally:
            run.close()
    except (StageError, ValueError, official.PinError) as exc:
        print(f"STOPPED: {exc}", file=sys.stderr)
        return 1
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


def check_composite(directory: Path) -> int:
    try:
        run = composites.check(directory)
    except (OSError, TypeError, KeyError, ValueError) as exc:
        print(f"Invalid upstream run: {exc}", file=sys.stderr)
        return 1
    level = "interaction ledger and artifacts" if run["verification"]["audit_ok"] else "artifacts only (no complete interaction ledger)"
    print(f"VERIFIED {level}, coverage and scores for {run['scoreboard']['total']} cases")
    return 0


def cmd_verify(args) -> int:
    run_dir = Path(args.run_dir)
    if composites.is_composite(run_dir):
        return check_composite(run_dir)
    bench = adapter_of(run_dir)
    report = verify_run(run_dir, bench.aggregate, getattr(bench, "row_extras", None))
    for c in report["checks"]:
        print(("PASS  " if c["ok"] else "FAIL  ") + c["check"] + (f"  [{c['detail']}]" if c["detail"] and not c["ok"] else ""))
    print(f"\n{'VERIFIED' if report['ok'] else 'NOT VERIFIED'}: {report['n_questions']} questions, "
          f"{report['ledger_records']} ledger records")
    return 0 if report["ok"] else 1


def cmd_audit(args) -> int:
    roots = [Path(p) for p in args.run_dirs]
    native = [path for path in roots if not composites.is_composite(path)]
    results = [check_composite(path) for path in roots if path not in native]
    if native:
        results.append(audit.audit_runs(native))
    return int(any(results))


def cmd_report(args) -> int:
    from .report import build_report

    run_dir = Path(args.run_dir)
    bench = adapter_of(run_dir)
    print(build_report(run_dir, bench.aggregate, getattr(bench, "row_extras", None)))
    return 0


def cmd_export(args) -> int:
    from .envelope import export_run

    directory = Path(args.run_dir)
    try:
        out = args.output or directory / "envelope"
        if out.resolve() == directory.resolve():
            raise ValueError("use a separate envelope directory")
        if composites.is_composite(directory):
            composites.check(directory, out)
            print(out / "run.json")
        else:
            print(export_run(directory, adapter_of(directory), out))
        return 0
    except (ValueError, KeyError, TypeError, OSError, StageError, official.PinError) as exc:
        print(f"Cannot export: {exc}", file=sys.stderr)
        return 1


def cmd_compare(args) -> int:
    return compare.compare_runs(Path(args.run_a), Path(args.run_b), args.show)


def positive_limit(value: str) -> int:
    if int(value) <= 0:
        raise argparse.ArgumentTypeError("limit must be positive")
    return int(value)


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
    r.add_argument("--provider", help="memory provider (supermemory, lexical, or an installed provider)")
    r.add_argument("--runs-dir", default=str(official.RUNS), help="where run directories go (default: data/protocol/runs)")
    r.add_argument("--namespace-suffix", help="isolate a fresh Cloud run with a reused ID")
    r.add_argument("--stage", default="all", help=f"'all' or a comma list of: {', '.join(STAGES)}")
    r.add_argument("--limit", type=positive_limit, help="cap total questions (smoke tests)")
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

    export = sub.add_parser("export-envelope", help="verify and export run.json and one case file per question")
    export.add_argument("run_dir")
    export.add_argument("-o", "--output", type=Path, help="destination (default: <run_dir>/envelope)")
    export.set_defaults(fn=cmd_export)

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
