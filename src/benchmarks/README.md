# Benchmarks

One folder per benchmark under `src/benchmarks/`. Every benchmark runs the **authors' own Python evaluation code** at a pinned commit rather than a re-implemented port.

## Catalog

| Benchmark | Folder | Runner | Pinned Source | Questions / Scale |
|---|---|---|---|---|
| **BEAM** | `beam/` | Protocol (`memorybench run -b beam`) | `beam/pins.toml` (`mohammadtavakoli78/BEAM`) | 100K (400), 500K (700), 1M (700), 10M (200) across 10 abilities |
| **LongMemEval-S** | `longmemeval/` | Protocol (`memorybench run -b longmemeval`) | `longmemeval/pins.toml` (`xiaowu0162/LongMemEval`) | 500 questions across 6 categories |
| **LoCoMo** | `locomo/` | Protocol (`memorybench run -b locomo`) | `locomo/pins.toml` (`snap-research/locomo` + Mem0 judge) | 1,540 questions (categories 1–4; adversarial excluded from headline) |
| **ATM-Bench** | `atmbench/` | Protocol (`memorybench run -b atmbench`) | `atmbench/pins.toml` (`ATM-Bench`) | 1,013 questions (plus 31-question `hard` set) |
| **LongMemEval-V2** | `longmemeval-v2/` | Upstream harness (`memorybench longmemeval-v2`) | `xiaowu0162/LongMemEval-V2` + HF `longmemeval-v2` | Web & enterprise agent trajectories + image QA (`small` / `medium`) |
| **DolphinBench** | `dolphinbench/` | Upstream driver (`memorybench dolphinbench`) | `Mem0ai/dolphinbench` | 600 tests across 10 personas |

## Protocol Benchmark Layout

Each protocol benchmark folder (`beam/`, `longmemeval/`, `locomo/`, `atmbench/`) contains:

- `adapter.py` — loads the pinned dataset, formats documents/sessions for ingestion, builds the reader prompt, and delegates grading + aggregation directly to the pinned upstream Python evaluators.
- `pins.toml` — every upstream file the adapter uses, pinned by commit SHA and SHA-256 hash.
- `configs/` — TOML run configs (presets) for published runs, re-judging, and templates.
- `PROTOCOL.md` — documents what the benchmark authors fix, what they leave free, and any declared deviations.

## Adding a Protocol Benchmark

1. Create `src/benchmarks/<name>/` with `pins.toml`, `adapter.py`, `configs/`, and `PROTOCOL.md`.
2. Implement the `Benchmark` interface in `adapter.py` (`load_units`, `build_reader_request`, `judge_one`, `aggregate`, plus optional `export_official` and `row_extras`).
3. Register the adapter in `src/protocol/registry.py` and add its default config in `src/protocol/cli.py`.
4. Add offline unit tests in `tests/test_<name>.py`.
