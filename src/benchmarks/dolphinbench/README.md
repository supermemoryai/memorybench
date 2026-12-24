# DolphinBench

[DolphinBench](https://github.com/mem0ai/dolphinbench) tests memory through actions: an agent reads ~13.5k dated messages from three personas, then completes 600 tasks in simulated apps (email, calendar, ordering, etc.) that only succeed if it remembered the right things.

memorybench runs it with DolphinBench's own runner, simulated apps, grader and submission format (pinned to `81cb6f84`), and supplies the agent and the memory backend. There are two agents:

- **memorybench's own loop** (`mb_harness`): a plain tool-calling loop, the same for every memory provider, so results compare memory systems under one harness. Faster and cheaper to run.
- **Hermes** (`mb_hermes`): DolphinBench's reference agent, which its published results use, with the provider's Hermes plugin. Use this to compare against those results.

## How it works

| Phase | What happens |
| --- | --- |
| Ingestion | Each history message goes, unchanged, to the agent in a fresh conversation. Memory recall runs before the agent replies. The conversation is then saved to memory as one document dated with the message's own date. Personas run in parallel, each one's history in order. |
| Freeze | Waits until every saved document has finished memory processing, then fingerprints the stored documents and memories. |
| Tests | Fresh conversation and fresh app state per test. Memory is read-only: write calls raise in code, and evaluation refuses to start if the fingerprint changed. |
| Grading | DolphinBench's grader: deterministic checks plus `gpt-5.6-sol` (medium) for semantic checks, on Azure as in DolphinBench or through the routes under [Running](#running). A test passes only if every check passes. |

The agent is a plain tool-calling loop over OpenAI's Responses API (`"api": "responses"`, needed for gpt-5.6 reasoning with tools on OpenAI) or any Chat Completions endpoint (`"api": "chat"`, OpenAI or Azure), up to 60 model calls per conversation. Every response is recorded with its API-reported token usage.

### Supermemory configuration

- Hosted API (v5), one namespace per persona per run: `<namespace_prefix>-<run>-<persona>`.
- `profileBuckets` (name → description) are set on each namespace before its first conversation. Supermemory sorts memories into buckets while it forms them and doesn't backfill, and buckets can only be set on an existing namespace, so the driver creates it with a placeholder document, sets the buckets and removes the placeholder.
- `supportingContext` is sent with every stored conversation (which also sets it on the namespace), written for this task (an assistant acting for the user later). `{persona}` is replaced with the persona's name in it and in bucket descriptions.
- Each ingestion conversation is stored with the message's timestamp in Supermemory's `date` field. `capture: "conversation"` stores the user message and the reply; `"user"` stores only the user message.
- Recall before each agent turn: the markdown profile without the sections in `recall.profile_exclude` (the Supermemory configs here leave out the sampled "Recent Memories"; with the key absent nothing is left out), at most `profile_max_items` entries per section, capped at `profile_max_chars`, plus the top `recall.limit` hybrid results, each cut at `recall.max_chars`. `recall.during_ingestion: false` turns recall off while the history is read.
- `reference_date: true` sends each conversation's own date to search in the header `x-supermemory-reference-date`, so a date phrase in a query ("last week") is read against that date and not the day of the run. The header is not in Supermemory's public API reference. It is off unless the config sets it, and a run that sets it records it in its identity. The value is the conversation's timestamp as a UTC instant: a test, dated with a bare day, sends midnight UTC of that day; a history message sent in the evening west of UTC sends an instant on the next UTC day.
- Agent tools: `supermemory_search`, `supermemory_profile` (the full markdown profile), `supermemory_read_document`. In memorybench's own loop there are no write tools; memory is written only by capture during ingestion. (The Hermes plugin also has write tools; see below.)
- Search settings (`searchMode`, `limit`, `threshold`, `rerank`, `rewriteQuery`, `include`) and `dreaming` use the same keys as memorybench's `--provider-config` for Supermemory.

### Agent prompt

One system prompt for ingestion and tests: DolphinBench's reference persona line, generic working habits (today's date comes from the message, act rather than ask, explicit tool values, faithful and complete write-ups, latest state unless asked about an earlier time), and how Supermemory works for the agent. It is the same for every persona and test. As the driver contract asks, the dated request is the conversation's only user message, unchanged; recalled context goes in a separate system message.

### Configs

