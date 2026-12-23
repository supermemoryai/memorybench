# MemoryBench Cloud Runner

This optional template runs in your own Cloudflare account. Select `supermemory` or `lexical` for the shared Python pipeline. The standalone LongMemEval-V2 driver currently supports Supermemory. The lexical baseline still calls the configured reader and judge.

Run long benchmarks (**BEAM 100K/500K/1M/10M**, **LongMemEval-S**, **LongMemEval-V2**, **LoCoMo**, **ATM-Bench**) on Cloudflare Containers with automatic R2 checkpoints, verification, and HTML reports — no laptop or personal Cloudflare login required.

```text
GitHub Actions (workflow_dispatch) or curl
        │  POST /runs  (Bearer RUNNER_AUTH_TOKEN)
        ▼
Cloudflare Worker  (memorybench-runner)
        │  1 Durable Object + 1 Container per runId
        ▼
Cloudflare Container  (standard-2: 1 vCPU, 6 GiB RAM, 12 GB disk)
   1. Restore data/runs/<runId>/ from R2 (unless force=true)
   2. Fetch SHA-256-pinned datasets (tier-scoped for BEAM)
   3. Execute Python runner; sync changed files & chunked ledger.jsonl to R2 every 30s
   4. Run Python protocol verify, audit, and report
        │
        ▼
Cloudflare R2  (memorybench-runs / runs/<runId>/)
```

---

## 1. Start a Run

### Option A: GitHub Actions UI

1. Go to **Actions → Run Cloud Benchmark → Run workflow**.
2. Choose `stage` (`prod` or `staging`), `benchmark`, `provider` (`supermemory`), and `preset` (or `config`).
3. Leave `wait` as `false` for anything longer than ~45 minutes (the Actions job times out at 60 minutes, while the container keeps running on Cloudflare).
4. Open the workflow summary to grab the generated `run_id` and status/logs/report URLs.

### Option B: GitHub CLI

```bash
# BEAM (pass one tier per run: beam100k, beam500k, beam1m, or beam10m)
gh workflow run benchmark-run.yml \
  -f stage=prod \
  -f benchmark=beam \
  -f provider=supermemory \
  -f preset=beam100k \
  -f run_id=beam100k-sm-1

# LongMemEval-S
gh workflow run benchmark-run.yml \
  -f stage=prod \
  -f benchmark=longmemeval \
  -f provider=supermemory \
  -f preset=published \
  -f run_id=longmemeval-sm-1

# LongMemEval-V2 (2-question smoke test)
gh workflow run benchmark-run.yml \
  -f stage=prod \
  -f benchmark=longmemeval-v2 \
  -f provider=supermemory \
  -f preset=smoke \
  -f answering_model=gpt-4.1 \
  -f judge_model=gpt-5.2 \
  -f benchmark_config='{"domain":"web","tier":"small"}' \
  -f wait=true \
  -f run_id=lmev2-smoke-1

# LoCoMo (short smoke test)
gh workflow run benchmark-run.yml \
  -f stage=prod \
  -f benchmark=locomo \
  -f provider=supermemory \
  -f preset=published \
  -f limit=5 \
  -f wait=true \
  -f run_id=locomo-smoke-1
```

### Resuming or restarting a run

