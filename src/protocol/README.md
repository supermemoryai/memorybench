# Protocol runner

Runs a benchmark under its authors' own protocol against the hosted Supermemory
API and records everything needed for someone else to check the result. It
produced the LongMemEval-S, LoCoMo, BEAM and ATM-Bench results on
[supermemory.ai/research](https://supermemory.ai/research).

This folder is the runner. Each benchmark's adapter, configs and protocol sheet
live with the other benchmarks, in `src/benchmarks/<name>/`:

| Benchmark | Folder | Paper | What is scored |
|---|---|---|---|
| LongMemEval-S | `src/benchmarks/longmemeval/` | Wu et al., ICLR 2025 (arXiv 2410.10813) | 500 questions, authors' judge |
| LoCoMo | `src/benchmarks/locomo/` | Maharana et al., ACL 2024 (arXiv 2402.17753) | 1,540 questions (categories 1–4), Mem0's 2025 LLM judge. This is the metric vendors publish, not the authors' token F1 |
| BEAM | `src/benchmarks/beam/` | Tavakoli et al., ICLR 2026 (arXiv 2510.27246) | 1,800 questions in three size tiers (100K, 500K, 1M), authors' rubric judge. The 10M tier is not pinned in full and was not run |
| ATM-Bench | `src/benchmarks/atmbench/` | Mei et al. (arXiv 2603.01990) | 1,013 questions, authors' QS metric. The 31-question hard set is implemented (`question_set = "hard"`) and was not run |

In each of those folders:

- `index.ts`: the memorybench benchmark. Its `protocol()` hook returns the protocol module below.
- `protocol.ts`, `protocol-prompts.ts` and the scoring files beside them: load the dataset from the pinned files, build the reader prompt, and carry the authors' judge prompts and scoring functions as TypeScript ports.
- `PROTOCOL.md`: what the authors fix, what they leave free, and what the adapter does.
- `pins.toml`: every upstream file the adapter uses, with its commit and sha256.
- `configs/`: the configs of the reported runs, and a template.

## Reported runs

Every reported number is one question run on a frozen store. Two readers answered
from the same memories: Claude Sonnet 5.5 (named as the primary reader before any
result was seen) and gpt-6.2-sol.

| Benchmark | Metric | Sonnet 5.5 | gpt-6.2-sol | Store run (config) | Question runs |
|---|---|---|---|---|---|
| LongMemEval-S | overall accuracy, 500 questions | 94.0% | 91.4% | `ordered1-lme` (`lme.toml`) | `final1-lme-sonnet`, `final1-lme-sol` |
| LoCoMo | Mem0 LLM judge, 1,540 questions | 93.0% | 89.9% | `ordered1-locomo` (`locomo.toml`) | `final1-locomo-sonnet`, `final1-locomo-sol` |
| BEAM 100K | mean of ten abilities, 400 questions | 0.712 | 0.701 | `ordered1-beam100k` (`beam100k.toml`) | `final1-beam100k-sonnet`, `final1-beam100k-sol` |
| BEAM 500K | mean of ten abilities, 700 questions | 0.692 | 0.665 | `ordered1-beam500k` (`beam500k.toml`) | `final1-beam500k-sonnet`, `final1-beam500k-sol` |
| BEAM 1M | mean of ten abilities, 700 questions | 0.689 | 0.672 | `ordered1-beam1m` (`beam1m.toml`) | `final1-beam1m-sonnet`, `final1-beam1m-sol` |
| ATM-Bench | QS, 1,013 questions | 0.768 | 0.758 | `ordered2-atm` (`atm.toml`) | `final2-atm-sonnet`, `final2-atm-sol` |

A question run's config, in the benchmark's `configs/` folder, has the same name
as its run id without the `final1-` or `final2-` prefix.

The official judge models are older models scheduled for retirement, so the same
recorded answers were also judged by current models with the judge prompt
unchanged (`*-rejudge-*.toml`, run ids `<question run>-rejudge-luna` and
`-rejudge-sol62`):

| | Official judge | gpt-6-luna | gpt-6.2-sol |
|---|---|---|---|
| LongMemEval-S, Sonnet / Sol reader | 94.0% / 91.4% | 93.8% / 91.8% | 94.6% / 91.6% |
| LoCoMo, Sonnet / Sol reader | 93.0% / 89.9% | 90.8% / 87.1% | 91.0% / 87.9% |
| BEAM 100K, Sonnet / Sol reader | 0.712 / 0.701 | 0.721 / 0.672 | 0.734 / not run |
| BEAM 500K, Sonnet / Sol reader | 0.692 / 0.665 | 0.676 / 0.628 | 0.681 / not run |
| BEAM 1M, Sonnet / Sol reader | 0.689 / 0.672 | 0.677 / 0.642 | 0.672 / not run |

ATM-Bench was not re-judged.

About these runs:

- Search calls send the header `x-supermemory-reference-date`, which is not in
  Supermemory's public API reference (item 2 below). Every run that sends it
  lists it as a deviation.
- Settings were chosen on a named dev subset of each benchmark, listed in each
  config, and every score is also reported with those units left out
  (`results_excluding_dev_units` in `scores.json`).
- Each benchmark has one fixed answering prompt, written for that benchmark's
  task; the protocol sheets describe them. No prompt branches on a question's
  type.
- OpenAI models, the judges included, were reached through OpenRouter. Each run
  lists it as a deviation.
- ATM-Bench's question runs are named `final2-`: they were repeated after the
  prompt's example of an item id was replaced with one that occurs nowhere in
  the archive.

Run directories are not in this repository (about 11 GB with the ledgers). For
the reported runs, the research pages show each question with its search
results, the context the reader was given, both answers and the verdicts.

**Code version.** The reported runs were made with a Python runner, which
executed the benchmark authors' evaluation files directly. It is in this
repository's history up to commit `1d6beaf`
(`src/protocol/*.py` and `src/benchmarks/<name>/adapter.py`). A run's manifest
records one sha256 over the runner's source (`code.source_sha256`). There was no
version control while the runs were made, so the exact files behind the question
runs of 2026-11-19 (hashes `b623dd47…`, `36d05b26…`, `572fc583…`) were not kept.
The history has the source as it stood after them, hash `aa5eec90…`, which the
BEAM re-judge runs recorded (the commit that first adds the runner).

The TypeScript here replaced that runner without changing what is ingested,
searched, asked, judged or scored. Two things hold it to that:

- **Fixtures recorded from the Python runner** (`src/protocol/tests/fixtures`):
  over the full pinned datasets, every document, search query, reader request,
  judge request, score and aggregate; whole offline runs of every reported
  config, ledger record by ledger record; and the authors' own functions on
  inputs built to reach their edge cases. `bun test src/protocol` compares the
  TypeScript with all of it.
- **The recorded runs.** With the run directories at hand, the tests run all
  twelve reported runs and their seventeen re-judges again through the
  TypeScript pipeline, answering each request from the run's ledger. The
  requests sent, the traces, the official exports and `scores.json` must equal
  the recorded ones, and the six store runs must post the recorded documents in
  the recorded order. `protocol verify` passes on all twenty-nine.

## What a run guarantees

These are enforced by the code and re-checked by `protocol verify`.

1. **The authors' scoring, ported and held to their code.** Judge prompts and
   scoring functions are TypeScript ports of the benchmark authors' own files at
   a pinned commit (each benchmark's `pins.toml`); each port names the file it
   follows. The tests hold what the authors' code produced, recorded by running
   it: every judge prompt character for character, and judge outcomes and
   aggregates over the full datasets and on inputs built to reach edge cases. A
   pin that moves to another file version fails the tests until the texts are
   checked again. The reported runs themselves were scored by the authors' files,
   executed unmodified by the Python runner. Every run still writes its results
   in the authors' file formats with the command that runs their own script on
   them (`official/`, below).
2. **Public API, with one declared exception.** Supermemory is called through its
   documented v5 REST endpoints with an ordinary API key. Request bodies are
   restricted to documented fields; anything else is refused before a run starts.
   The exception: a run may send the header `x-supermemory-reference-date` on
   search calls, which tells search what date a question is asked on. It is not in
   the public API reference. A run that sends it lists it as a deviation, records
   the value in each question's trace, and fails verification if any other header
   appears. The reason: search reads date phrases in a query ("last week", "in
   April") against the current date, and benchmark histories are dated years
   before the run; an application asks at the time of the conversation.
3. **Fixed denominator.** The question list is written to `plan.json` before
   ingestion. The score always covers every planned question. A question whose
   search call fails after infrastructure retries is scored 0 and stays in the count.
4. **Nothing is asked until memory is ready.** Every document must report
   `status: done` and `dreamingStatus: done`; that state is recorded in
   `freeze.json`. No search or reader call exists in the ledger before the freeze,
   and no ingestion after it.
5. **One search and one answer per question.** Retries happen only for transport
   errors and 408/425/429/5xx responses, never because of what a response says.
   Every attempt is logged. If a process dies and is resumed, the trace records a
   restart and the report counts it.
6. **Settings are frozen.** The configuration is hashed into `manifest.json` at
   plan time. Resuming with a changed configuration is refused.
7. **Model choices carry a reason.** A run will not start without a written
   rationale for its answering model, and replacing an official judge model
   requires its own rationale and is listed as a deviation in the results.

`protocol verify` reads recorded files only: the run directory and, for a run
that reuses another run's store or answers, that run's directory beside it. It
makes no API call. It does need the pinned files (`protocol fetch`), because it
recomputes the score with the benchmark's own aggregation.

## Running

From the repository root, after `bun install`:

```bash
bun run src/index.ts protocol fetch      # pinned datasets and official scripts, sha256-checked (about 700 MB)
bun run src/index.ts run -p supermemory -b <longmemeval|locomo|beam|atmbench>      # the run behind the published number
bun run src/index.ts run -c src/benchmarks/<name>/configs/<file>.toml -r <run id>            # any config, all stages
bun run src/index.ts run -c src/benchmarks/<name>/configs/<file>.toml -r <run id> --stage plan,ingest,await,freeze
bun run src/index.ts protocol verify data/protocol/runs/<run id>
bun run src/index.ts protocol report data/protocol/runs/<run id>      # browsable HTML: an index and one page per question
bun run src/index.ts protocol audit data/protocol/runs/<run id>       # leakage checks, below
bun run src/index.ts protocol compare data/protocol/runs/<a> data/protocol/runs/<b>      # two runs, question by question
```

`run -p supermemory -b <benchmark>` with no other option runs the config behind
the benchmark's headline number in one run: the store, the primary reader and
the official judge (`lme.toml`, `locomo.toml`, `atm.toml`; for BEAM
`beam100k.toml`, `beam500k.toml` and `beam1m.toml` in turn). The run id is the
config's name unless `-r` gives one, so repeating the command resumes the run.
With a judge, a model or a sampling option (`-j`, `-m`, `-l`, `-s`, …) the same
command is memorybench's standard pipeline instead (last section).

Keys are read from the environment, under the names each config gives
(`api_key_env`): `SUPERMEMORY_API_KEY`, `ANTHROPIC_API_KEY` for the Claude reader,
and `OPENROUTER_API_KEY` for the OpenAI models, which the configs here reach
through OpenRouter. Put them in `.env.local` with the rest of memorybench's keys.
To call OpenAI directly, point `[providers.openai]` at `https://api.openai.com/v1`
with `OPENAI_API_KEY` and remove `model_prefix`.

Stages: `plan → ingest → await → freeze → answer → judge → score`. Each is
resumable. Two settings let further runs build on a finished one without touching
the memory store again:

- `[run] ingest_from = "<run id>"` asks questions against the store that run
  ingested and froze (for comparing answering models on identical memories).
- `[run] answers_from = "<run id>"` re-judges that run's recorded answers with a
  different judge. Nothing is searched or answered again.

To repeat a reported number the way it was made, with the store and the
questions as separate runs, make the store run first, then the question run that
names it, using the run ids in the table above (a question run's config names
its store by run id):

```bash
bun run src/index.ts run -c src/benchmarks/locomo/configs/locomo.toml -r ordered1-locomo --stage plan,ingest,await,freeze
bun run src/index.ts run -c src/benchmarks/locomo/configs/locomo-sonnet.toml -r final1-locomo-sonnet
bun run src/index.ts protocol verify data/protocol/runs/final1-locomo-sonnet
```

A fresh run ingests into new namespaces of your own organization and will not
reproduce a score to the digit: memory extraction and the readers are not
deterministic. Ingestion is the expensive part: about 0.2M tokens for LoCoMo,
2.3M, 17.7M and 33.6M for the three BEAM tiers, 3.4M for ATM-Bench and 52M for
LongMemEval-S, each document sent with `dreaming: "instant"`.

Each benchmark's `configs/template*.toml` is a starting point with the reader
left to fill in (`SET-ME`). Its `[run.subset]` table runs a few units or
questions for a cheap trial, and marks the run as partial in every output.

### What a run directory contains

```
data/protocol/runs/<run id>/
  manifest.json     configuration, config hash, dataset and script pins, code hash,
                    model choices with rationale, deviations from the official protocol
  plan.json         every namespace, every document (id, date, sha256), every question
  ledger.jsonl      every HTTP attempt to Supermemory and to model providers: full request
                    and response bodies, status, latency, attempt number. Hash-chained:
                    each line carries the hash of the previous one. Credentials redacted.
  ingest/<unit>.json    what was sent for each namespace and the final processing state
  freeze.json       the moment the store was declared ready, with the ledger position
  questions/<id>.json   one self-contained trace per question: the search request and
                    response, the exact context shown to the reader, the reader request
                    and response, each judge request and response, and the score
  scores.json       results in the benchmark's official aggregation
  official/         where available, the run exported in the authors' own file formats,
                    with the command that re-runs their script on it
```

Two limits on `official/`. The recorded commands name files where they were on
the machine that made the run. And LongMemEval's `print_qa_metrics.py` asserts
that every label came from a judge reported as exactly `gpt-4o-2024-08-06`; it
stops on the reported runs, whose judge was reached through a router that reports
the model as `openai/gpt-4o-2024-08-06`. The runner's aggregation is the one
that script defines; the fixtures hold it to the Python runner's, which was
compared with the script's output on synthetic verdicts.

### Tests and checks

```bash
bun test src/protocol      # offline; no network, no spend
RUNS=<a directory of run directories> bun test src/protocol/tests/replay.test.ts src/protocol/tests/pipeline-replay.test.ts
```

Run `protocol fetch` before the tests: they read the pinned datasets. The second
line replays recorded runs and is skipped without `RUNS`.

| Command | What it does |
|---|---|
| `protocol audit <run dir> [...]` | Mechanical checks on a finished run: ingestion carries no dataset label, each query is the question text, the reader prompt is the same for every question and holds no reference answer or type label, and for LongMemEval-S and LoCoMo the judge prompt equals the authors'. It fails LongMemEval-S runs on one point by design: 30 namespaces are named after question ids ending `_abs`, the dataset's marker for abstention questions; nothing reads the name |
| `protocol compare <run dir a> <run dir b>` | Two finished runs, question by question |

The fixtures in `src/protocol/tests/fixtures` were recorded by scripts that ran
the Python runner and the authors' code (`scripts/protocol/*_fixtures.py` at
commit `1d6beaf`); the unattended driver that made the reported
runs (`scripts/protocol/reported_runs.py`) is at the same commit.

## How this differs from memorybench's pipeline

`bun run src/index.ts run` with a judge or a model (the pipeline in
`src/orchestrator`) compares any provider on any benchmark with shared prompts
and a judge of your choice. A protocol run (`run -c <config>`, or
`run -p supermemory -b <benchmark>` on its own) does one thing the pipeline does
not: it reproduces a benchmark's own scoring exactly and keeps the evidence. It
has its own stages (`pipeline.ts` in this folder) and reaches memorybench
through two optional hooks, `Benchmark.protocol()` and
`Provider.openDocumentStore()`; a provider or benchmark without them is
unaffected. Only the Supermemory provider implements the second, and BEAM and
ATM-Bench exist only as protocol runs.

- It has no way to tune on the test questions during a run: settings are hashed
  when a run is planned, and a config names its dev units so the score is also
  reported without them.
- It does not use rerun-until-correct, answer ensembles, or a model that sees the
  gold answer anywhere before the judge.
- It does not use Supermemory features outside the public documentation, apart
  from the declared reference-date header.

## Licenses

The code is under this repository's MIT license. Datasets are downloaded at run
time and are not redistributed here. The authors' judge prompts and scoring
functions are in this repository as TypeScript ports of their files, named in
each port's header: `protocol-prompts.ts` in each benchmark's folder, and
`locomo/protocol.ts` and `porter.ts`, `beam/compute-metrics.ts`,
`atmbench/evaluate-qa.ts`, `normalizer.ts` and `memory-text.ts`,
`longmemeval/protocol.ts`. Each source keeps its own license, recorded in the
benchmark's `pins.toml`: LoCoMo (data and evaluation scripts) and ATM-Bench data
are CC BY-NC 4.0; BEAM's chats are CC BY-SA 4.0 and its code MIT; ATM-Bench's
code and LongMemEval are MIT; Mem0's judge is Apache-2.0. A run directory
contains those datasets' questions and reference answers.
