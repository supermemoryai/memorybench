"""Offline crash tests in the pinned DolphinBench environment with the release on PYTHONPATH."""

import json
import shutil
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from harness import runner
from harness.adapter import InteractionRecord

import mb_harness
from benchmarks.dolphinbench import mb_run
from mb_memory import Supermemory
from protocol.interactions import audit


class Adapter(mb_harness.MemorybenchHarness):
    def __init__(self):
        self.provider = "supermemory"
        self.memory_config = {}
        self.stored = set()
        self.seen = []
        self.waited = []
        self.calls = 0
        self.deleted = []
        self.snapshot = lambda _: None

    def _memory(self, persona, writable, phase):
        assert (persona, writable, phase) == ("morgan", True, "ingestion")
        return self

    def document_ids(self):
        return sorted(self.stored)

    def wait_until_processed(self, ids):
        self.waited.extend(ids)

    def read_document(self, doc_id, offset=0, length=8000):
        return {"id": doc_id, "date": SPEC["narrative_date"],
                "content": "[2026-01-02] Morgan: record this\n\nAssistant: Done"}

    def delete_document(self, doc_id):
        self.deleted.append(doc_id)
        self.stored.discard(doc_id)

    def run_interaction(self, request):
        self.calls += 1
        self.seen.append(set(self.stored))
        state = Path(request.apps["env"]["DOLPHINBENCH_STATE_PATH"])
        assert json.loads(state.read_bytes()) == {"v": int(request.interaction_id)}
        runner.save(state, {"v": int(request.interaction_id) + 1})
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
RELEASE = {"morgan": {"sessions": [SPEC, {**SPEC, "id": 2}, {**SPEC, "id": 3}]}}


def execute(root, phase, adapter, spec=SPEC):
    controller = runner.Runner(RELEASE, root / "output", adapter, identity={})
    with mb_run.observe_runner(runner, root, resume=True):
        return controller._execute(phase, "morgan", spec)


@pytest.mark.parametrize("phase", ["ingestion", "tests"])
@pytest.mark.parametrize("cut", ["before", "after", "returned", "saved"])
def test_interrupted_item(tmp_path, phase, cut, monkeypatch):
    live, restored = tmp_path / "live", tmp_path / "restored"
    adapter = Adapter()
    if phase == "ingestion":
        runner.Runner(RELEASE, live / "output", adapter, identity={})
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
    assert adapter.stored == ({"morgan-000001"} if phase == "ingestion" else set())
    assert adapter.deleted == (["morgan-000001"] if phase == "ingestion" and cut == "after" else [])
    assert not list(restored.rglob("*.inflight"))


@pytest.mark.parametrize("cut", ["before-marker", "after"])
def test_remote_writes_can_run_ahead_of_the_restored_manifest(tmp_path, cut):
    live, restored = tmp_path / "live", tmp_path / "restored"
    adapter = Adapter()
    first, second, third = RELEASE["morgan"]["sessions"]
    execute(live, "ingestion", adapter, first)
    if cut == "before-marker":
        shutil.copytree(live, restored)
    else:
        adapter.snapshot = lambda p: shutil.copytree(live, restored) if p == cut and not restored.exists() else None
    expected = execute(live, "ingestion", adapter, second)
    execute(live, "ingestion", adapter, third)
    assert len(adapter.stored) == 3
    assert execute(restored, "ingestion", adapter, second) == expected
    assert adapter.seen[-1] == {"morgan-000001"}
    assert adapter.deleted == ["morgan-000003", "morgan-000002"]
    assert set(adapter.waited) == set(adapter.deleted)
    execute(restored, "ingestion", adapter, third)
    assert len(adapter.stored) == 3
    assert audit(restored, "dolphinbench", [])["ok"]


def test_bucket_setup_can_resume_after_add_before_the_bucket_request(tmp_path):
    live, restored = tmp_path / "live", tmp_path / "restored"
    documents = {}
    buckets = {}

    class BucketAdapter(Adapter):
        def __init__(self, directory):
            super().__init__()
            self.state = directory / "output/memorybench"
            self.memory_config = {"settings": {"profileBuckets": {"work": "Project notes"}}}
            self.namespace = "eval-test-morgan"
            client = SimpleNamespace(
                add=self.add,
                profiles=SimpleNamespace(set_buckets=lambda ns, **body: buckets.update(body),
                                         get_buckets=lambda ns: buckets),
            )
            self.setup = SimpleNamespace(
                namespace=self.namespace, settings=self.memory_config["settings"], _namespace=self.namespace,
                _client=client, _ns=str, _document_settings=dict, _call=lambda method, path, send, **kw: send(),
                wait_until_processed=lambda ids, **kw: self.wait_until_processed(ids), delete_document=self.delete_document,
            )

        def add(self, namespace, id, content):
            assert id not in documents
            documents[id] = content
            if not restored.exists():
                shutil.copytree(live, restored)
                raise ConnectionError("interrupted after setup write")

        def document_ids(self):
            return list(documents) + super().document_ids()

        def read_document(self, doc_id, length):
            return {"id": doc_id, "content": documents[doc_id][:length]}

        def delete_document(self, doc_id):
            del documents[doc_id]

        def run_interaction(self, request):
            self._configure(request.persona, self)
            return super().run_interaction(request)

        def _namespace(self, persona):
            return self.namespace

        def configure(self):
            Supermemory.configure(self.setup)

    with pytest.raises(ConnectionError, match="interrupted after setup write"):
        execute(live, "ingestion", BucketAdapter(live))
    assert list(documents) == ["eval-test-morgan-setup"] and not buckets
    adapter = BucketAdapter(restored)
    execute(restored, "ingestion", adapter)
    assert buckets == {"buckets": {"work": "Project notes"}} and not documents
    assert (adapter.state / "configured-morgan").read_text() == adapter.namespace
    assert adapter.calls == 1 and adapter.stored == {"morgan-000001"}
    assert audit(restored, "dolphinbench", [])["ok"]


