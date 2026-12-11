"""The benchmarks this runner knows. Each adapter is `src/benchmarks/<folder>/adapter.py` and documents, at the top
of its module, what the official protocol fixes and what it leaves free; `PROTOCOL.md` beside it has the detail."""

from __future__ import annotations

import importlib
import sys

from .official import SRC

# The name a run config gives in [run].benchmark -> (folder under src/benchmarks, class in its adapter.py).
# Imported lazily so one adapter's dependencies are not needed to run another.
REGISTRY = {
    "longmemeval_s": ("longmemeval", "LongMemEvalS"),
    "locomo": ("locomo", "LoCoMo"),
    "beam": ("beam", "Beam"),
    "atm_bench": ("atmbench", "ATMBench"),
}


def adapter_module(folder: str):
    """`benchmarks.<folder>.adapter`, importable because src/ is on the path."""
    if str(SRC) not in sys.path:
        sys.path.insert(0, str(SRC))
    return importlib.import_module(f"benchmarks.{folder}.adapter")


def get(name: str):
    if name not in REGISTRY:
        raise KeyError(f"unknown benchmark {name!r}; known: {sorted(REGISTRY)}")
    folder, cls = REGISTRY[name]
    return getattr(adapter_module(folder), cls)


def adapter_files() -> list:
    paths = [SRC / "benchmarks" / folder / "adapter.py" for folder, _ in REGISTRY.values()]
    return [p for p in paths if p.exists()]
