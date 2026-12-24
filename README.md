# MemoryBench

**OpenBench for memory benchmarks** — a reproducible, auditable evaluation harness for AI memory systems.

MemoryBench runs published memory benchmarks against their **authors' own datasets, prompts, and Python evaluators** at SHA-256-pinned commits, logs every HTTP call to a hash-chained ledger, and lets anyone independently verify, audit, and inspect every question in a finished run.

Choose Supermemory, the included lexical baseline or [an installed memory provider](src/protocol/providers/README.md). The same pipeline verifies each provider’s calls. The two standalone upstream drivers use their own memory integration and artifact ledgers.

## Supported Benchmarks

| Benchmark | Command | Scale / Questions | Evaluator |
|---|---|---|---|
| **BEAM** (`100K`, `500K`, `1M`, `10M`) | `memorybench run -b beam --preset beam100k` | 400 / 700 / 700 / 200 questions across 10 abilities | Upstream Python (`mohammadtavakoli78/BEAM`) |
| **LongMemEval-S** | `memorybench run -b longmemeval --preset published` | 500 questions | Upstream Python (`xiaowu0162/LongMemEval`) |
| **LongMemEval-V2** | `memorybench longmemeval-v2 --domain web --tier small` | Web & enterprise agent trajectories + image QA | Upstream Python (`xiaowu0162/LongMemEval-V2`) |
| **LoCoMo (official F1)** | `memorybench run -b locomo --preset official-f1` | 1,986 questions (categories 1–5) | Authors’ token F1 and category 5 selection |
| **LoCoMo (community)** | `memorybench run -b locomo --preset published` | 1,540 questions (categories 1–4) | Pinned Mem0 LLM judge (Apache-2.0) |
| **ATM-Bench** | `memorybench run -b atmbench --preset published` | 1,013 questions (plus 31-question hard set) | Upstream Python (`ATM-Bench`) |
| **DolphinBench** | `memorybench dolphinbench <stage>` | 600 tests across three personas | Upstream Python (`Mem0ai/dolphinbench`) |

Every benchmark lives in [`src/benchmarks/`](src/benchmarks/README.md), one folder each.

## Quickstart

