"""Keeps a `runs/` directory and the run store identical, in both directions.

The container's disk is discarded whenever the container stops, so everything a
run writes is copied to the store while it runs and copied back when a new
container starts. Two rules make the copy safe to resume from:

* A run's `ledger.jsonl` only ever grows. It is stored as consecutive parts
  (`ledger.jsonl.parts/<start offset>`), each ending on a line boundary, and
  only the new bytes are sent each time. Joining the parts in order gives the
  file back byte for byte.
* Every other file refers to ledger records by number. A file is stored only
  after the ledger bytes written before it was read have been stored, so the
  store never holds a trace that points at a ledger record it does not have.

Nothing is ever deleted from the store.
"""

from __future__ import annotations

import os
import threading
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from store import Store

LEDGER = "ledger.jsonl"
PARTS_SUFFIX = ".parts/"
PART_MAX = 8 * 1024 * 1024
BATCH_FILES = 200
SKIP_DIRS = {"report"}  # rebuilt from the other files by `smevals report`


class Syncer:
    def __init__(self, store: Store, root: Path, prefix: str = "runs/", log: Callable[[str], None] = print):
        self.store = store
        self.root = Path(root)
        self.prefix = prefix
        self.log = log
        self._sent: dict[str, tuple[int, int]] = {}  # relative path -> (mtime_ns, size) last stored
        self._ledger_sent: dict[str, int] = {}  # relative path of a ledger -> bytes stored
        self._lock = threading.Lock()

    # ------------------------------------------------------------------ helpers
    def _scan(self, only: str | None = None) -> tuple[list[str], list[str]]:
        files: list[str] = []
        ledgers: list[str] = []
        base = self.root / only if only else self.root
        if not base.exists():
            return files, ledgers
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
            for name in filenames:
                if name.endswith(".tmp"):
                    continue
                rel = (Path(dirpath) / name).relative_to(self.root).as_posix()
                (ledgers if name == LEDGER else files).append(rel)
        return sorted(files), sorted(ledgers)

    def _push_ledger(self, rel: str) -> int:
        path = self.root / rel
        try:
            size = path.stat().st_size
        except FileNotFoundError:
            return 0
        start = self._ledger_sent.get(rel, 0)
        if size <= start:
            return 0
        with open(path, "rb") as f:
            f.seek(start)
            data = f.read(size - start)
        cut = data.rfind(b"\n") + 1  # never store half a record
        data = data[:cut]
        sent = 0
        while sent < len(data):
            chunk = data[sent:sent + PART_MAX]
            self.store.put(f"{self.prefix}{rel}{PARTS_SUFFIX}{start + sent:016d}", chunk)
            sent += len(chunk)
            self._ledger_sent[rel] = start + sent
        return sent

    # --------------------------------------------------------------------- push
    def cycle(self, only: str | None = None) -> dict:
        """Store everything that changed since the last cycle. Safe to call from several threads."""
        with self._lock:
            files, ledgers = self._scan(only)
            changed = []
            for rel in files:
                try:
                    st = (self.root / rel).stat()
                except FileNotFoundError:
                    continue
                if self._sent.get(rel) != (st.st_mtime_ns, st.st_size):
                    changed.append(rel)
            stored = 0
            ledger_bytes = 0
            for i in range(0, len(changed), BATCH_FILES):
                blobs: list[tuple[str, tuple[int, int], bytes]] = []
                for rel in changed[i:i + BATCH_FILES]:
                    path = self.root / rel
                    try:
                        st = path.stat()
                        data = path.read_bytes()
                        if path.stat().st_mtime_ns != st.st_mtime_ns:
                            continue  # rewritten while being read; the next cycle takes it
                    except FileNotFoundError:
                        continue
                    blobs.append((rel, (st.st_mtime_ns, st.st_size), data))
                # Ledger first: these files were read before this point, so every record they cite is in it.
                for run_dir in sorted({b[0].split("/", 1)[0] for b in blobs}):
                    ledger_bytes += self._push_ledger(f"{run_dir}/{LEDGER}")
                with ThreadPoolExecutor(max_workers=8) as pool:
                    list(pool.map(lambda b: self.store.put(self.prefix + b[0], b[2]), blobs))
                for rel, sig, _ in blobs:
                    self._sent[rel] = sig
                stored += len(blobs)
            for rel in ledgers:
                ledger_bytes += self._push_ledger(rel)
            return {"files_stored": stored, "ledger_bytes_stored": ledger_bytes}

    # ------------------------------------------------------------------ restore
    def remote_listing(self, only: str | None = None) -> tuple[dict[str, int], dict[str, list[tuple[int, int, str]]]]:
        """(plain files: rel -> size, ledgers: rel -> [(start, size, key)]) currently in the store."""
        plain: dict[str, int] = {}
        parts: dict[str, list[tuple[int, int, str]]] = {}
        for obj in self.store.list(self.prefix + (only or "")):
            rel = obj["key"][len(self.prefix):]
            if PARTS_SUFFIX in rel:
                ledger_rel, start = rel.split(PARTS_SUFFIX, 1)
                parts.setdefault(ledger_rel, []).append((int(start), obj["size"], obj["key"]))
            else:
                plain[rel] = obj["size"]
        return plain, parts

    def restore(self, only: str | None = None) -> dict:
        """Copy the store's contents (optionally one run directory) into `root`."""
        with self._lock:
            plain, parts = self.remote_listing(only)

            def fetch(rel: str) -> None:
                path = self.root / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                tmp = path.with_name(path.name + ".tmp")
                tmp.write_bytes(self.store.get(self.prefix + rel))
                os.replace(tmp, path)
                st = path.stat()
                self._sent[rel] = (st.st_mtime_ns, st.st_size)

            with ThreadPoolExecutor(max_workers=16) as pool:
                list(pool.map(fetch, sorted(plain)))
            ledger_bytes = 0
            for rel, items in sorted(parts.items()):
                path = self.root / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                tmp = path.with_name(path.name + ".tmp")
                offset = 0
                with open(tmp, "wb") as out:
                    for start, _size, key in sorted(items):
                        if start != offset:  # a part is missing; keep the intact beginning and say so
                            self.log(f"restore: {rel} has a gap at byte {offset}; later parts ignored")
                            break
                        data = self.store.get(key)
                        out.write(data)
                        offset += len(data)
                os.replace(tmp, path)
                self._ledger_sent[rel] = offset
                ledger_bytes += offset
            return {"files": len(plain), "ledgers": len(parts), "ledger_bytes": ledger_bytes}
