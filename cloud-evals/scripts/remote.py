#!/usr/bin/env python3
"""Start and follow benchmark runs on the remote runner, and bring finished runs back.

    scripts/remote.py status                         every job, with progress
    scripts/remote.py start <config.toml> <run-id>   start (or resume) a run; the config file is sent as text
    scripts/remote.py log <run-id> [-n 100]          last lines of a job's output
    scripts/remote.py stop <run-id>                  stop a job; `start` with the same id resumes it
    scripts/remote.py pull <run-id>                  download a run into runs/, then verify it and build its report
    scripts/remote.py push <run-id>                  upload a local run (for example a frozen store to reuse)

Needs SMEVALS_REMOTE_URL and SMEVALS_REMOTE_TOKEN, which deploy/cloudflare/deploy.sh writes to .env.
Standard library only.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "deploy" / "runner"))
from store import Store
from sync import Syncer


def settings() -> tuple[str, str]:
    env = dict(os.environ)
    env_file = ROOT / ".env"
    if env_file.exists():
        for line in env_file.read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                key, value = line.split("=", 1)
                env.setdefault(key.strip().removeprefix("export ").strip(), value.strip().strip('"').strip("'"))
    url, token = env.get("SMEVALS_REMOTE_URL"), env.get("SMEVALS_REMOTE_TOKEN")
    if not url or not token:
        raise SystemExit("SMEVALS_REMOTE_URL and SMEVALS_REMOTE_TOKEN are not set (see deploy/cloudflare/README.md)")
    return url.rstrip("/"), token


def call(method: str, path: str, body: dict | None = None, timeout: float = 180.0) -> tuple[int, str]:
    url, token = settings()
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url + "/runner" + path, data=data, method=method)
    req.add_header("Authorization", f"Bearer {token}")
    req.add_header("Content-Type", "application/json")
    req.add_header("User-Agent", "smevals-remote")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read().decode()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode()


def show_status(text: str) -> None:
    info = json.loads(text)
    print(f"runner: {info['phase']}   active jobs: {info['active']}   last copy to store: {info.get('last_sync') or 'none yet'}")
    for run in info["runs"]:
        p = run.get("progress") or {}
        bits = []
        if "ingest" in p and "planned" in p:
            bits.append(f"documents {p['ingest']['documents_sent']}/{p['planned']['documents']}, "
                        f"namespaces ready {p['ingest']['namespaces_ready']}/{p['planned']['namespaces']}")
        if p.get("frozen"):
            bits.append("frozen")
        if "questions" in p:
            total = p.get("planned", {}).get("questions", "?")
            bits.append("questions " + ", ".join(f"{k} {v}" for k, v in sorted(p["questions"].items())) + f" of {total}")
        if "scored" in p:
            bits.append("scored" + (" (PARTIAL run)" if p["scored"].get("is_subset") else ""))
        verified = {True: ", verified", False: ", VERIFICATION FAILED"}.get(run.get("verified"), "")
        print(f"\n  {run['run_id']}: {run['status']}{verified} (attempt {run['attempts']})"
              + (f" - {run['message']}" if run.get("message") else ""))
        if bits:
            print("    " + "; ".join(bits))


def syncer(root: Path) -> Syncer:
    url, token = settings()
    return Syncer(Store(url, token), root, log=lambda m: print(m, file=sys.stderr))


def cmd_pull(run_id: str, into: str | None = None) -> int:
    runs = Path(into).resolve() if into else ROOT / "runs"
    wanted, seen = [run_id], set()
    while wanted:  # a run that reused another run's memories or answers needs that run too
        rid = wanted.pop()
        if rid in seen:
            continue
        seen.add(rid)
        stats = syncer(runs).restore(only=f"{rid}/")
        print(f"pulled {rid}: {stats}")
        manifest = runs / rid / "manifest.json"
        if not manifest.exists():
            print(f"  {rid} has no manifest in the store", file=sys.stderr)
            return 1
        m = json.loads(manifest.read_text())
        for key in ((m.get("store") or {}).get("ingest_from"), (m.get("answers") or {}).get("answers_from")):
            if key:
                wanted.append(key)
    python = ROOT / ".venv" / "bin" / "python"
    exe = str(python if python.exists() else sys.executable)
    if not (runs / run_id / "scores.json").exists():
        print(f"{run_id} is not scored yet; nothing to verify")
        return 0
    code = subprocess.run([exe, "-m", "smevals.cli", "verify", str(runs / run_id)], cwd=ROOT).returncode
    subprocess.run([exe, "-m", "smevals.cli", "report", str(runs / run_id)], cwd=ROOT)
    return code


def cmd_push(run_id: str) -> int:
    runs = ROOT / "runs"
    if not (runs / run_id / "manifest.json").exists():
        raise SystemExit(f"runs/{run_id} is not a run directory")
    s = syncer(runs)
    plain, parts = s.remote_listing(only=f"{run_id}/")
    if plain or parts:
        raise SystemExit(f"the store already holds {run_id}; nothing was uploaded")
    print(f"pushed {run_id}: {s.cycle(only=run_id)}")
    return 0


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status")
    s = sub.add_parser("start")
    s.add_argument("config")
    s.add_argument("run_id")
    s.add_argument("--stage", default="all")
    lg = sub.add_parser("log")
    lg.add_argument("run_id")
    lg.add_argument("-n", type=int, default=100)
    for name in ("stop", "push"):
        sub.add_parser(name).add_argument("run_id")
    pl = sub.add_parser("pull")
    pl.add_argument("run_id")
    pl.add_argument("--into", help="directory to download into (default: runs/)")
    args = p.parse_args()

    if args.cmd == "status":
        code, text = call("GET", "/runs")
        if code != 200:
            print(f"HTTP {code}: {text}", file=sys.stderr)
            return 1
        show_status(text)
        return 0
    if args.cmd == "start":
        body = {"run_id": args.run_id, "config_toml": Path(args.config).read_text(), "stages": args.stage}
        code, text = call("POST", "/runs", body)
        print(text)
        return 0 if code == 202 else 1
    if args.cmd == "log":
        code, text = call("GET", f"/runs/{args.run_id}/log?tail={args.n}")
        print(text)
        return 0 if code == 200 else 1
    if args.cmd == "stop":
        code, text = call("POST", f"/runs/{args.run_id}/stop", {})
        print(text)
        return 0 if code == 202 else 1
    if args.cmd == "pull":
        return cmd_pull(args.run_id, args.into)
    return cmd_push(args.run_id)


if __name__ == "__main__":
    raise SystemExit(main())
