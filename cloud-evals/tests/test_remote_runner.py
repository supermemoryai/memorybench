"""The job supervisor of the remote runner (deploy/runner/server.py), tested offline.

Each job here names a benchmark that does not exist, so `smevals run` exits at once with an error and the
supervisor goes into its wait before the next attempt. No network, no spend.
"""

from __future__ import annotations

import importlib
import sys
import time
from pathlib import Path

import pytest

RUNNER_DIR = str(Path(__file__).resolve().parents[1] / "deploy" / "runner")
CONFIG = '[run]\nbenchmark = "no_such_benchmark"\n'


class OkSyncer:
    def cycle(self):
        return {}

    def restore(self, only=None):
        return {}


@pytest.fixture
def runner(tmp_path, monkeypatch):
    monkeypatch.setenv("SMEVALS_RUNS", str(tmp_path / "runs"))
    monkeypatch.setenv("SMEVALS_RETRY_SECONDS", "30")
    monkeypatch.syspath_prepend(RUNNER_DIR)
    sys.modules.pop("server", None)
    server = importlib.import_module("server")
    r = server.Runner()
    r.syncer, r.phase = OkSyncer(), "ready"
    yield r
    r.shutting_down.set()  # ends any supervising thread within its half-second poll
    sys.modules.pop("server", None)


def wait_for(condition, seconds=20.0):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if condition():
            return True
        time.sleep(0.05)
    return False


def test_a_run_cannot_be_started_twice_and_can_be_started_again_after_a_stop(runner):
    code, _ = runner.start({"run_id": "r1", "config_toml": CONFIG})
    assert code == 202
    # the job fails immediately and waits for its next attempt; no process is registered during that wait
    assert wait_for(lambda: runner.runs["r1"]["status"] == "retrying" and "r1" not in runner.procs)
    code, body = runner.start({"run_id": "r1", "config_toml": CONFIG})
    assert code == 409 and "already running" in body["error"]
    assert runner.runs["r1"]["attempts"] == 1

    code, _ = runner.stop("r1")
    assert code == 202
    assert wait_for(lambda: "r1" not in runner.supervised)
    assert runner.runs["r1"]["status"] == "stopped"

    code, _ = runner.start({"run_id": "r1", "config_toml": CONFIG})
    assert code == 202
    assert wait_for(lambda: runner.runs["r1"]["status"] == "retrying")
    assert runner.runs["r1"]["attempts"] == 1  # a fresh start counts its attempts from one


def test_a_start_that_cannot_reach_the_store_releases_the_run_id(runner):
    class FailingSyncer(OkSyncer):
        def cycle(self):
            raise OSError("store unreachable")

    runner.syncer = FailingSyncer()
    code, body = runner.start({"run_id": "r2", "config_toml": CONFIG})
    assert code == 503 and "not reachable" in body["error"]
    assert "r2" not in runner.supervised and runner.runs["r2"]["status"] == "failed"