@pytest.mark.parametrize("condition", ["interrupted", "disabled", "configured", "other", "trailing", "mixed", "later"])
def test_interrupted_bucket_setup_only_removes_the_exact_first_placeholder(tmp_path, condition):
    adapter = Adapter()
    adapter.state = tmp_path / "output/memorybench"
    adapter.namespace = "eval-test-morgan"
    setup = f"{adapter.namespace}-setup"
    adapter.memory_config["settings"] = {"profileBuckets": {"work": "Project notes"}}
    content = "Namespace setup placeholder. Contains no information about anyone."
    adapter.read_document = lambda doc_id, length=8000: {
        "id": doc_id, "content": content[:length], "nextOffset": length if len(content) > length else None,
    }
    if condition == "later":
        execute(tmp_path, "ingestion", adapter)
    elif condition == "mixed":
        adapter.stored.add("morgan-000001")
    elif condition == "other":
        content = "An unrelated document"
    elif condition == "trailing":
        content += " extra data"
    elif condition == "configured":
        adapter.state.mkdir(parents=True)
        (adapter.state / "configured-morgan").write_text(adapter.namespace)
    elif condition == "disabled":
        adapter.memory_config.clear()
    adapter.stored.add(setup)
    if condition == "interrupted":
        execute(tmp_path, "ingestion", adapter)
        execute(tmp_path, "ingestion", adapter)
        assert adapter.waited == adapter.deleted == [setup]
        assert adapter.seen == [set()] and adapter.stored == {"morgan-000001"}
        assert audit(tmp_path, "dolphinbench", [])["ok"]
    else:
        initial = set(adapter.stored)
        spec = RELEASE["morgan"]["sessions"][int(condition == "later")]
        with pytest.raises(ValueError, match="ingestion/morgan/00000"):
            execute(tmp_path, "ingestion", adapter, spec)
        assert adapter.deleted == [] and adapter.stored == initial
        assert adapter.calls == int(condition == "later")


@pytest.mark.parametrize("unsafe", ["mismatched", "unknown", "missing", "missing-saved", "frozen"])
def test_no_agent_or_deletion_if_the_prefix_cannot_be_proven(tmp_path, unsafe):
    adapter = Adapter()
    first, second, _ = RELEASE["morgan"]["sessions"]
    execute(tmp_path, "ingestion", adapter, first)
    adapter.stored.add("morgan-000002")
    if unsafe == "unknown":
        adapter.stored.add("other")
    elif unsafe == "missing":
        adapter.stored.remove("morgan-000001")
    elif unsafe == "missing-saved":
        (tmp_path / "output/ingestion/morgan/000001.json").unlink()
    elif unsafe == "mismatched":
        adapter.read_document = lambda *_a, **_kw: {"date": "2025-01-01", "content": "different"}
    else:
        runner.save(tmp_path / "output/checkpoints/morgan.json", {})
    with pytest.raises(ValueError, match="ingestion/morgan/00000"):
        execute(tmp_path, "ingestion", adapter, second)
    assert adapter.calls == 1 and adapter.deleted == []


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


@pytest.mark.parametrize("marker", [True, False])
def test_legacy_reply_can_be_validated_without_inventing_a_ledger(tmp_path, marker):
    adapter = Adapter()
    expected = execute(tmp_path, "tests", adapter)
    path = tmp_path / "output/tests/morgan/001.json"
    path.unlink()
    (tmp_path / "interactions.jsonl").unlink()
    if marker:
        runner.save(path.with_suffix(".inflight"), {"source_sha256": runner.digest(SPEC)})
    controller = runner.Runner(RELEASE, tmp_path / "output", adapter, identity={})
    with mb_run.observe_runner(runner, tmp_path):
        actual = controller._execute("tests", "morgan", SPEC)
    assert actual == expected and adapter.calls == 1
    assert not path.with_suffix(".inflight").exists()
    assert not audit(tmp_path, "dolphinbench", [])
