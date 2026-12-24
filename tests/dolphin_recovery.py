"""Offline crash tests in the pinned DolphinBench environment with the release on PYTHONPATH."""

import json
import shutil
from pathlib import Path

import httpx
import pytest
from harness import runner
from harness.adapter import InteractionRecord

import mb_harness
from benchmarks.dolphinbench import mb_run
from protocol.interactions import audit


class Adapter(mb_harness.MemorybenchHarness):
    def __init__(self):
        self.provider = "supermemory"
        self.stored = {"morgan-000000"}
        self.calls = 0
        self.deleted = []
        self.snapshot = lambda _: None

    def _memory(self, persona, writable, phase):
        assert (persona, writable, phase) == ("morgan", True, "ingestion")
        return self

    def document_ids(self):
        return sorted(self.stored)

    def delete_document(self, doc_id):
        self.deleted.append(doc_id)
        self.stored.discard(doc_id)

    def run_interaction(self, request):
        self.calls += 1
        state = Path(request.apps["env"]["DOLPHINBENCH_STATE_PATH"])
        assert json.loads(state.read_bytes()) == {"v": 1}
        runner.save(state, {"v": 2})
        with httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(200, json={}))) as client:
            client.post("https://fixture.invalid/answer")
        self.snapshot("before")
        if request.phase == "ingestion":
            key = f"{request.persona}-{request.interaction_id}"
            assert key not in self.stored
            self.stored.add(key)
        self.snapshot("after")
        return InteractionRecord({"model": "offline"}, [
            {"role": "user", "content": request.dated_message},
            {"role": "assistant", "content": "Done", "usage": {"input_tokens": 1, "output_tokens": 1}},
        ], duration_ms=42)


SPEC = {"id": 1, "messages": ["record this"], "test": "read this", "mock_state": {"v": 1},
        "narrative_date": "2026-01-02", "narrative_anchor_date": "2026-01-02"}


def execute(root, phase, adapter, spec=SPEC):
    controller = runner.Runner({}, root / "output", adapter, identity={})
    with mb_run.observe_runner(runner, root, resume=True):
        return controller._execute(phase, "morgan", spec)


@pytest.mark.parametrize("phase", ["ingestion", "tests"])
@pytest.mark.parametrize("cut", ["before", "after", "returned", "saved"])
def test_interrupted_item(tmp_path, phase, cut, monkeypatch):
    live, restored = tmp_path / "live", tmp_path / "restored"
    adapter = Adapter()
    if phase == "ingestion":
        runner.Runner({}, live / "output", adapter, identity={})
        runner.save(live / "output/apps/morgan/ingestion/state.json", {"v": 1})
    backup = set()

    def snapshot(point):
        if point == cut and not restored.exists():
            shutil.copytree(live, restored)
            backup.update(adapter.stored)

    save = runner.save

    def save_and_interrupt(path, value):
        save(path, value)
        if path.parent.parent.name == phase:
            snapshot({".returned": "returned", ".json": "saved"}.get(path.suffix))

    adapter.snapshot = snapshot
    monkeypatch.setattr(runner, "save", save_and_interrupt)
    expected = execute(live, phase, adapter)
    adapter.stored = backup
    assert not audit(restored, "dolphinbench", [])
    assert execute(restored, phase, adapter) == expected
    assert execute(restored, phase, adapter) == expected
    assert audit(restored, "dolphinbench", [])["ok"]
    assert adapter.calls == (1 if cut in ("saved", "returned") else 2)
    assert adapter.stored == ({"morgan-000000", "morgan-000001"} if phase == "ingestion" else {"morgan-000000"})
    assert adapter.deleted == (["morgan-000001"] if phase == "ingestion" and cut == "after" else [])
    assert not list(restored.rglob("*.inflight"))


def test_changed_source_cannot_clear_or_delete_an_interruption(tmp_path):
    live, restored = tmp_path / "live", tmp_path / "restored"
    adapter = Adapter()
    adapter.snapshot = lambda point: shutil.copytree(live, restored) if point == "after" else None
    execute(live, "ingestion", adapter)
    with pytest.raises(ValueError, match="ingestion/morgan/000001"):
        execute(restored, "ingestion", adapter, {**SPEC, "messages": ["another input"]})
    assert adapter.calls == 1 and not adapter.deleted
    assert list(restored.rglob("*.inflight"))
    assert not audit(restored, "dolphinbench", [])