- **Resume:** Re-run with the exact same `run_id` and `force=false`. The container pulls its last R2 checkpoint (including chunked `ledger.jsonl` segments) and continues where it left off.
- **Storage reads** get up to four attempts for timeouts, dropped connections, rate limits and server errors. The runner retries only the affected list, file or ledger part. If recovery still fails, the checkpoint stays in storage. Fix missing files or access errors before resuming.
- **LongMemEval-V2** reuses each saved history, prompt, answer and judgment. A cold restart can repeat work since the last successful sync. See [V2 recovery](../src/benchmarks/longmemeval-v2/README.md#resume-an-interrupted-run).
- **Restart from scratch** with `force=true` after the active run ends. The worker assigns fresh storage and namespaces. The same run ID and report URLs now refer to the new attempt.
- **Automatic recovery:** If Cloudflare recycles the container mid-run, the Worker's 60-second heartbeat boots a fresh container and resumes from R2 automatically until five launches pass without a new ingestion, freeze or question checkpoint. The default total limit is 50 launches. Python errors and failed protocol checks stop the run immediately.

---

## 2. Monitor Progress & Cancel a Run

Use `curl` against the Worker URL (`MEMORYBENCH_RUNNER_URL` in GitHub Actions variables) with `RUNNER_AUTH_TOKEN`:

```bash
export RUNNER_URL="https://memorybench-runner.dhravya.workers.dev"
export RUNNER_AUTH_TOKEN="<team bearer token>"

# List all runs in R2
curl -sS "$RUNNER_URL/runs" \
  -H "Authorization: Bearer $RUNNER_AUTH_TOKEN"

# Check live status, sync time, score summary, and last 200 log lines
curl -sS "$RUNNER_URL/runs/<runId>" \
  -H "Authorization: Bearer $RUNNER_AUTH_TOKEN"

# Stream the full synced runner.log (updated every 30s)
curl -sS "$RUNNER_URL/runs/<runId>/logs" \
  -H "Authorization: Bearer $RUNNER_AUTH_TOKEN"

# Cancel a running job (sends SIGTERM, flushes R2, stops container)
curl -sS -X POST "$RUNNER_URL/runs/<runId>/cancel" \
  -H "Authorization: Bearer $RUNNER_AUTH_TOKEN"
```

**Run statuses:** `starting` → `fetching` → `running` → `verifying` → `completed` (or `failed` / `cancelled`).

> **Note on BEAM ETAs:** Early BEAM evaluation ETAs can look longer than actual runtime because `event_ordering` questions run first and have longer serial alignment chains.

---

## 3. Where Results Live

The worker keeps the current run record under `runs/<runId>/record.json`. Forced restarts store artifacts under `reruns/<runId>/<generation>/`. Original runs use the retained R2 bucket (`memorybench-runs` in prod, `memorybench-runs-staging` in staging) under `runs/<runId>/`:

| Path | What it holds |
|---|---|
| `report/index.html` | Standalone HTML protocol report |
| `scores.json` / `aggregated_metrics.json` | Official scores and summary |
| `verification.json` | Output of `memorybench verify`, `audit`, and `report` |
| `manifest.json` | Pinned dataset commits, config hash, deviations, and git SHA |
| `plan.json` | Frozen document and question list |
| `freeze.json` | Ledger sequence proving ingest finished before search |
| `ingest/<container>.json` | Per-conversation ingested doc IDs and timestamps |
| `v2_state/` | LongMemEval-V2 history progress, prompts, answers and results |
| `questions/<qid>.json` | Per-question retrieval, reader answer, and judge score |
| `ledger.jsonl` (or `ledger.jsonl.chunks/*`) | Append-only hash-chained log of every HTTP call (automatically chunked under Cloudflare's 100 MiB upload cap for BEAM 10M) |
| `official/` | Export formatted for upstream evaluation scripts |
| `runner.log`, `record.json`, `status.json` | Cloud runner logs and metadata |

Fetch individual files through the Worker (requires Bearer token while `PUBLIC_REPORTS=false`):

```bash
curl -sS "$RUNNER_URL/reports/<runId>/scores.json" \
  -H "Authorization: Bearer $RUNNER_AUTH_TOKEN"

curl -sS "$RUNNER_URL/reports/<runId>/report/index.html" \
  -H "Authorization: Bearer $RUNNER_AUTH_TOKEN" -o report.html
```

---

## 4. Security & Cost Guardrails

- **GitHub Actions:** `benchmark-run.yml` only triggers on `workflow_dispatch` (restricted to collaborators with Write access). PR CI (`ci.yml`) has no Cloudflare, Supermemory, or LLM secrets.
- **Worker authentication:** All `/runs*` and `/reports*` routes require `Authorization: Bearer <RUNNER_AUTH_TOKEN>` (checked before touching R2 or Containers). `/internal/runs/*` requires an Alchemy-generated 32-byte `INTERNAL_SECRET`. Only `GET /health` is public and returns static JSON without waking containers or hitting R2.
- **Compute caps & auto-sleep:** Containers are capped at `MEMORYBENCH_MAX_INSTANCES=10` and scale to zero 15 minutes after finishing (`sleepAfter = "15m"`). A `standard-2` container costs roughly **$0.07–$0.13/hour** on Cloudflare; almost all spend is Supermemory/LLM API usage.
- **Keep `PUBLIC_REPORTS=false`** unless `/reports/:runId/*` is restricted to the `report/` subpath.

---

## 5. Deploying & Repo Configuration

Run **Cloud Runner Deploy** manually in your own repository for `prod` or `staging`. Configure the URL and credentials below before launching a benchmark. Pushes never create or replace a deployment.

**Required GitHub Secrets** (`Settings → Secrets and variables → Actions → Secrets`):
- `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`
- `RUNNER_AUTH_TOKEN`
- Provider / LLM keys: `SUPERMEMORY_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` (optional: `GOOGLE_API_KEY`, `OPENROUTER_API_KEY`)

**GitHub Variables** (`Settings → Secrets and variables → Actions → Variables`):
- `MEMORYBENCH_RUNNER_URL` — Deployed prod Worker URL
- `MEMORYBENCH_STAGING_RUNNER_URL` — Optional staging Worker URL
- Optional: `MEMORYBENCH_DOMAIN`, `MEMORYBENCH_R2_BUCKET` (default `memorybench-runs`), `MEMORYBENCH_CONTAINER_INSTANCE_TYPE` (default `standard-2`), `MEMORYBENCH_MAX_INSTANCES` (default `10`), `PUBLIC_REPORTS` (default `false`)