| File | Memory |
| --- | --- |
| `configs/supermemory-instant.json` | Supermemory, `dreaming: "instant"` |
| `configs/supermemory-dynamic.json` | Supermemory, `dreaming: "dynamic"` |
| `configs/none.json` | No memory, same agent and apps. This is the floor for this agent loop. |
| `configs/hermes-supermemory.json` | Supermemory instant settings, with Hermes as the agent (below) |
| `configs/supermemory-instant-openrouter.json` | The reported run (below): the instant settings with `reference_date: true`, the agent's model reached through OpenRouter |
| `configs/supermemory-instant-openrouter-fullprofile.json` | Retest of the reported run: `profile_max_chars` 40000 instead of 12000 |
| `configs/supermemory-instant-openrouter-noheader.json` | Retest of the reported run: `reference_date: false` |

The first four use `gpt-5.6-luna` on OpenAI at its list price. For another model or endpoint, set `model`, `base_url`, `api_key_env` and `prices_per_1m` (USD per 1M tokens: `input`, `cached_input`, `output`, and optionally `cache_write` for tokens written to the prompt cache, which are priced as input when it is absent); cost reporting refuses to guess. Other agent keys: `api` (`responses` or `chat`), `auth` (`bearer` or `api-key` for Azure), `reasoning_effort`, `max_turns`, `max_completion_tokens`, `parallel_tool_calls`, `timeout_seconds`.

### The reported run

Supermemory's published DolphinBench result is one full run of memorybench's own loop, made on 2026-12-03 with `configs/supermemory-instant-openrouter.json`: all 13,539 history messages ingested, then the 600 tests.

| Run | What differs | Passed | Morgan | Alex | Riley |
| --- | --- | --- | --- | --- | --- |
| Reported | | 498 of 600 | 175 | 166 | 157 |
| Retest, full profile | `profile_max_chars` 40000 | 497 of 600 | 168 | 159 | 170 |
| Retest, reference date off | `reference_date: false` | 497 of 600 | 172 | 159 | 166 |

