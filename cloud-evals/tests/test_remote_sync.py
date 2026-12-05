"""The copy between a runs/ directory and the remote run store (deploy/runner/sync.py), tested offline."""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy" / "runner"))
from sync import Syncer


class MemoryStore:
    def __init__(self):
        self.objects: dict[str, bytes] = {}
        self.order: list[str] = []

    def put(self, key, data):
        self.objects[key] = bytes(data)
        self.order.append(key)

    def get(self, key):
        return self.objects[key]

    def list(self, prefix):
        return [{"key": k, "size": len(v)} for k, v in sorted(self.objects.items()) if k.startswith(prefix)]


def test_round_trip_restores_every_file_and_the_ledger_byte_for_byte(tmp_path):
    src, dst, store = tmp_path / "a", tmp_path / "b", MemoryStore()
    (src / "r1" / "questions").mkdir(parents=True)
    (src / "r1" / "ledger.jsonl").write_bytes(b'{"seq":1}\n{"seq":2}\n')
    (src / "r1" / "questions" / "q1.json").write_text('{"status":"judged"}')
    (src / "r1" / "report").mkdir()
    (src / "r1" / "report" / "index.html").write_text("derived; not stored")
    up = Syncer(store, src, log=lambda m: None)
    assert up.cycle() == {"files_stored": 1, "ledger_bytes_stored": 20}
    assert up.cycle() == {"files_stored": 0, "ledger_bytes_stored": 0}  # nothing changed, nothing sent
    with open(src / "r1" / "ledger.jsonl", "ab") as f:
        f.write(b'{"seq":3}\n')
    assert up.cycle()["ledger_bytes_stored"] == 10  # only the new bytes
    Syncer(store, dst, log=lambda m: None).restore()
    assert (dst / "r1" / "ledger.jsonl").read_bytes() == (src / "r1" / "ledger.jsonl").read_bytes()
    assert (dst / "r1" / "questions" / "q1.json").read_text() == '{"status":"judged"}'
    assert not (dst / "r1" / "report").exists()


def test_half_written_ledger_record_is_not_stored(tmp_path):
    store = MemoryStore()
    (tmp_path / "r1").mkdir()
    (tmp_path / "r1" / "ledger.jsonl").write_bytes(b'{"seq":1}\n{"seq":2, "half')
    up = Syncer(store, tmp_path, log=lambda m: None)
    up.cycle()
    assert b"".join(v for k, v in sorted(store.objects.items()) if ".parts/" in k) == b'{"seq":1}\n'
    with open(tmp_path / "r1" / "ledger.jsonl", "ab") as f:
        f.write(b'": true}\n')
    up.cycle()
    assert b"".join(v for k, v in sorted(store.objects.items()) if ".parts/" in k) == b'{"seq":1}\n{"seq":2, "half": true}\n'


def test_a_trace_is_stored_only_after_the_ledger_it_cites(tmp_path):
    store = MemoryStore()
    (tmp_path / "r1" / "questions").mkdir(parents=True)
    (tmp_path / "r1" / "ledger.jsonl").write_bytes(b'{"seq":1}\n')
    (tmp_path / "r1" / "questions" / "q1.json").write_text('{"ledger_seq":1}')
    Syncer(store, tmp_path, log=lambda m: None).cycle()
    ledger_at = next(i for i, k in enumerate(store.order) if ".parts/" in k)
    trace_at = store.order.index("runs/r1/questions/q1.json")
    assert ledger_at < trace_at


def test_a_missing_ledger_part_keeps_only_the_intact_beginning(tmp_path):
    store = MemoryStore()
    store.put("runs/r1/ledger.jsonl.parts/0000000000000000", b'{"seq":1}\n')
    store.put("runs/r1/ledger.jsonl.parts/0000000000000020", b'{"seq":3}\n')  # bytes 10-19 are missing
    notes: list[str] = []
    Syncer(store, tmp_path, log=notes.append).restore()
    assert (tmp_path / "r1" / "ledger.jsonl").read_bytes() == b'{"seq":1}\n'
    assert notes and "gap" in notes[0]
