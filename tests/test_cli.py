"""Offline checks of the documented public entry points."""

import json
import runpy
import sys
from types import SimpleNamespace

import httpx
import pytest

from protocol import cli, official

V2 = official.SRC / "benchmarks" / "longmemeval-v2"


@pytest.mark.parametrize("name,preset", [
    ("beam", "beam100k"), ("longmemeval", "published"), ("locomo", "published"), ("atmbench", "published"),
])
def test_benchmark_flags_load_installed_configs(name, preset, monkeypatch):
    calls = []
    monkeypatch.setattr(cli, "Run", lambda path, cfg, factory: SimpleNamespace(
        run=lambda stages: calls.append(cfg["run"]["id"]), close=lambda: None))
    assert cli.main(["run", "-b", name, "--preset", preset, "-r", "cli-smoke"]) == 0
    assert calls == ["cli-smoke"]


@pytest.mark.parametrize("args", [["longmemeval-v2", "--domain", "web", "--smoke"], ["dolphinbench", "setup"]])
def test_passthrough_keeps_driver_flags(args, monkeypatch):
    commands = []
    monkeypatch.setattr(cli.subprocess, "call", lambda cmd: commands.append(cmd) or 0)
    assert cli.main(args) == 0
    assert commands[0][-(len(args) - 1):] == args[1:]


def test_v2_request_and_full_run_response_checks(tmp_path):
    runner = runpy.run_path(str(V2 / "run.py"))
    opts = runner["reader_options"]
    for model in ("gpt-5.2", "o3", "o4-mini"):
        assert opts(model, "https://api.openai.com/v1") == []
    assert "--temperature" in opts("gpt-4.1", None)
    assert "--base-url" in opts("Qwen/Qwen3.5-9B", "https://example.invalid")
    rows = tmp_path / "per_question.jsonl"
    check = runner["check_answers"]
    rows.write_text(json.dumps({"question_id": "1", "response_raw": ""}))
    with pytest.raises(RuntimeError, match="Empty reader"):
        check(tmp_path, [{"id": "1"}])
    rows.write_text(json.dumps({"question_id": "1", "response_raw": "answer"}))
    check(tmp_path, [{"id": "1"}])
    with pytest.raises(RuntimeError, match="cover"):
        check(tmp_path, [{"id": "1"}, {"id": "2"}])


@pytest.mark.parametrize("committed", [False, True])
def test_v2_timeout_reuses_document_id_and_returns_related(monkeypatch, committed):
    class Memory:
        def __init__(self, params):
            pass

    monkeypatch.setitem(sys.modules, "memory_modules.memory", SimpleNamespace(Memory=Memory, register_memory=lambda cls: cls))
    module = runpy.run_path(str(V2 / "cloud_memory.py"))
    monkeypatch.setenv("SUPERMEMORY_API_KEY", "offline")
    monkeypatch.setattr(module["time"], "sleep", lambda _: None)
    posts = []
    documents = {}

    def handle(req):
        if req.url.path.endswith("/search"):
            related = {"parents": [{"memory": "earlier"}], "children": [{"memory": "new"}]}
            return httpx.Response(200, json={"results": [{"memory": "new", "included": {"related": related}}]})
        if req.method == "GET":
            item = documents.get(req.url.path.split("/")[-1])
            if not item:
                return httpx.Response(404)
            return httpx.Response(200, json={**item, "system": {"status": "done", "dreamingStatus": "done"}})
        payload = json.loads(req.content)
        posts.append(payload["id"])
        if committed or len(posts) > 1:
            assert payload["id"] not in documents
            documents[payload["id"]] = payload
        if len(posts) == 1:
            raise httpx.ReadTimeout("response lost")
        return httpx.Response(200, json={"id": posts[-1]})

    backend = module["CloudMemory"]({"include_related": True})
    backend.client.close()
    with httpx.Client(base_url="https://example.invalid", transport=httpx.MockTransport(handle)) as client:
        backend.client = client
        backend.insert({"id": "traj", "states": [{"text": "a" * 33000}]})
        assert posts == (["traj-0", "traj-32000"] if committed else ["traj-0", "traj-0", "traj-32000"])
        assert len(documents) == 2 and backend.documents == 2
        assert [e["value"] for e in backend.query("q")] == ["new", "earlier"]
        backend.include_related = False
        assert [e["value"] for e in backend.query("q")] == ["new"]
