"""Runs benchmark jobs inside a container and keeps their output in the run store.

This is the container's main process. It starts `smevals run` jobs on request,
restarts a job that stops on a transient error, copies everything under `runs/`
to the run store every few seconds, and, when a fresh container starts, copies
it all back and resumes the jobs that were in progress. `smevals` itself is not
changed by any of this: a job here is the same command a person would type.

HTTP API (reached only through the Worker, which checks the caller's token):

    GET  /health                 state of the runner and of every job
    GET  /runs                   same list, with progress counts
    POST /runs                   start a job: {"run_id", "config" | "config_toml", "stages"?}
    GET  /runs/<id>/log?tail=N   last N lines of a job's output
    POST /runs/<id>/stop         stop a job (it can be started again with the same run_id)
    POST /sync                   copy to the store now

Standard library only.
"""

from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import tomllib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))
from store import Store
from sync import Syncer

APP = Path(os.environ.get("SMEVALS_APP", Path(__file__).resolve().parents[2])).resolve()
RUNS = Path(os.environ.get("SMEVALS_RUNS", APP / "runs"))
STATE = RUNS / "_state" / "runs.json"
SYNC_SECONDS = float(os.environ.get("SMEVALS_SYNC_SECONDS", "10"))
RETRY_SECONDS = float(os.environ.get("SMEVALS_RETRY_SECONDS", "60"))
MAX_ATTEMPTS = int(os.environ.get("SMEVALS_MAX_ATTEMPTS", "8"))
RUN_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}")
ACTIVE = ("running", "retrying")


def now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


