# LongMemEval-V2

MemoryBench registers a Supermemory Cloud backend with the [authors’ Python harness](https://github.com/xiaowu0162/LongMemEval-V2/tree/2cc8c540bdb87fe6761629b585e727e1c4704520). The harness selects the history for each question, constructs the reader prompt (including question screenshots), applies the Qwen token budget, times retrieval, calls the reader, and scores each answer with the released evaluator. The [dataset](https://huggingface.co/datasets/xiaowu0162/longmemeval-v2/tree/f152293e235517d504809563c833d7190b8c713b) and harness are pinned.

The backend indexes trajectory goals, outcomes, actions, URLs, thoughts and accessibility trees as text. It searches by question text and returns up to ten ranked hybrid search results. Trajectory screenshots are excluded from the index. A new backend instance gets a fresh Cloud namespace. The upstream harness shares it across questions with one common ordered history and builds independent instances for questions with different histories. Per-question output records the namespace, the number of ready documents and the evidence the reader actually received.

## Smoke on a hosted runner

Select **Run Cloud Benchmark → longmemeval-v2-smoke** in GitHub Actions and leave the other inputs at their defaults. The job runs on GitHub-hosted Linux with live Supermemory Cloud and OpenAI calls. It selects two web questions (multiple choice and an image question with an LLM grader) and only the first trajectory from their small-tier history. The smoke uses GPT-4.1 for reading and GPT-5.2 at medium reasoning for LLM grading. The uploaded metrics measure pipeline execution on reduced evidence and are unsuitable for leaderboard comparisons.

## Run with the published reader

Install `uv` and Git. Set `SUPERMEMORY_API_KEY` for Cloud and `OPENAI_API_KEY` for the official judge. Point `READER_BASE_URL` at an OpenAI-compatible Qwen/Qwen3.5-9B server and set `LME_READER_API_KEY` if it needs authentication. Set `READER_MODEL` if your endpoint uses a different model identifier. The first run downloads the pinned trajectory JSONL (1.2 GB), question images and the Qwen processor. It does not download model weights.

```sh
bun run longmemeval-v2 --domain web --tier small --limit 2 --output data/runs/v2-web-2
```

`--limit` keeps the complete released history for each selected question. Only `--smoke` shortens histories. Choose `--tier small|medium` and `--domain web|enterprise`. Use `--all` explicitly for a complete domain. Each invocation needs a new output directory. Large runs may ingest many independent histories and incur substantial Cloud usage.

The output includes `scope.json`, the selected question and history IDs, and upstream `per_question.jsonl` and `aggregated_metrics.json`. The official [leaderboard tools](https://github.com/xiaowu0162/LongMemEval-V2/tree/2cc8c540bdb87fe6761629b585e727e1c4704520/leaderboard) combine complete matching domain runs.
