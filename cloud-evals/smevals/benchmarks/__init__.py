"""Benchmark adapters. Each one documents, at the top of its module, what the
official protocol fixes and what it leaves free."""

from __future__ import annotations

import importlib

# name -> (module, class). Imported lazily so one adapter's dependencies are not needed to run another.
REGISTRY = {
    "longmemeval_s": ("smevals.benchmarks.longmemeval", "LongMemEvalS"),
    "locomo": ("smevals.benchmarks.locomo", "LoCoMo"),
    "beam": ("smevals.benchmarks.beam", "Beam"),
    "atm_bench": ("smevals.benchmarks.atm", "AtmBench"),
}


def get(name: str):
    if name not in REGISTRY:
        raise KeyError(f"unknown benchmark {name!r}; known: {sorted(REGISTRY)}")
    module, cls = REGISTRY[name]
    return getattr(importlib.import_module(module), cls)
