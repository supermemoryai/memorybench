# Running the benchmarks on Cloudflare

Not used for the reported runs, which were made from a checkout, and not yet
deployed to Cloudflare: see "Tested, and not yet tested" below before relying on
it.

Runs the harness in a Cloudflare container so that a run does not depend on a
laptop staying awake. The harness itself is unchanged: a job on the runner is the
same `smevals run` command, on the same code, pinned datasets and official
scoring files, and it produces the same run directory.

## Why a container and not a plain Worker or Workflow

The harness is Python. It executes the benchmark authors' own Python scoring
files, loads datasets of several hundred megabytes, and appends to a ledger file
on disk. A Worker or Workflow cannot run that without a rewrite, and a rewrite
would give up the guarantee that the official scoring code is what runs. A
container runs it as is.

## What gets deployed

| Piece | What it does |
|---|---|
| Worker `smevals-runner` (`src/index.ts`) | Checks the caller's token. Forwards `/runner/...` to the container. Serves `/store...`, the run store. A cron trigger fires every minute and, if a job is in progress, wakes the container. |
| Container (`../../Dockerfile`, entry point `../runner/server.py`) | The harness, its dependencies at pinned versions, and the pinned datasets, each checked against its sha256 when the image is built. Starts jobs, restarts a job that stops on a transient error, and copies `runs/` to the store every 10 seconds. One instance, 2 vCPU and 8 GiB. |
| R2 bucket `smevals-runs` | Every run's output. Nothing here is ever deleted by the runner. |

It deploys as its own Worker, bucket and container into whichever Cloudflare
account `wrangler` is logged in to. It does not touch any other Worker.

## Deploy

```sh
cd deploy/cloudflare
npx wrangler login        # once; opens a browser
./deploy.sh               # needs Docker running; the first image push is about 1.5 GB
```

`deploy.sh` reads the API keys from `.env` in the harness directory (`cloud-evals/`), sends them to
Cloudflare as Worker secrets, and writes `SMEVALS_REMOTE_URL` and
`SMEVALS_REMOTE_TOKEN` back to `.env`. Run it again after any change to the
harness code or a prompt: jobs in progress are stopped cleanly and resume on the
new image, and each run's manifest records the hash of the code that produced it.

## Use

```sh
scripts/remote.py start configs/<file>.toml <run-id>   # the config file is sent as text; no redeploy needed
scripts/remote.py status                                # every job, with progress
scripts/remote.py log <run-id>
scripts/remote.py stop <run-id>                         # `start` with the same id resumes it
scripts/remote.py pull <run-id>                         # download into runs/, then verify and build the report
scripts/remote.py push <run-id>                         # upload a local run, for example a frozen store to reuse
```

A run whose config names `ingest_from` or `answers_from` finds that other run in
the store, whether it was made on the runner or uploaded with `push`.

When a job finishes, the runner runs `smevals verify` on it and `status` shows
the outcome. `pull` verifies again on your machine, from the downloaded files.

## What happens when the container stops

The container's disk does not survive a stop, and Cloudflare may stop a
container at any time (a deploy, host maintenance).

- **Normal stop.** Cloudflare sends a termination signal and allows up to 15
  minutes. The runner stops its jobs, copies everything to the store and exits.
  Within a minute the cron trigger starts a new container, which copies
  everything back and resumes each job from where it stopped. The harness
  records a resumed question as a restart in that question's trace.
- **Sudden kill** (out of memory, host failure). Work from the last few seconds
  before the kill, at most one copy interval, is not in the store and is done
  again: a search may be sent a second time, and a document may be posted a
  second time (Supermemory treats a repeated identical document id as a no-op;
  checked on 2026-11-18). The store holds no record of the lost calls. The
  number of attempts each job needed is kept in `runs/_state/runs.json`.

A job that exits with an error is retried after a minute, up to 8 attempts, then
marked failed with its log kept.

## Tested, and not yet tested

Tested locally with `wrangler dev`, which runs the same Worker code and the same
container image on this machine with a simulated R2: a real 7-question run
against Supermemory Cloud that reused an uploaded frozen store; download and
verification of the result; a sudden kill mid-run followed by automatic resume;
and a normal stop followed by revival through the cron trigger alone.

Not yet tested: the deployment to Cloudflare itself, which needs an interactive
`wrangler login`. `wrangler deploy --dry-run` passes. This configuration uses
the container settings of `@cloudflare/containers` 0.3.7 (`image`,
`instance_type`, `max_instances`); Cloudflare's documentation describes a newer
scheduling mode in beta and calls this one deprecated, so check the deploy
output for a warning.

## Local test

```sh
cd deploy/cloudflare
printf 'CONTROL_TOKEN=dev\nLOCAL_STORE_URL=http://host.docker.internal:8799\n' > .dev.vars   # plus the API keys
npx wrangler dev --port 8799 --test-scheduled
SMEVALS_REMOTE_URL=http://localhost:8799 SMEVALS_REMOTE_TOKEN=dev ../../scripts/remote.py status
```
