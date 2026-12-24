# LongMemEval-V2

MemoryBench registers a Supermemory Cloud backend (`cloud_memory.py`) with the [authors' Python harness](https://github.com/xiaowu0162/LongMemEval-V2/tree/2cc8c540bdb87fe6761629b585e727e1c4704520). MemoryBench checkpoints each stage and calls the authors’ functions for prompt construction (including question screenshots), Qwen token limits, retrieval timing, reader requests, evaluation and score aggregation. The [dataset](https://huggingface.co/datasets/xiaowu0162/longmemeval-v2/tree/f152293e235517d504809563c833d7190b8c713b) and harness are pinned.

The backend indexes trajectory goals, outcomes, actions, URLs, thoughts, and accessibility trees as text, searches by question text, and returns ranked hybrid search results (`--search-limit`, default `10`; `--include-related` optional). Trajectory screenshots are excluded from the index. A new run gets a fresh Cloud namespace. Questions share it if every ordered history is identical. Otherwise each question gets its own namespace. Resuming reuses the original namespaces. Transient `408`/`429`/`5xx` and transport errors are retried with `Retry-After` / exponential backoff.

Each chunk has a stable ID within its history. The reader receives linked memories when you enable `--include-related`. Direct OpenAI readers use `max_completion_tokens`. GPT-5 and o-series readers use their default sampling settings. An empty response gets one retry. If the reader still fails, the run stops before publishing scores. A nonempty answer is kept even when it scores zero.

## Resume an interrupted run

Before retrying a write with an uncertain outcome, the driver reads the document by its stable ID. It reuses an exact match, writes a missing document and stops on conflicting text, metadata or a failed read. Only a 404 counts as missing. The interaction ledger retains abandoned attempts and requires a successful retry of the same input for a complete audit.

- In Cloud, run the same workflow with the same `run_id`, settings and `force=false`.
- Locally, repeat the command with the same `--output` and add `--allow-existing`. Use a new directory to change the reader, judge, question selection or retrieval settings.
- Keep `v2_state/` with the run. It records completed trajectories, retrieved prompts, nonempty answers and judgments. A retry skips each saved step. For an interrupted Cloud upload the runner checks the same document ID, waits for queued content and verifies the original text and metadata. It only uploads missing documents. Mismatched evidence stops the run.
- For an older run, recovery imports saved prompts and nonempty results from `prompt_rows.jsonl` and `per_question.jsonl`. An older run that stopped before saving any prompts has no record of the ingestion progress.

## Run on the Cloud Runner

Trigger **Actions → Run Cloud Benchmark** with `benchmark=longmemeval-v2`, `provider=supermemory`, and `preset=smoke` (or leave `preset` empty and set `limit` / `benchmark_config`):

```bash
gh workflow run benchmark-run.yml \
  -f stage=prod \
  -f benchmark=longmemeval-v2 \
  -f provider=supermemory \
  -f preset=smoke \
  -f answering_model=gpt-4.1 \
  -f judge_model=gpt-5.2 \
  -f benchmark_config='{"domain":"web","tier":"small"}' \
  -f wait=true
```

Optional keys in `benchmark_config`: `domain` (`web` | `enterprise`), `tier` (`small` | `medium`), `smoke` (`true`), `questionTypes` (comma-separated filter), `searchLimit` (int), `includeRelated` (`true`), `pollInterval` (float seconds).

## Run Locally

Install `uv` and Git. Set `SUPERMEMORY_API_KEY` for Cloud and `OPENAI_API_KEY` for the official judge. Point `READER_BASE_URL` at an OpenAI-compatible `Qwen/Qwen3.5-9B` server (or pass `--answering-model gpt-4.1` for an OpenAI reader) and set `LME_READER_API_KEY` if your reader endpoint requires separate auth. The first run downloads the pinned trajectory JSONL (1.2 GB), question images, and the Qwen processor.

```sh
memorybench longmemeval-v2 --domain web --tier small --limit 2 --output data/runs/v2-web-2
# or directly:
uv run --script src/benchmarks/longmemeval-v2/run.py --domain web --tier small --limit 2 --output data/runs/v2-web-2
```

`--limit` keeps the complete released history for each selected question. Only `--smoke` shortens histories (1 trajectory per question, 2 questions: multiple choice + image QA). Use `--all` explicitly for a complete domain. Each run records `scope.json` and `runtime_inputs/`. Completed runs include `per_question.jsonl`, `aggregated_metrics.json` and `scores.json`.
