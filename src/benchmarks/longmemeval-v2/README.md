# LongMemEval-V2

MemoryBench registers a Supermemory Cloud backend (`cloud_memory.py`) with the [authors' Python harness](https://github.com/xiaowu0162/LongMemEval-V2/tree/2cc8c540bdb87fe6761629b585e727e1c4704520). The harness selects the history for each question, constructs the reader prompt (including question screenshots), applies the Qwen token budget, times retrieval, calls the reader, and scores each answer with the released evaluator. The [dataset](https://huggingface.co/datasets/xiaowu0162/longmemeval-v2/tree/f152293e235517d504809563c833d7190b8c713b) and harness are pinned.

The backend indexes trajectory goals, outcomes, actions, URLs, thoughts, and accessibility trees as text, searches by question text, and returns ranked hybrid search results (`--search-limit`, default `10`; `--include-related` optional). Trajectory screenshots are excluded from the index. Each backend instance gets a fresh Cloud namespace; the upstream harness shares it across questions with a common ordered history and builds independent instances for questions with different histories. Transient `408`/`429`/`5xx` and transport errors are retried with `Retry-After` / exponential backoff.

Each chunk has a stable ID within its history. The reader receives linked memories when you enable `--include-related`. Direct OpenAI readers use `max_completion_tokens`. GPT-5 and o-series readers use their default sampling settings. Any empty reader response fails the run, including full runs.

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

`--limit` keeps the complete released history for each selected question. Only `--smoke` shortens histories (1 trajectory per question, 2 questions: multiple choice + image QA). Use `--all` explicitly for a complete domain. Each invocation writes `scope.json`, `runtime_inputs/`, `per_question.jsonl`, and `aggregated_metrics.json`.
