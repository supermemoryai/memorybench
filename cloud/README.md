# MemoryBench Cloud Runner (Alchemy + Cloudflare Containers + R2)

Reproducible cloud execution for long-running benchmarks (LongMemEval-S, LoCoMo, BEAM 100K/500K/1M, ATM-Bench) without relying on a laptop or personal Cloudflare dashboard access.

## Architecture

1. **Pinned container image** ([Dockerfile](../Dockerfile)): `oven/bun:1.3.14-slim`, frozen `bun.lock`, non-root `bun` user, git SHA stamped into `MEMORYBENCH_GIT_SHA`.
2. **One Cloudflare Container per `runId`** (`cloud/src/worker.ts`):
   - `MemoryBenchContainer` extends `@cloudflare/containers` `Container` and binds one isolated Durable Object + container instance per run ID.
   - Prevents idle sleep while active (`onActivityExpired` renews timeout during multi-hour runs; sleeps to idle once finished).
   - Scheduled `heartbeat` every 60s keeps the run alive and automatically resumes from the latest R2 checkpoint if the container is recycled (up to `maxRetries = 5`).
3. **Resumable R2 persistence** (`cloud/container/r2-sync.ts`, `cloud/container/server.ts`):
   - Restores `data/runs/<runId>/` from R2 on startup, fetches SHA-256-pinned datasets via `protocol fetch --source ...`, syncs checkpoints / `ledger.jsonl` / `manifest.json` / `runner.log` to R2 every 30s and on `SIGTERM`.
   - Automatically runs `protocol verify`, `protocol audit`, and `protocol report` when a protocol run finishes, then uploads `verification.json` and the static HTML `report/` to R2.
4. **Alchemy + GitHub Actions** (`cloud/alchemy.run.ts`, `.github/workflows/cloud-deploy.yml`, `.github/workflows/benchmark-run.yml`):
   - Deploys the Worker, Container application, and retained R2 bucket (`memorybench-runs`) from GitHub Actions — no individual Cloudflare account access required.

## One-time GitHub repo configuration

Add these **Secrets** in `supermemoryai/memorybench` (`Settings → Secrets and variables → Actions`):

- `CLOUDFLARE_ACCOUNT_ID` — Cloudflare account ID (used by Alchemy deploy)
- `CLOUDFLARE_API_TOKEN` — Cloudflare API token with Workers, Containers, and R2 edit permissions
- `RUNNER_AUTH_TOKEN` — Bearer token used to call `/runs` and `/reports`
- Benchmark provider / LLM keys as needed: `SUPERMEMORY_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY`, `MEM0_API_KEY`, `ZEP_API_KEY`, `OPENROUTER_API_KEY`

Add these **Variables** (`Settings → Secrets and variables → Actions → Variables`):

- `MEMORYBENCH_RUNNER_URL` — Deployed Worker URL printed by `Cloud Runner Deploy` (e.g. `https://memorybench-runner.<subdomain>.workers.dev`)
- Optional overrides: `MEMORYBENCH_DOMAIN`, `MEMORYBENCH_R2_BUCKET` (default `memorybench-runs`), `MEMORYBENCH_CONTAINER_INSTANCE_TYPE` (default `standard-2` in prod), `MEMORYBENCH_MAX_INSTANCES` (default `10`), `PUBLIC_REPORTS` (`false` by default)

## Running benchmarks

From the GitHub Actions UI (**Run Cloud Benchmark**) or CLI:

```bash
gh workflow run benchmark-run.yml \
  -f benchmark=locomo \
  -f provider=supermemory \
  -f preset=published \
  -f run_id=locomo-sm-prod-1
```

Re-running with the same `run_id` resumes from the last R2 checkpoint unless `force=true` is set.

## HTTP API

All `/runs*` routes require `Authorization: Bearer <RUNNER_AUTH_TOKEN>`.

- `GET /health` — Worker health check
- `POST /runs` — Start or resume a run (`{ runId, benchmark, provider, preset, config, limit, ... }`)
- `GET /runs` — List runs stored in R2
- `GET /runs/:runId` — Live run status, attempts, verification result, score summary, and report URL
- `GET /runs/:runId/logs` — Full synced `runner.log` (or live tail)
- `POST /runs/:runId/cancel` — Stop the container and flush final R2 sync
- `GET /reports/:runId/report/index.html` — Static HTML protocol report served directly from R2
