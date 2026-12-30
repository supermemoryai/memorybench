"""Append-only, hash-chained record of every external call a run makes.

Every HTTP attempt (to Supermemory or to a model provider) becomes one JSON line.
Each line carries the hash of the line before it, so removing, reordering or
editing a record after the fact breaks the chain and `verify_chain` reports it.
That is true for everything except the tail: dropping the final records leaves
every surviving link genuine, so a truncated chain still verifies. `verify_run`
catches that separately by comparing the chain head and record count that the run
recorded in `scores.json` and `freeze.json` against the ledger.
A line that is not a JSON object is reported as a failed check, not raised.
The ledger is the primary evidence for a run; per-question trace files are views
built on top of it and always cite ledger sequence numbers.
"""

from __future__ import annotations

import hashlib
import json
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

GENESIS = "0" * 64


def canonical(obj: Any) -> str:
    """Stable JSON form used for hashing: sorted keys, no extra whitespace."""
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def _record_hash(prev: str, body: dict) -> str:
    return sha256_text(prev + canonical(body))


class Ledger:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._seq = 0
        self._head = GENESIS
        if self.path.exists() and self.path.stat().st_size > 0:
            last = _last_line(self.path)
            rec = json.loads(last)
            self._seq = rec["seq"]
            self._head = rec["hash"]
        self._fh = open(self.path, "a", encoding="utf-8")  # noqa: SIM115 - held for the run, closed by close()

    @property
    def head(self) -> str:
        return self._head

    @property
    def seq(self) -> int:
        return self._seq

    def append(self, record: dict) -> int:
        """Write one record and return its sequence number."""
        with self._lock:
            self._seq += 1
            body = {"seq": self._seq, "ts": _now_iso(), "prev": self._head, **record}
            body["hash"] = _record_hash(self._head, body)
            self._fh.write(json.dumps(body, ensure_ascii=False) + "\n")
            self._fh.flush()
            self._head = body["hash"]
            return self._seq

    def close(self) -> None:
        with self._lock:
            self._fh.close()


def read_ledger(path: Path) -> Iterator[dict]:
    with open(path, encoding="utf-8") as f:
        for line in f:
            if line.strip():
                yield json.loads(line)


def verify_chain(path: Path, *, on_record: Callable[[dict], None] | None = None) -> dict:
    """Recompute the hash chain. Returns {ok, records, head, error?}.

    A record that cannot be read, and a record that breaks the chain, are both
    reported through `error` rather than raised: the caller is asking whether the
    ledger is intact, so a corrupt file is an answer, not an exception.
    """
    prev = GENESIS
    n = 0
    try:
        with open(path, encoding="utf-8") as f:
            for line_no, line in enumerate(f, start=1):
                if not line.strip():
                    continue
                try:
                    rec = json.loads(line)
                except ValueError as exc:
                    return {"ok": False, "records": n, "head": prev,
                            "error": f"line {line_no} is not valid JSON ({exc})"}
                if not isinstance(rec, dict):
                    return {"ok": False, "records": n, "head": prev,
                            "error": f"line {line_no} holds a {type(rec).__name__}, not a record"}
                n += 1
                claimed = rec.get("hash")
                body = {k: v for k, v in rec.items() if k != "hash"}
                if rec.get("seq") != n:
                    return {"ok": False, "records": n, "head": prev, "error": f"sequence gap at line {n} (seq={rec.get('seq')})"}
                if rec.get("prev") != prev:
                    return {"ok": False, "records": n, "head": prev, "error": f"broken link at seq {n}"}
                if _record_hash(prev, body) != claimed:
                    return {"ok": False, "records": n, "head": prev, "error": f"content hash mismatch at seq {n}"}
                prev = claimed
                if on_record:
                    on_record(rec)
    except OSError as exc:
        return {"ok": False, "records": n, "head": prev, "error": f"cannot read the ledger: {exc}"}
    return {"ok": True, "records": n, "head": prev}


def _now_iso() -> str:
    t = time.time()
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t)) + f".{int((t % 1) * 1000):03d}Z"


def _last_line(path: Path) -> str:
    with open(path, "rb") as f:
        f.seek(0, 2)
        end = f.tell()
        size = min(end, 1 << 16)
        while True:
            f.seek(end - size)
            data = f.read(size)
            lines = [ln for ln in data.split(b"\n") if ln.strip()]
            # The first fragment may be a partial line unless we read from the start of the file.
            if len(lines) >= 2 or size == end:
                return lines[-1].decode("utf-8")
            size = min(end, size * 4)