Requires Python 3.12+ (or [`uv`](https://docs.astral.sh/uv/)).

```bash
git clone https://github.com/supermemoryai/memorybench.git
cd memorybench

# Install the CLI and protocol dependencies
pip install -e .
# or: uv venv && uv pip install -e ".[dev]"

# Set API keys
export SUPERMEMORY_API_KEY="..."
export ANTHROPIC_API_KEY="..."
export OPENAI_API_KEY="..."        # or OPENROUTER_API_KEY
```

The protocol container uses Python 3.13 and `src/protocol/requirements.lock`. To use the same package versions locally, install with `pip install -c src/protocol/requirements.lock -e .`.

### List benchmarks and presets

```bash
memorybench list
```

### Fetch pinned datasets and upstream evaluators

```bash
# Fetch everything (~700 MB, SHA-256 verified)
memorybench fetch

# Or fetch just one source / BEAM tier (e.g. BEAM 100K only)
memorybench fetch --source beam_code
memorybench fetch --source beam_chats --prefix chats/100K/
```

### Run a benchmark

```bash
# Quick 5-question smoke test on BEAM 100K
memorybench run -b beam --preset beam100k -r beam100k-smoke --limit 5

# Full LongMemEval-S run
memorybench run -b longmemeval --preset published -r lme-run-1

# Run any custom TOML config
memorybench run -c src/benchmarks/locomo/configs/locomo.toml -r locomo-run-1

# LongMemEval-V2 (uses its own upstream harness via uv)
memorybench longmemeval-v2 --domain web --tier small --smoke --output data/runs/lmev2-smoke

# DolphinBench (uses its own upstream driver)
memorybench dolphinbench setup
```

To match the original staging run, use `beam10m` with `OPENAI_API_KEY` set and `OPENROUTER_API_KEY` unset. The optional `beam10m-experimental` preset was tuned on the released questions. See the [BEAM protocol](src/benchmarks/beam/PROTOCOL.md) for the differences.

Runs checkpoint continuously under `data/protocol/runs/<run-id>/` (override with `--runs-dir`). Re-running with the same `-r <run-id>` resumes cleanly from the last completed step without re-ingesting or re-answering finished questions.

### Choose a provider and export a run

```bash
memorybench run -b longmemeval -r baseline --provider lexical --limit 1
memorybench export-envelope data/protocol/runs/baseline
```

The lexical baseline keeps documents on disk and still uses the configured reader and grader. The exporter verifies the ledger, checks the audit and writes `envelope/run.json` plus `envelope/cases/<id>.json`. Set `--output` to choose another directory. A partial run checks the pipeline and carries `verification.partial`. Use full verified runs for benchmark claims.

If you replace a stage, `protocol.envelope.resolved_bricks(config, benchmark.provenance())` returns a snapshot of the dataset, provider, reader and grader identities. Use the loaded adapter and the same resolved configuration as the run. Keep the identities of the stages you retained and record each replacement explicitly. Only the verification and audit of a completed run establish its result.

LoCoMo exports keep the protocol on the task set as well as the grader. The authors’ F1 protocol includes category 5. The community `llm_judge_mem0` protocol omits it and uses a different prompt. Keep the task protocol when rescoring saved answers, even if an intermediate grader uses a rubric.

For LongMemEval-V2, pass the driver’s output directory. For DolphinBench, pass the run directory containing `provenance.json` and `output/` after grading. These drivers append request and result digests to `interactions.jsonl` during execution. The saved artifact inventory includes the final chain and upstream outputs. An interaction audit checks that chain against the actual case results. A driver with only a matching file inventory can export the run as Modded with `verification.scope = upstream_artifacts`. It cannot claim an interaction audit.

A regrade carries `stage_refs.source_attempts_run_id` and records any inherited store in `verification.ingest_from`. Only a run reading directly from a frozen store sets `stage_refs.frozen_namespace_id`. A repeated grade reuses the same evidence.


### Verify, audit, report, and compare

Every finished protocol run can be checked offline with zero API calls:

```bash
memorybench verify  data/protocol/runs/<run-id>           # check ledger hash-chain, freeze barrier, pins, and recompute scores
memorybench audit   data/protocol/runs/<run-id>           # check for answer leakage and judge prompt integrity
memorybench report  data/protocol/runs/<run-id>           # generate standalone HTML report (report/index.html)
memorybench compare data/protocol/runs/<run-a> data/protocol/runs/<run-b>
```

## Cloud Runner (Cloudflare Containers + R2)

For multi-hour benchmarks (BEAM 1M / 10M, LongMemEval-S, LongMemEval-V2) without tying up a laptop, deploy the [optional cloud template](cloud/README.md) in your own account, then trigger **Actions → Run Cloud Benchmark**. Each run executes in its own isolated Cloudflare Container, syncs incremental checkpoints and chunked `ledger.jsonl` segments to R2 every 30 seconds, auto-resumes on container recycle, and runs `verify`, `audit`, and `report` on completion.

See [`cloud/README.md`](cloud/README.md) for deployment, monitoring, resuming, and security details.

## Repository Layout

```text
src/
  protocol/           Unified Python runner: CLI, ledger, transport, verify, audit, report, compare
  benchmarks/
    beam/             BEAM (100K, 500K, 1M, 10M): pins.toml, adapter.py, configs/
    longmemeval/      LongMemEval-S: pins.toml, adapter.py, configs/
    longmemeval-v2/   LongMemEval-V2: upstream harness driver + Supermemory Cloud backend
    locomo/           LoCoMo: pins.toml, adapter.py, configs/
    atmbench/         ATM-Bench: pins.toml, adapter.py, configs/
    dolphinbench/     DolphinBench: upstream harness driver + Supermemory backend
tests/                Offline Python test suite (pytest)
cloud/                Cloudflare Worker + Container + R2 runner (Alchemy + Bun)
Dockerfile            Container image with /opt/protocol-venv and /opt/lmev2-venv
```

## Development & Tests

```bash
# Python protocol tests (offline; no API spend)
pip install -e ".[dev]"
pytest tests/

# Cloud runner tests (in cloud/)
cd cloud && bun install && bun run check-types && bun test
```

## Documentation

| Topic | Guide |
|---|---|
| Benchmarks & datasets | [`src/benchmarks/README.md`](src/benchmarks/README.md) |
| Protocol guarantees & run artifacts | [`src/protocol/README.md`](src/protocol/README.md) |
| LongMemEval-V2 runner | [`src/benchmarks/longmemeval-v2/README.md`](src/benchmarks/longmemeval-v2/README.md) |
| DolphinBench runner | [`src/benchmarks/dolphinbench/README.md`](src/benchmarks/dolphinbench/README.md) |
| Cloud runner (Cloudflare Containers + R2) | [`cloud/README.md`](cloud/README.md) |

## License

MIT. Upstream benchmark datasets and evaluation scripts are downloaded at runtime under their original licenses (recorded in each benchmark's `pins.toml`).