class Runner:
    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.runs: dict[str, dict] = {}
        self.procs: dict[str, subprocess.Popen] = {}
        # Run ids with a live supervising thread: from the moment a start is accepted until the job is done, failed
        # or stopped, including the wait between attempts. Two processes on one run directory would each append to
        # its ledger and break the hash chain, so a start is refused while the id is here.
        self.supervised: set[str] = set()
        self.stop_requested: set[str] = set()
        self.syncer: Syncer | None = None
        self.phase = "waiting for the store address"
        self.shutting_down = threading.Event()
        self.last_sync: dict = {}

    # ------------------------------------------------------------------- boot
    def attach_store(self, origin: str) -> None:
        """Called with the Worker's address on the first request. Restores `runs/` and resumes jobs."""
        with self.lock:
            if self.syncer is not None:
                return
            token = os.environ.get("STORE_TOKEN", "")
            self.syncer = Syncer(Store(origin, token), RUNS, log=log)
            self.phase = "restoring"
        threading.Thread(target=self._boot, daemon=True).start()

    def _boot(self) -> None:
        try:
            stats = self.syncer.restore()
            log(f"restored from the store: {stats}")
            if STATE.exists():
                self.runs = json.loads(STATE.read_text()).get("runs", {})
            with self.lock:
                self.phase = "ready"
            for run_id, rec in self.runs.items():
                if rec["status"] in ACTIVE:
                    log(f"resuming {run_id}")
                    self._launch(run_id)
        except Exception as exc:  # stay up so the failure can be read through /health
            with self.lock:
                self.phase = f"restore failed: {exc!r}"
            log(self.phase)
            return
        while not self.shutting_down.is_set():
            self.sync_now()
            self.shutting_down.wait(SYNC_SECONDS)

    def sync_now(self) -> dict:
        if self.syncer is None or self.phase != "ready":
            return {}
        try:
            self.last_sync = {"at": now(), **self.syncer.cycle()}
        except Exception as exc:
            self.last_sync = {"at": now(), "error": repr(exc)}
            log(f"sync failed: {exc!r}")
        return self.last_sync

    def _save(self) -> None:
        with self.lock:
            STATE.parent.mkdir(parents=True, exist_ok=True)
            tmp = STATE.with_name(STATE.name + ".tmp")
            tmp.write_text(json.dumps({"updated_at": now(), "runs": self.runs}, indent=1))
            os.replace(tmp, STATE)

    # ------------------------------------------------------------------- jobs
    def start(self, body: dict) -> tuple[int, dict]:
        if self.phase != "ready":
            return 503, {"error": f"runner is not ready: {self.phase}"}
        run_id = str(body.get("run_id", ""))
        if not RUN_ID.fullmatch(run_id) or run_id.startswith("_"):
            return 400, {"error": "run_id must be 1-64 characters of letters, digits, '.', '_' or '-'"}
        stages = str(body.get("stages") or "all")
        with self.lock:
            if run_id in self.supervised:
                return 409, {"error": f"{run_id} is already running"}
            if body.get("config_toml"):
                path = RUNS / "_configs" / f"{run_id}.toml"
                if path.exists() and path.read_text() != body["config_toml"] and (RUNS / run_id / "manifest.json").exists():
                    return 409, {"error": f"{run_id} was planned with a different configuration; use a new run_id"}
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(body["config_toml"])
                config = str(path)
            elif body.get("config"):
                config = str((APP / body["config"]).resolve())
                if not config.startswith(str(APP)) or not Path(config).is_file():
                    return 400, {"error": f"no such config in the image: {body['config']}"}
            elif run_id in self.runs:
                config = self.runs[run_id]["config"]
            else:
                return 400, {"error": "give `config` (a path inside the image) or `config_toml` (the file's text)"}
            # A run that reuses another run's memories or answers needs that run's files here. They are in
            # the store if the other run was made here or uploaded with `scripts/remote.py push`.
            try:
                with open(config, "rb") as f:
                    run_cfg = tomllib.load(f).get("run", {})
            except (OSError, tomllib.TOMLDecodeError) as exc:
                return 400, {"error": f"the config cannot be read: {exc}"}
            for dep in (run_cfg.get("ingest_from"), run_cfg.get("answers_from")):
                if dep and not (RUNS / dep / "manifest.json").exists():
                    got = self.syncer.restore(only=f"{dep}/")
                    if not (RUNS / dep / "manifest.json").exists():
                        return 400, {"error": f"run {dep!r}, which this config reuses, is not in the store"}
                    log(f"fetched {dep} from the store for {run_id}: {got}")
            self.stop_requested.discard(run_id)
            self.supervised.add(run_id)  # claimed here, under the lock, so a second start cannot slip in
            self.runs[run_id] = {"run_id": run_id, "config": config, "stages": stages, "status": "running",
                                 "attempts": 0, "requested_at": now(), "exit_code": None, "message": None}
            self._save()
        # The job is acknowledged only once the store knows about it, so a container that dies a moment
        # later still resumes it.
        synced = self.sync_now()
        if "error" in synced:
            with self.lock:
                self.supervised.discard(run_id)
                self.runs[run_id].update(status="failed", message="could not record the job in the store")
                self._save()
            return 503, {"error": f"the run store is not reachable: {synced['error']}"}
        self._launch(run_id)
        return 202, self.runs[run_id]

    def _launch(self, run_id: str) -> None:
        with self.lock:
            self.supervised.add(run_id)
        threading.Thread(target=self._supervise, args=(run_id,), daemon=True).start()

    def _command(self, run_id: str, verb: str = "run") -> list[str]:
        rec = self.runs[run_id]
        if verb == "verify":
            return [sys.executable, "-m", "smevals.cli", "verify", str(RUNS / run_id)]
        return [sys.executable, "-m", "smevals.cli", "run", "-c", rec["config"], "-r", run_id,
                "--runs-dir", str(RUNS), "--stage", rec["stages"]]

    def _supervise(self, run_id: str) -> None:
        try:
            self._attempts(run_id)
        finally:
            with self.lock:
                self.supervised.discard(run_id)

    def _attempts(self, run_id: str) -> None:
        """Run the job, again after a pause if it exits with an error, until it is done, failed or stopped."""
        rec = self.runs[run_id]
        log_path = RUNS / "_logs" / f"{run_id}.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        while True:
            with self.lock:
                rec["attempts"] += 1
                rec["status"] = "running"
                rec["started_at"] = now()
                self._save()
            self.sync_now()  # the attempt count is in the store before the attempt begins
            with open(log_path, "a") as out:
                out.write(f"\n=== {now()} attempt {rec['attempts']}: {' '.join(self._command(run_id)[2:])}\n")
                out.flush()
                proc = subprocess.Popen(self._command(run_id), cwd=APP, stdout=out, stderr=subprocess.STDOUT,
                                        env={**os.environ, "PYTHONUNBUFFERED": "1"})
                with self.lock:
                    self.procs[run_id] = proc
                code = proc.wait()
                with self.lock:
                    self.procs.pop(run_id, None)
                if self.shutting_down.is_set():
                    return  # the container is stopping; the job stays "running" and resumes on the next start
                rec["exit_code"] = code
                if code == 0:
                    scored = (RUNS / run_id / "scores.json").exists()
                    if scored:
                        out.write(f"\n=== {now()} verify\n")
                        out.flush()
                        verified = subprocess.run(self._command(run_id, "verify"), cwd=APP, stdout=out,
                                                  stderr=subprocess.STDOUT).returncode == 0
                        rec["verified"] = verified
                    rec["status"], rec["message"] = "done", None
                elif run_id in self.stop_requested:
                    rec["status"], rec["message"] = "stopped", "stopped on request"
                elif rec["attempts"] >= MAX_ATTEMPTS:
                    rec["status"], rec["message"] = "failed", f"gave up after {rec['attempts']} attempts; see the log"
                else:
                    rec["status"], rec["message"] = "retrying", f"exit code {code}; retrying in {RETRY_SECONDS:.0f}s"
            rec["finished_at"] = now()
            self._save()
            self.sync_now()
            if rec["status"] != "retrying":
                return
            # Wait before the next attempt, waking early for a stop request or a shutdown
            deadline = time.monotonic() + RETRY_SECONDS
            while time.monotonic() < deadline and run_id not in self.stop_requested:
                if self.shutting_down.wait(0.5):
                    return
            if run_id in self.stop_requested:
                rec["status"], rec["message"] = "stopped", "stopped on request"
                self._save()
                return

    def stop(self, run_id: str) -> tuple[int, dict]:
        with self.lock:
            if run_id not in self.runs:
                return 404, {"error": "unknown run"}
            self.stop_requested.add(run_id)
            proc = self.procs.get(run_id)
            if proc:
                proc.terminate()
            elif self.runs[run_id]["status"] in ACTIVE:
                self.runs[run_id].update(status="stopped", message="stopped on request")
                self._save()
        return 202, {"run_id": run_id, "stopping": bool(proc)}

    def shutdown(self, *_: object) -> None:
        """SIGTERM: stop the jobs, copy everything to the store, exit. Jobs resume when a container starts again."""
        if self.shutting_down.is_set():
            return
        self.shutting_down.set()
        log("stopping: terminating jobs and copying to the store")
        with self.lock:
            procs = list(self.procs.values())
        for proc in procs:
            proc.terminate()
        deadline = time.time() + 30
        for proc in procs:
            try:
                proc.wait(max(0.1, deadline - time.time()))
            except subprocess.TimeoutExpired:
                proc.kill()
        if self.syncer is not None and self.phase == "ready":
            try:
                self.syncer.cycle()
            except Exception as exc:
                log(f"final sync failed: {exc!r}")
        os._exit(0)

    # ---------------------------------------------------------------- reports
    def describe(self, progress: bool = False) -> dict:
        with self.lock:
            runs = [dict(r) for r in self.runs.values()]
        if progress:
            for rec in runs:
                rec["progress"] = progress_of(rec["run_id"])
        return {"phase": self.phase, "time": now(), "last_sync": self.last_sync,
                "active": sum(r["status"] in ACTIVE for r in runs), "runs": runs}


