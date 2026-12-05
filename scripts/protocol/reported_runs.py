#!/usr/bin/env python3
"""Makes the reported runs of the protocol runner, unattended, with at most two runner processes at a time.

    scripts/protocol/reported_runs.py [--lane ingest|questions|both] [--only locomo,beam100k,...] [--dry-run]

Two lanes work through the same list of benchmarks, in the same order:

  ingestion lane   plan, ingest, await, freeze into ordered1-<benchmark>, in the order given by --only;
                   several ingestion lanes can run side by side, each started with its own --name
  question lane    on those frozen memories: the primary reader (final1-<benchmark>-sonnet), the second
                   reader (final1-<benchmark>-sol), then the re-judge runs; after each, `protocol verify`, the
                   leakage audit and the report

The lanes can run in one process or in two (`--lane`); the question lane waits for a benchmark's freeze.json.
Every job is the ordinary `protocol run` command on a config in src/benchmarks/<benchmark>/configs/. A job that
exits with an error is started again after a pause (the runner resumes where it stopped), up to MAX_ATTEMPTS
times. A benchmark whose ingestion fails for good is skipped by the question lane; the other benchmarks still run.

It can be started again at any time: finished jobs are skipped. Run directories are in data/protocol/runs/, with
this driver's state in _driver/status.json there and each job's output in _logs/<run id>.log. Keys come from the
environment, or from .env.local or .env at the repository root. Standard library only.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import signal
import subprocess
import sys
import threading
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]  # the repository
RUNS = ROOT / "data" / "protocol" / "runs"
STATE = RUNS / "_driver"
LOGS = RUNS / "_logs"
# Which benchmark folder under src/benchmarks holds each job's configs
FOLDER = {"locomo": "locomo", "lme": "longmemeval", "atm": "atmbench",
          "beam100k": "beam", "beam500k": "beam", "beam1m": "beam"}
STORE_PREFIX = "ordered1"  # runs that hold the frozen memories
PREFIX = "final1"          # runs that ask the questions (they name an ordered1 run in ingest_from)
ORDER = ["locomo", "beam100k", "atm", "lme", "beam500k", "beam1m"]  # the order the question lane works in
# ATM-Bench was started again under a new id after its pacing settings changed (a run cannot be resumed with a
# changed config); ordered1-atm holds the 485 items posted before that and is not used.
STORE_RUNS = {"atm": "ordered2-atm"}


def store_run(key: str) -> str:
    return STORE_RUNS.get(key, f"{STORE_PREFIX}-{key}")


# ATM-Bench's question runs were done again as final2-*: the reader prompt's example of a photo id was a real
# item id, and that item is the reference answer of one question (found by the leakage audit on final1-atm-sonnet).
# The example ids are now ones that do not occur in the archive.
QUESTION_PREFIX = {"atm": "final2"}


def question_run(key: str, config: str) -> str:
    return f"{QUESTION_PREFIX.get(key, PREFIX)}-{config}"
REJUDGED = {"locomo", "lme"}  # benchmarks whose answers are also judged by two current models


def question_jobs(key: str) -> list[str]:
    jobs = [f"{key}-sonnet", f"{key}-sol"]
    if key in REJUDGED:
        jobs += [f"{key}-{reader}-rejudge-{judge}" for reader in ("sonnet", "sol") for judge in ("luna", "sol62")]
    return jobs


MAX_ATTEMPTS = 6
PAUSES = [120, 300, 600, 600, 600]  # seconds before attempts 2..6

# The environment `protocol setup` builds when there is one, otherwise whatever runs this script
VENV_PYTHON = ROOT / "data" / "protocol" / ".venv" / "bin" / "python"
PYTHON = str(VENV_PYTHON) if VENV_PYTHON.exists() else sys.executable
lock = threading.Lock()
children: set[subprocess.Popen] = set()
stopping = threading.Event()


def now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def say(msg: str) -> None:
    print(f"{now()}  {msg}", flush=True)


def environment() -> dict[str, str]:
    env = dict(os.environ)
    for name in (".env", ".env.local"):  # optional: keys already in the environment are enough
        env_file = ROOT / name
        for line in env_file.read_text().splitlines() if env_file.exists() else []:
            if "=" in line and not line.lstrip().startswith("#"):
                key, value = line.split("=", 1)
                env[key.strip().removeprefix("export ").strip()] = value.strip().strip('"').strip("'")
    env["PYTHONPATH"] = str(ROOT / "src")  # the runner is the `protocol` package there
    return env


def record(job: str, **fields) -> None:
    """Merge fields into the driver's status.json. Several drivers write this file, so the read-modify-write
    is done under a file lock, and each process writes through its own temporary file."""
    with lock, open(STATE / "status.lock", "w") as guard:
        fcntl.flock(guard, fcntl.LOCK_EX)
        path = STATE / "status.json"
        status = json.loads(path.read_text()) if path.exists() else {}
        status.setdefault(job, {}).update(fields, updated=now())
        tmp = STATE / f"status.{os.getpid()}.tmp"
        tmp.write_text(json.dumps(status, indent=1))
        tmp.replace(path)


def command(cmd: list[str], log: Path) -> int:
    with open(log, "a") as out:
        out.write(f"\n===== {now()}  {' '.join(cmd[1:])}\n")
        out.flush()
        proc = subprocess.Popen(cmd, cwd=ROOT, env=environment(), stdout=out, stderr=subprocess.STDOUT)
        with lock:
            children.add(proc)
        try:
            return proc.wait()
        finally:
            with lock:
                children.discard(proc)


def job(name: str, config: str, run_id: str, stages: str, done_file: str) -> bool:
    """Run one harness command until `done_file` exists in the run directory. True on success."""
    if (RUNS / run_id / done_file).exists():
        say(f"{name}: already done, skipped")
        record(name, state="done")
        return True
    config_path = ROOT / "src" / "benchmarks" / FOLDER[config.split("-")[0]] / "configs" / f"{config}.toml"
    cmd = [PYTHON, "-m", "protocol.cli", "run", "-c", str(config_path), "-r", run_id, "--stage", stages]
    for attempt in range(1, MAX_ATTEMPTS + 1):
        if stopping.is_set():
            return False
        say(f"{name}: attempt {attempt} started")
        record(name, state="running", attempts=attempt, run_id=run_id, **({"started": now()} if attempt == 1 else {}))
        code = command(cmd, LOGS / f"{run_id}.log")
        if code == 0 and (RUNS / run_id / done_file).exists():
            say(f"{name}: finished on attempt {attempt}")
            record(name, state="done", finished=now())
            return True
        say(f"{name}: attempt {attempt} ended with exit code {code}")
        if attempt < MAX_ATTEMPTS and not stopping.is_set():
            stopping.wait(PAUSES[attempt - 1])
    record(name, state="FAILED", finished=now())
    say(f"{name}: FAILED after {MAX_ATTEMPTS} attempts; see {LOGS / (run_id + '.log')}")
    return False


def after_scoring(run_id: str) -> None:
    log = LOGS / f"{run_id}.log"
    run_dir = str(RUNS / run_id)
    verified = command([PYTHON, "-m", "protocol.cli", "verify", run_dir], log) == 0
    audited = command([PYTHON, "scripts/protocol/audit_leakage.py", run_dir], log) == 0
    command([PYTHON, "-m", "protocol.cli", "report", run_dir], log)
    scores = json.loads((RUNS / run_id / "scores.json").read_text())
    results = scores.get("results") or {}
    headline = scores.get("headline") or (results.get("headline") if isinstance(results, dict) else None)
    record(run_id + " (checks)", verified=verified, leakage_audit_passed=audited,
           headline=headline, value=results.get(headline) if isinstance(results, dict) else None,
           n_questions=scores.get("n_questions"), failed_searches=scores.get("n_failed_search_scored_zero"))
    say(f"{run_id}: verified={verified} audit={audited} {headline}={results.get(headline) if isinstance(results, dict) else '?'}")


def ingestion_lane(keys: list[str]) -> None:
    for key in keys:
        job(f"{key} ingestion", key, store_run(key), "plan,ingest,await,freeze", "freeze.json")


def ingestion_state(key: str) -> str:
    if (RUNS / store_run(key) / "freeze.json").exists():
        return "frozen"
    path = STATE / "status.json"
    status = json.loads(path.read_text()) if path.exists() else {}
    return "failed" if (status.get(f"{key} ingestion") or {}).get("state") == "FAILED" else "pending"


def question_lane(keys: list[str]) -> None:
    for key in keys:
        while ingestion_state(key) == "pending":
            if stopping.wait(15):
                return
        if ingestion_state(key) != "frozen":
            say(f"{key}: no frozen memories, questions skipped")
            continue
        stopping.wait(20)  # let the ingestion process finish writing and exit
        scored: set[str] = set()
        for config in question_jobs(key):
            needs = config.split("-rejudge-")[0] if "-rejudge-" in config else None
            if needs and needs not in scored:
                say(f"{config}: skipped, the run it depends on did not finish")
                continue
            if stopping.is_set():
                return
            if job(config, config, question_run(key, config), "all", "scores.json"):
                scored.add(config)
                after_scoring(question_run(key, config))


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--lane", choices=["ingest", "questions", "both"], default="both")
    p.add_argument("--only", help="comma list from: " + ",".join(ORDER) + " (worked through in the order given)")
    p.add_argument("--name", default="", help="a label for this driver, so that two ingestion lanes can run at once")
    p.add_argument("--dry-run", action="store_true", help="print the jobs and exit")
    args = p.parse_args()
    if args.only:  # in the order given
        keys = [k for k in args.only.split(",") if k in ORDER]
    else:
        keys = list(ORDER)
    if args.dry_run:
        for k in keys:
            print(f"{store_run(k)}: ingestion; then " + ", ".join(question_run(k, c) for c in question_jobs(k)))
        return 0
    STATE.mkdir(parents=True, exist_ok=True)
    LOGS.mkdir(parents=True, exist_ok=True)
    wanted = ["ingest", "questions"] if args.lane == "both" else [args.lane]
    pidfiles = [STATE / f"driver-{lane}{'-' + args.name if args.name else ''}.pid" for lane in wanted]
    for pidfile in pidfiles:
        if pidfile.exists():
            try:
                os.kill(int(pidfile.read_text()), 0)
                print(f"a driver already runs this lane (pid {pidfile.read_text()})", file=sys.stderr)
                return 1
            except (OSError, ValueError):
                pass
    for pidfile in pidfiles:
        pidfile.write_text(str(os.getpid()))

    def stop(signum, frame):
        say(f"signal {signum}: stopping; start this script again to resume")
        stopping.set()
        with lock:
            for proc in children:
                proc.terminate()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    say(f"driver started (pid {os.getpid()}, lane {args.lane}) for: {', '.join(keys)}")
    targets = {"ingest": ingestion_lane, "questions": question_lane}
    lanes = [threading.Thread(target=targets[lane], args=(keys,)) for lane in wanted]
    for t in lanes:
        t.start()
    for t in lanes:
        while t.is_alive():
            t.join(1)
    for pidfile in pidfiles:
        pidfile.unlink(missing_ok=True)
    say(f"driver finished (lane {args.lane})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