- The two retests ask the same 600 tests again on the reported run's frozen memory (`retest`, under [Running](#running)), changing one recall setting each. Between any two of the three passes, 34 to 40 tests go from passing to failing and as many the other way, so a one-test difference is inside run-to-run variation. Ingestion-time recall in all three is the reported run's, reference date included; its effect at ingestion was not measured.
- Differences from `supermemory-instant.json`: the agent's model is the same `gpt-5.6-luna`, reached through OpenRouter (`openai/gpt-5.6-luna`), and the judge's `gpt-5.6-sol` likewise (`openai/gpt-5.6-sol`), because the run had no OpenAI or Azure key; `reference_date` is on; the namespace prefix is `smevals-dolphinbench`.
- The published comparison rows (DolphinBench's `results/`) ran under Hermes. This run did not, so the agent differs as well as the memory.
- Cost: the run's own cost files total $64.16 (agent $42.21, memory $21.95). They price tokens written to the prompt cache as plain input, because the config has no `cache_write` price. At DolphinBench's price table for `gpt-5.6-luna` ($0.25 per 1M written to cache) the agent's 31,990 model responses come to $49.24, and the total to $71.18, which is the figure Supermemory publishes. The judge's calls are in neither.
- Code: the run recorded the sha256 of the four driver files that decide results, and they are the files of the commit "the harness as it ran the full benchmark" in this repository's history: `mb_agent.py` `b21e4e60…`, `mb_harness.py` `471292c8…`, `mb_judge.py` `c107ab46…`, `mb_memory.py` `a5aff4b4…`. Later commits changed those files without changing what is ingested, shown to the agent, searched or graded: model and status calls cut off mid-response are retried, cache writes can be priced, a namespace name over 100 characters is refused instead of cut, a document whose memory formation fails stops the freeze, and unused code is gone. A run made with the current files therefore records different hashes.
- This run cannot be packaged for DolphinBench's leaderboard as it stands: the packager requires the judge model to be recorded as `gpt-5.6-sol`, and a run graded through a router records `openai/gpt-5.6-sol`. Grade on Azure or OpenAI to submit.

## Hermes with the Supermemory plugin

`configs/hermes-supermemory.json` runs the same benchmark with a different agent: Hermes, DolphinBench's reference harness, with the Supermemory memory plugin ([hermes-supermemory](https://github.com/supermemoryai/hermes-supermemory), installed unmodified as Hermes' bundled provider `plugins/memory/supermemory`) on hosted Supermemory. Runner, apps, grader, evidence, model, profile buckets and namespace scheme are the same as above; the agent loop changes, and with it recall, capture and the memory tools (the plugin's own). A run config picks its agent with `"adapter"` (`mb_hermes:HermesSupermemoryHarness`); configs without it use memorybench's own loop (`mb_harness`).

- Each history message and test is a fresh one-turn Hermes session (`hermes chat -q`), started by DolphinBench's own Hermes driver in its disposable Docker agent container: no host mounts, an environment allowlist, the apps reached over a bridge. Its trace capture, turn status, tool checks and retry rules apply unchanged.
- Hermes built-in memory and `session_search` stay on, as in every published condition. Built-in memory is read-only during tests (DolphinBench's own read-only flags), and each persona's Hermes profile is frozen and checked together with its Supermemory namespace.
- Toolsets as in the published Hermes runs: history messages run with DolphinBench's seed toolsets (`hermes-cli,dolphinbench-apps,memory,session_search,supermemory`); tests run with `dolphinbench-apps,memory,session_search,supermemory`, without `hermes-cli`, so the test agent has the test's scoped app tools (behind Hermes' `tool_search`/`tool_describe`/`tool_call`), `session_search` and the plugin's tools, and no terminal, file, skills, web, code or delegation tools.
- The plugin runs with its product defaults except for the benchmark's choices, written into each persona profile's `supermemory.json` (the plugin's own config file):
  - `container_tag`: the persona's namespace, `<namespace_prefix>-<run>-<persona>` in the plugin's tag form (non-alphanumerics become `_`).
  - `entity_context`: `memory.settings.supportingContext` with the persona's name filled in; the plugin sends it as `supportingContext` with every write (at most 1500 characters).
  - `memory.plugin_settings`, by `supermemory.json` key: `dreaming: "instant"`, `max_recall_results: 20`, `search_mode: "hybrid"`. The plugin recalls the full markdown profile plus those results before every turn (no section exclusion, caps or threshold).
  - `base_url` is not set: the plugin reaches the proxy through `SUPERMEMORY_BASE_URL`.
- The plugin stores each conversation as one document under its own id, `hermes_<Hermes session id>`; with one-turn sessions that is one document per history message. The plugin sends no date, so during ingestion the proxy adds the message's own timestamp as the document's `date`. Notes from `supermemory_store` and mirrored built-in memory writes are separate documents with ids Supermemory assigns; `supermemory_forget` forgets memories. Freeze lists the namespace, checks that every document the proxy saw stored is there, and waits for all of them; `reconcile` deletes what an interrupted message's attempts stored (from the proxy's on-disk journal, plus anything created in the namespace since it started that no other message stored) and puts back the built-in memory and app state saved before it.
- The container never holds the Supermemory key. A local proxy gives each interaction its own token, swaps in the real key, and pins the persona's namespace and the phase: during ingestion the plugin may store documents, forget memories, search, read the profile and open a document; during tests only the reads pass. The plugin has no read-only mode, so in tests its automatic capture gets 405, which it logs without failing the turn. DolphinBench's driver requires test sessions to offer no memory write tools, so under DolphinBench's read-only flag the shim leaves `supermemory_store`/`supermemory_forget` (and their kebab-case aliases) out of the offered tools, as DolphinBench's evaluation build does for its bundled provider. Only the request's content headers are forwarded. A conversation counts as captured only when the proxy saw Supermemory accept its document.
- A small shim inside the container (`mb_hermes_shim.py`) covers three things the driver contract needs and the plugin doesn't do: Hermes appends recalled memory to the user message, while the contract has the dated request as the only, unchanged user message, so the shim puts the same recalled block in Hermes' system prompt instead (the recorded trace is exactly what the model was sent); it hides the write tools in tests (above); and it writes DolphinBench's seed receipt, one per history message, when it sees the plugin's write of that conversation's document accepted (it wraps the plugin client's write call from outside; the plugin is not changed). The adapter checks each receipt against the proxy.
- Recording: each conversation is exported with DolphinBench's append-only rollout and its checks. One case is handled: on the Responses API, Hermes' post-response hook can record a reply without the text the model wrote alongside its tool calls, while the next request sends that text back to the model; the recorded reply takes it from there, so the transcript matches what the model wrote and saw. Tool calls, results and app state are never changed, and any other context change fails the export.
- Retries (the driver contract leaves them to the harness, with their evidence kept): an interaction is rerun only for infrastructure failures, never because of its answer, and grading runs only on the final attempt. When DolphinBench's recorder can't export a conversation Hermes completed (a recording error, context rewritten by Hermes' empty-reply nudge, invalid JSON such as duplicate keys, invalid messages), it is rerun up to 2 times; transient Hermes failures and Supermemory outages during a test are rerun within DolphinBench's retry limits (`DOLPHINBENCH_TEST_RETRIES`, `DOLPHINBENCH_SEED_RETRIES`). A test reruns on fresh app state and a fresh copy of the frozen profile; before a history message reruns, its built-in memory files and the ingestion app state go back to their pre-attempt snapshot and the Supermemory documents the failed attempt stored are deleted. Every attempt, retry and rollback is in the attempt journal (`output/hermes/attempts/`) and counted by `status`. When retries run out, the run stops for `reconcile` as before.
- Cost: every main-loop response's API-reported usage from the trace, plus Hermes' auxiliary calls (session titles) from its usage database, priced at `prices_per_1m`; memory at Supermemory's list prices from the proxy's record (retried and rolled-back attempts included). Hermes' own price table is not used.

Build the agent image from a commit of the Hermes checkout (only committed files go in; the Hermes and plugin commits are recorded for the run identity), then select it before preparing a run:

```bash
memorybench dolphinbench hermes-image --source /path/to/hermes-agent [--ref <branch or commit>]
export DOLPHINBENCH_AGENT_IMAGE=sha256:...   # printed by the command above
```

Rebuild after any plugin change; a new image means a new run. The image ID is part of the run identity, and its build record has the plugin directory's git tree, which equals the plugin repository commit's tree when the plugin is installed unmodified.

Docker must be the local default daemon. On macOS the container reaches the proxy and the apps through `host.docker.internal` (the apps over an authenticated TCP bridge, since macOS sockets can't be mounted into containers); on Linux the apps use DolphinBench's socket bridge and the proxy listens on the `docker0` gateway. `MB_HERMES_BIND`, `MB_HERMES_ADVERTISE` and `MB_HERMES_APP_BRIDGE` (`unix` or `tcp`) override this.

```bash
memorybench dolphinbench pilot src/benchmarks/dolphinbench/configs/hermes-supermemory.json --name hermes-p1 \
  --persona all --window 300 --grade --confirm-paid-calls
```

Environment: `OPENAI_API_KEY`, `SUPERMEMORY_API_KEY`, `DOLPHINBENCH_AGENT_IMAGE`, and the judge variables under [Running](#running). Hermes run files live in the run's `output/hermes/` (profiles, attempt journals, proxy journals, traces, logs, seed receipts, rollback snapshots). `status` also reports memory failures the plugin logged (recall, capture, tools), requests the proxy refused, and Hermes' auxiliary model calls.

## Requirements

[`uv`](https://docs.astral.sh/uv/) and `git` (used by `setup`), and Docker for the Hermes configs only.

`setup` builds DolphinBench's Python environment (`data/dolphinbench/.venv`, Python 3.12) from the pinned release's `requirements.txt` plus the driver's own dependency:

| Package | Version | Used by |
| --- | --- | --- |
| `supermemory` | 5.0.0 | `mb_memory.py`: every Supermemory call (namespace setup and profile buckets, document writes and deletes, search, markdown profile, document reads, listing, namespace settings) goes through the official SDK's v5 client. The SDK's own retries are off; `mb_memory` keeps its retry policy (429/5xx/network errors, then `MemoryUnavailable`). The one v3 call, the memory-formation status read while waiting for processing (`GET /v3/documents/{id}`), has no SDK method and stays plain HTTP. |

To add it to an existing environment: `uv pip install --python data/dolphinbench/.venv/bin/python supermemory==5.0.0`.

## Running

All stages go through `memorybench dolphinbench <stage>`, or `data/dolphinbench/.venv/bin/python src/benchmarks/dolphinbench/mb_run.py <stage>` (the environment `setup` builds). `DOLPHINBENCH_ROOT` points the driver at an existing DolphinBench checkout instead of `data/dolphinbench/release`.

```bash
memorybench dolphinbench setup                       # clone DolphinBench @81cb6f84, build its Python env
memorybench dolphinbench estimate src/benchmarks/dolphinbench/configs/supermemory-instant.json   # no calls
memorybench dolphinbench prepare src/benchmarks/dolphinbench/configs/supermemory-instant.json --name sm-instant-1   # no calls

# paid from here on
memorybench dolphinbench pilot src/benchmarks/dolphinbench/configs/supermemory-instant.json --name p1 \
  --persona all --window 300 --grade --confirm-paid-calls              # first 300 messages per persona + the tests answerable from them
memorybench dolphinbench ingest sm-instant-1 --confirm-paid-calls
memorybench dolphinbench evaluate sm-instant-1 --confirm-paid-calls --workers 8
memorybench dolphinbench package sm-instant-1                 # submission ZIP
memorybench dolphinbench status sm-instant-1                  # progress, cost, recall and error health

# the 600 tests again on sm-instant-1's frozen memory, under another config's recall settings
memorybench dolphinbench retest sm-instant-1 path/to/other-recall.json --name sm-instant-1-b --confirm-paid-calls
```

Use `--total-tests N` on `pilot` or `retest` to run at most N tests in total. Tests are chosen in rounds across the selected personas, after any window and per-persona `--tests` limits. This cap applies to evaluation. A pilot still ingests the requested messages per persona. A retest can narrow a saved slice and cannot expand it. Resume with the same slice or use a new name.

`retest` ingests nothing and leaves the source run untouched. Its config may differ from the source run's only in `memory.recall` and `memory.reference_date`; anything else is refused, since what is in memory was decided by the source run's ingestion. It writes the difference to `retest.json` in the new run folder.

Environment: `SUPERMEMORY_API_KEY` and the agent key named in the config (`api_key_env`). Grading uses DolphinBench's judge (`gpt-5.6-sol`, medium):

- on Azure, as in DolphinBench, when `AZURE_OPENAI_ENDPOINT` and `AZURE_OPENAI_API_KEY` are set;
- otherwise the same request goes to OpenAI with `OPENAI_API_KEY`;
- or to an OpenAI-compatible router: `MB_JUDGE_BASE_URL` (for example `https://openrouter.ai/api/v1`), `MB_JUDGE_KEY_ENV` (the name of the variable holding that router's key) and `MB_JUDGE_MODEL_PREFIX` (for example `openai/`). The run records which route it used (`judge_transport`), and a router-graded run cannot be packaged for the leaderboard (see the reported run above).

Runs live in `data/dolphinbench/runs/<name>/` (`run.yaml`, `provenance.json`, `output/`). Stages reuse completed interactions and grades. An interruption leaves a `.inflight` marker.

For the default harness, set `MEMORYBENCH_RESUME_INTERRUPTED=1` from the first invocation to save the application state before each session. On restart the driver checks the original input and passes a saved reply through DolphinBench’s validator without calling the agent. A checkpoint can lag several remote writes. Before the next ingestion call, the driver verifies the saved prefix, waits for any later captures to finish processing and checks each against its dated input. It removes only verified captures beyond that prefix, newest first, then checks the remaining IDs before recall. A retried model call can incur another charge. A changed input, frozen capture, missing checkpoint or unexplained write stops recovery.

For older runs and other adapters, inspect the interrupted item before using `reconcile RUN`. It clears an unfinished call for retry and preserves returned evidence. Resume the original stage with the same settings to validate a saved reply. This does not recreate any missing interaction ledger. Never discard a returned reply to force a second attempt.

Use a new run name for every run. A run's namespaces are named after it, and ingestion does not check that they are empty, so a name used before (or a pilot and a run that share one) would add to the earlier run's documents.

`--sequential` uses DolphinBench's own one-at-a-time loop instead of parallel personas and tests. Both write the same evidence files.

## Time and cost

`estimate` gives a rough number from the release data, and `pilot` measures it (with `--window`, its tests are picked up front from the release's fact sources; the agent and memory never see facts or grading data). Scale is fixed by the dataset:

- Ingestion: 13,539 agent conversations (1.5M user tokens). Wall time is driven by model latency per turn and by the largest persona (5,128 messages), since personas run in parallel.
- Memory: ~4M tokens stored with `capture: "conversation"`, priced at Supermemory's public rates.
- Tests: 600 agent conversations, usually a few model calls and tool calls each.
- Grading: roughly 1–3 judge calls per test.

Memory calls are written to `output/memorybench/ledger/` as they happen, and a conversation's model usage when it finishes, so `status` reports the cost so far at any point. A conversation that was interrupted and rerun has its memory calls counted both times and its model calls only for the attempt that finished.

## What the driver relies on

The driver calls into DolphinBench's runner at the pinned commit, including names that are private to it (`Runner._execute`, `Runner._grade`, `llm_judge._call_azure`, `llm_judge._urlopen_json`), to run personas and tests in parallel and to send the judge's request to OpenAI. It is tied to that commit; `setup` checks it out, and a newer DolphinBench may need changes here.