def progress_of(run_id: str) -> dict:
    d = RUNS / run_id
    out: dict = {}
    try:
        if (d / "plan.json").exists():
            plan = json.loads((d / "plan.json").read_text())
            out["planned"] = {"namespaces": plan["n_units"], "questions": plan["n_questions"],
                              "documents": sum(len(u["docs"]) for u in plan["units"])}
        if (d / "ingest").is_dir():
            done = ready = 0
            for f in (d / "ingest").glob("*.json"):
                rec = json.loads(f.read_text())
                done += len(rec.get("docs", []))
                ready += bool(rec.get("ready"))
            out["ingest"] = {"documents_sent": done, "namespaces_ready": ready}
        out["frozen"] = (d / "freeze.json").exists()
        if (d / "questions").is_dir():
            counts: dict[str, int] = {}
            for f in (d / "questions").glob("*.json"):
                status = json.loads(f.read_text()).get("status", "?")
                counts[status] = counts.get(status, 0) + 1
            out["questions"] = counts
        if (d / "scores.json").exists():
            scores = json.loads((d / "scores.json").read_text())
            out["scored"] = {"is_subset": scores.get("is_subset"), "n_questions": scores.get("n_questions")}
        if (d / "ledger.jsonl").exists():
            out["ledger_bytes"] = (d / "ledger.jsonl").stat().st_size
    except Exception as exc:  # a file being rewritten mid-read; the next call sees it whole
        out["note"] = f"progress incomplete: {exc!r}"
    return out


