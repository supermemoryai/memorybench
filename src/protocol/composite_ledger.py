"""File inventory sealed after scoring, separate from the live interaction chain.

A driver calls seal only after the authors' scorer completes. An exporter can validate
the resulting evidence but never creates a missing ledger from old, unverified output.
"""

from __future__ import annotations

import os
from pathlib import Path
from tempfile import TemporaryDirectory

from .ledger import Ledger, read_ledger, sha256_file, verify_chain

V2_CODE = "2cc8c540bdb87fe6761629b585e727e1c4704520"
V2_DATA = "f152293e235517d504809563c833d7190b8c713b"
DOLPHIN_CODE = "81cb6f8405b40a9e76089cef650806a80af06ea2"
PINS = {"longmemeval-v2": V2_CODE, "dolphinbench": DOLPHIN_CODE}
PATTERNS = {
    "longmemeval-v2": ("scope.json", "run_args.json", "runtime_inputs/*.json", "prompt_rows.jsonl",
                       "per_question.jsonl", "aggregated_metrics.json", "scores.json"),
    "dolphinbench": ("provenance.json", "pilot.json", "retest.json", "output/run.json", "output/eval_cases.json",
                     "output/checkpoints/*.json", "output/tests/*/*.json", "output/grades/*/*.json",
                     "output/costs/*.json", "output/memorybench/ledger/*.jsonl", "output/ingestion/*/*.json"),
}


def _inventory(directory: Path, kind: str):
    for pattern in ("interactions.jsonl", *PATTERNS[kind]):
        for path in sorted(directory.glob(pattern)):
            if not path.resolve().is_relative_to(directory.resolve()):
                raise ValueError("upstream artifact outside run directory")
            yield path.relative_to(directory).as_posix(), sha256_file(path)


def seal(directory: Path, kind: str, revision: str) -> None:
    if PINS[kind] != revision:
        raise ValueError("unexpected upstream revision")
    with TemporaryDirectory(dir=directory) as tmp:
        path = Path(tmp) / "artifacts.jsonl"
        ledger = Ledger(path)
        try:
            ledger.append({"driver": kind, "revision": revision})
            for name, digest in _inventory(directory, kind):
                ledger.append({"artifact": name, "sha256": digest})
        finally:
            ledger.close()
        os.replace(path, directory / path.name)


def verify(directory: Path) -> tuple[str, dict]:
    path = directory / "artifacts.jsonl"
    if not path.is_file():
        raise ValueError("missing upstream completion ledger")
    chain = verify_chain(path)
    if not chain["ok"] or chain["records"] < 2:
        raise ValueError("upstream completion ledger is incomplete or damaged")
    records = read_ledger(path)
    first = next(records)
    kind = first["driver"]
    if first["revision"] != PINS[kind]:
        raise ValueError("unexpected upstream revision")
    if list(_inventory(directory, kind)) != [(r["artifact"], r["sha256"]) for r in records]:
        raise ValueError("upstream artifacts changed after scoring")
    return kind, chain