def tail(path: Path, lines: int) -> str:
    if not path.exists():
        return ""
    with open(path, "rb") as f:
        f.seek(0, os.SEEK_END)
        size = f.tell()
        f.seek(max(0, size - 200_000))
        text = f.read().decode("utf-8", "replace")
    return "\n".join(text.splitlines()[-lines:])


def log(message: str) -> None:
    print(f"[runner {now()}] {message}", flush=True)


RUNNER = Runner()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args: object) -> None:  # quiet: the Worker already logs requests
        pass

    def _send(self, code: int, body: dict | str) -> None:
        data = (body if isinstance(body, str) else json.dumps(body, indent=1)).encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; charset=utf-8" if isinstance(body, str) else "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _route(self, method: str) -> None:
        # STORE_URL is set only for local testing, where the Worker's own address is not reachable from here.
        origin = os.environ.get("STORE_URL") or self.headers.get("X-Store-Origin")
        if origin:
            RUNNER.attach_store(origin)
        url = urlparse(self.path)
        parts = [p for p in url.path.split("/") if p]
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        try:
            body = json.loads(raw) if raw else {}
        except ValueError:
            return self._send(400, {"error": "the request body is not JSON"})
        if method == "GET" and parts in ([], ["ping"], ["health"]):
            return self._send(200, RUNNER.describe())
        if method == "GET" and parts == ["runs"]:
            return self._send(200, RUNNER.describe(progress=True))
        if method == "POST" and parts == ["runs"]:
            return self._send(*RUNNER.start(body))
        if method == "POST" and parts == ["sync"]:
            return self._send(200, RUNNER.sync_now())
        if len(parts) == 3 and parts[0] == "runs" and RUN_ID.fullmatch(parts[1]):
            if method == "GET" and parts[2] == "log":
                n = int((parse_qs(url.query).get("tail") or ["100"])[0])
                return self._send(200, tail(RUNS / "_logs" / f"{parts[1]}.log", max(1, min(n, 5000))))
            if method == "POST" and parts[2] == "stop":
                return self._send(*RUNNER.stop(parts[1]))
        self._send(404, {"error": "not found"})

    def do_GET(self) -> None:
        self._route("GET")

    def do_POST(self) -> None:
        self._route("POST")


def main() -> None:
    RUNS.mkdir(parents=True, exist_ok=True)
    signal.signal(signal.SIGTERM, RUNNER.shutdown)
    signal.signal(signal.SIGINT, RUNNER.shutdown)
    if os.environ.get("STORE_URL"):
        RUNNER.attach_store(os.environ["STORE_URL"])
    port = int(os.environ.get("PORT", "8080"))
    log(f"listening on :{port}; app {APP}; runs {RUNS}")
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()


if __name__ == "__main__":
    main()
