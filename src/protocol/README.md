# Benchmark protocols

Running a benchmark under its authors' own protocol, with everything recorded
that someone else needs to check the result. It is how the LongMemEval-S,
LoCoMo, BEAM and ATM-Bench results on
[supermemory.ai/research](https://supermemory.ai/research) were produced.

There is one pipeline, memorybench's orchestrator (`src/orchestrator`:
ingest → indexing → search → answer → evaluate → report), and a run under a
protocol goes through it like any other run. This folder is the library the
orchestrator uses for such a run: the ledger and the transport that records
every request (`ledger.ts`, `transport.ts`), the model clients (`llm.ts`), the
formatter that turns search results into the reader's context (`context.ts`),
the pinned upstream files (`official.ts`), Python's semantics where a score
depends on them (`pycompat.ts` and the files beside it), the reader of a run's
record files (`files.ts`), and the checks on a finished run (`verify.ts`,
`audit.ts`, `compare.ts`, `report.ts`). What such a run carries from phase to
phase is in `src/orchestrator/protocol.ts`; settings files and presets are in
`src/orchestrator/settings.ts`.

Each benchmark's adapter, settings files and protocol sheet live with the other
benchmarks, in `src/benchmarks/<name>/`:

| Benchmark | Folder | Paper | What is scored |
|---|---|---|---|
| LongMemEval-S | `src/benchmarks/longmemeval/` | Wu et al., ICLR 2025 (arXiv 2410.10813) | 500 questions, authors' judge |
| LoCoMo | `src/benchmarks/locomo/` | Maharana et al., ACL 2024 (arXiv 2402.17753) | 1,540 questions (categories 1–4), Mem0's 2025 LLM judge. This is the metric vendors publish, not the authors' token F1 |
| BEAM | `src/benchmarks/beam/` | Tavakoli et al., ICLR 2026 (arXiv 2510.27246) | 1,800 questions in three size tiers (100K, 500K, 1M), authors' rubric judge. The 10M tier is not pinned in full and was not run |
| ATM-Bench | `src/benchmarks/atmbench/` | Mei et al. (arXiv 2603.01990) | 1,013 questions, authors' QS metric. The 31-question hard set is implemented (`question_set = "hard"`) and was not run |

In each of those folders:

- `index.ts`: the memorybench benchmark. Its `protocol()` hook builds the protocol module below, and `load()` given protocol settings serves that module's units and questions through the standard `Benchmark` methods.
- `protocol.ts`, `protocol-prompts.ts` and the scoring files beside them: load the dataset from the pinned files, build the reader prompt, and carry the authors' judge prompts and scoring functions as TypeScript ports.
- `PROTOCOL.md`: what the authors fix, what they leave free, and what the adapter does.
- `pins.toml`: every upstream file the adapter uses, with its commit and sha256.
- `configs/`: the settings files of the reported runs, and a template. Each is a preset, named by its file name.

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
  (`results_excluding_dev_units` in the official scores).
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

A TypeScript runner first replaced the Python one as a pipeline of its own; it
has since been folded into the orchestrator, so the phases, the checkpoint and
the report are the ones every memorybench run has. Neither step changed what is
ingested, searched, asked, judged or scored. Two things hold the code to that:

- **Fixtures recorded from the Python runner** (`src/protocol/tests/fixtures`):
  over the full pinned datasets, every document, search query, reader request,
  judge request, score and aggregate; whole offline runs of every reported
  settings file; and the authors' own functions on inputs built to reach their
  edge cases. `bun test src/protocol` compares the TypeScript with all of it.
- **The recorded runs.** With the run directories at hand, the tests run the
  reported runs again through the orchestrator, answering each request from the
  run's ledger. The requests sent, the traces, the official exports and the
  scores must equal the recorded ones, and a store run must post the recorded
  documents in the recorded order. The counts are under "Tests and checks".

One thing differs in order, not in content. The Python runner searched and
answered one question at a time; the orchestrator searches every question, then
answers every question. The same requests are sent, each namespace receives its
documents in the same order, and the records of a run are the same; their
positions in the ledger are not.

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
   `freeze.json` when the indexing phase ends. No search or reader call exists in
   the ledger before the freeze, and no ingestion after it.
5. **One search and one answer per question.** Retries happen only for transport
   errors and 408/425/429/5xx responses, never because of what a response says.
   Every attempt is logged. If a process dies and is resumed, the trace records a
   restart and the report counts it.
6. **Settings are frozen.** The settings are hashed into `manifest.json` when the
   run is created. Resuming with changed settings is refused.
7. **Model choices carry a reason.** A run will not start without a written
   rationale for its answering model, and replacing an official judge model
   requires its own rationale and is listed as a deviation in the results.

Guarantee 2 and the per-document states of guarantee 4 are about the provider's
document API, which a run uses when its settings have a table for the provider
(`[supermemory]`). A run with another provider goes through that provider's own
`ingest` and `search`: those requests are the provider's and are not in the
ledger; the reader and judge calls are. Its store is still frozen before the
first question, once the provider reports every container indexed.

`protocol verify` reads recorded files only: the run directory and, for a run
that reuses another run's store or answers, that run's directory beside it. It
makes no API call. It does need the pinned files (`protocol fetch`), because it
recomputes the score with the benchmark's own aggregation.

## Running

From the repository root, after `bun install`:

```bash
bun run src/index.ts protocol fetch      # pinned datasets and official scripts, sha256-checked (about 700 MB)
bun run src/index.ts run -p supermemory -b <longmemeval|locomo|beam|atmbench> --preset published   # the settings behind the published number
bun run src/index.ts run -p supermemory -b <benchmark> --preset <name> -r <run id>                 # any file of the benchmark's configs/, by name
bun run src/index.ts run -c src/benchmarks/<name>/configs/<file>.toml -r <run id>                  # a settings file by path
bun run src/index.ts ingest -p supermemory -b <benchmark> --preset <name> -r <run id>              # the store only: ingest, wait, freeze
bun run src/index.ts run -p mem0 -b beam -m sonnet-4.5 -r mem0-beam                                # another provider, BEAM's own prompt, judge and scoring
bun run src/index.ts protocol verify <run id>
bun run src/index.ts protocol report <run id>      # browsable HTML: an index and one page per question
bun run src/index.ts protocol audit <run id>       # leakage checks, below
bun run src/index.ts protocol compare <run id a> <run id b>      # two runs, question by question
```

A run follows a benchmark's protocol in one of two ways.

**Named settings.** `--preset` and `-c/--config` start a run from a settings
file: the reader and its parameters, the judge endpoint, and, in a table named
after the provider (`[supermemory]`), exactly what the provider's document API is
sent. `--preset published` is the file behind the benchmark's headline number in
one run: the store, the primary reader and the official judge (`lme.toml`,
`locomo.toml`, `atm.toml`; for BEAM `beam100k.toml`, `beam500k.toml` and
`beam1m.toml` in turn). `--preset <name>` is any file of
`src/benchmarks/<benchmark>/configs/`, by its name without `.toml`. The run id
is the file's name unless `-r` gives one, so repeating the command continues
the run; BEAM's three tiers get `<run id>-<file name>` each.

The published settings are never chosen for you. `run -p supermemory -b locomo`
with no preset is memorybench's standard run of LoCoMo, with shared prompts, the
judge of `-j` and the provider's default requests.

**A benchmark that has no other form.** BEAM and ATM-Bench exist only under
their authors' protocols, so `run -p <provider> -b beam` always uses BEAM's
reader prompt, judge and aggregation, with any provider. Without a settings
file the provider ingests and searches in its own way: each of the benchmark's
documents goes to `provider.ingest` as a session, and each question to
`provider.search`. A BEAM session is the turns of that part of the conversation,
with their roles; an ATM-Bench item is not a conversation and goes as one
message holding its text. The reader is the model
of `-m`; the judge is the benchmark's official judge, called at OpenAI with
`OPENAI_API_KEY` (`-j` is not used). BEAM runs one tier per run, 100K unless
`--benchmark-config '{"tier":"500K"}'` says otherwise.

Keys are read from the environment, under the names each settings file gives
(`api_key_env`): `SUPERMEMORY_API_KEY`, `ANTHROPIC_API_KEY` for the Claude reader,
and `OPENROUTER_API_KEY` for the OpenAI models, which the files here reach
through OpenRouter. Put them in `.env.local` with the rest of memorybench's keys.
To call OpenAI directly, point `[providers.openai]` at `https://api.openai.com/v1`
with `OPENAI_API_KEY` and remove `model_prefix`.

The phases are the orchestrator's: `ingest → indexing → search → answer →
evaluate → report`. The plan and the manifest are written when the run is
created, the store is frozen when indexing ends, and the official scores are
computed in the report phase, once every planned question is judged. A run is
continued from its checkpoint with `run -r <run id>` (or `-f <phase>` to start
at a phase); it keeps the settings it recorded. A reader or judge call that
fails after the transport's retries stops the phase at that question; continuing
the run asks the remaining questions. Two settings let further runs build on a
finished one without touching the memory store again:

- `[run] ingest_from = "<run id>"` asks questions against the store that run
  ingested and froze (for comparing answering models on identical memories).
- `[run] answers_from = "<run id>"` re-judges that run's recorded answers with a
  different judge. Nothing is searched or answered again.

The named run's directory must be beside the new one. A run recorded by the
Python runner can be named as it is.

To repeat a reported number the way it was made, with the store and the
questions as separate runs, make the store run first, then the question run that
names it, using the run ids in the table above (a question run's settings name
its store by run id):

```bash
bun run src/index.ts ingest -p supermemory -b locomo --preset locomo -r ordered1-locomo
bun run src/index.ts run -p supermemory -b locomo --preset locomo-sonnet -r final1-locomo-sonnet
bun run src/index.ts protocol verify final1-locomo-sonnet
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

Every memorybench run has the first three files. A run under a protocol adds
the rest. Run directories go to `data/runs/` unless `--runs-dir` names another
place.

```
data/runs/<run id>/
  checkpoint.json   the state of every question in every phase; the only thing a
                    continued run reads to decide what is left to do
  results/<question>.json   the question's record. Under a protocol its `trace` key
                    holds the search request and response, the exact context shown to
                    the reader, the reader request and response, each judge request and
                    response, and the score
  report.json       the results. Under a protocol its `official` key holds the scores
                    in the benchmark's official aggregation, over every planned question
  manifest.json     settings, their hash, dataset and script pins, code hash,
                    model choices with rationale, deviations from the official protocol
  plan.json         every container, every document (id, date, sha256), every question
  ledger.jsonl      every HTTP attempt to the provider's document API and to model
                    providers: full request and response bodies, status, latency,
                    attempt number. Hash-chained: each line carries the hash of the
                    previous one. Credentials redacted.
  ingest/<container>.json   what was sent to each container and its final processing state
  freeze.json       the moment the store was declared ready, with the ledger position
  official/         where available, the run exported in the authors' own file formats,
                    with the command that re-runs their script on it
```

The record files of a protocol (everything but `checkpoint.json`) are written as
Python's json module writes them: a number keeps its spelling (`1.0` is not `1`)
and NaN is written as `NaN`. Read them with `readJson` (`files.ts`), not
`JSON.parse`.

Runs recorded by the Python runner keep each trace in `questions/<id>.json` and
the scores in `scores.json`, and have no checkpoint. `protocol verify`, `report`,
`audit` and `compare` read them as they are, and so do `ingest_from` and
`answers_from`.

Two limits on `official/`. The recorded commands name files where they were on
the machine that made the run. And LongMemEval's `print_qa_metrics.py` asserts
that every label came from a judge reported as exactly `gpt-4o-2024-08-06`; it
stops on the reported runs, whose judge was reached through a router that reports
the model as `openai/gpt-4o-2024-08-06`. The aggregation used here is the one
that script defines; the fixtures hold it to the Python runner's, which was
compared with the script's output on synthetic verdicts.

### Tests and checks

```bash
bun test                   # offline; no network, no spend
RUNS=<a directory of run directories> bun test src/protocol/tests/replay.test.ts src/protocol/tests/pipeline-replay.test.ts
```

Run `protocol fetch` before the tests: they read the pinned datasets. The second
line replays recorded runs and is skipped without `RUNS`.

- **Offline parity** (`pipeline-parity.test.ts`, 8 tests): the settings chain of
  every benchmark (store, readers, re-judges, templates) run through the
  orchestrator against in-process fakes, with injected HTTP errors, a document
  that fails once and one that sticks. Every ledger record, every record file,
  the HTML report and the result of `verifyRun` must equal what the Python
  runner produced. The fixtures were recorded from the Python runner at commit
  `1d6beaf` with positions in the ledger left out and the ledger records sorted,
  because of the order difference described above.
- **Another provider** (`provider-run.test.ts`): BEAM and ATM-Bench with an
  in-memory provider that has no document store: the provider's `ingest` and
  `search`, the benchmark's reader request and judge, the official scores in
  `report.json`, and `verifyRun`.
- **Recorded runs** (`pipeline-replay.test.ts`, with `RUNS`): the twelve reported
  question runs and their seventeen re-judging runs replay exactly through the
  orchestrator: 104,985 recorded requests re-sent, none extra, and every recorded
  file equal (manifest, plan, traces, official exports, scores). The six store
  runs (`ordered1-{lme,locomo,beam100k,beam500k,beam1m}`, `ordered2-atm`) post
  the recorded 49,654 documents to 601 namespaces in the recorded order, with
  the same plan and settings hash.
- **Recorded traces** (`replay.test.ts`, with `RUNS`): each recorded question
  through the benchmark's reader request, judge and aggregation, without the
  pipeline.
- **Continuing a run** (`resume.test.ts`): a run stopped during ingestion and
  again at a reader outage is continued; nothing is posted or searched twice,
  the restart is in the trace and the scores, and changed settings are refused.

| Command | What it does |
|---|---|
| `protocol audit <run> [...]` | Mechanical checks on a finished run: ingestion carries no dataset label, each query is the question text, the reader prompt is the same for every question and holds no reference answer or type label, and for LongMemEval-S and LoCoMo the judge prompt equals the pinned one (the authors' for LongMemEval-S, Mem0's for LoCoMo). It fails LongMemEval-S runs on one point by design: 30 namespaces are named after question ids ending `_abs`, the dataset's marker for abstention questions; nothing reads the name |
| `protocol compare <run a> <run b>` | Two finished runs, question by question |

`<run>` is a run id under `data/runs` or a run directory.

The fixtures in `src/protocol/tests/fixtures` were recorded by scripts that ran
the Python runner and the authors' code (`scripts/protocol/*_fixtures.py` at
commit `1d6beaf`); the unattended driver that made the reported
runs (`scripts/protocol/reported_runs.py`) is at the same commit.

## How a run under a protocol differs from a standard run

Both go through the orchestrator's phases and keep the same checkpoint, results
and report. A standard run (`run -p <provider> -b <benchmark> -j <judge>`)
compares any provider on any benchmark with shared prompts and a judge of your
choice. A run under a protocol reproduces a benchmark's own scoring exactly and
keeps the evidence. What it needs is added to the interfaces as opt-in
capabilities, and a provider or benchmark without them is unaffected:

- `Benchmark.protocol(settings)` builds the benchmark's protocol hooks (the
  units and questions, the reader request, the judge, the aggregation), and
  `Benchmark.load({ protocol })` loads that form and sets `benchmark.loaded`.
  While it is set, the phases ask the hooks for the reader request, the
  judgement and the scores instead of using the default prompts and the run's
  judge. LoCoMo and LongMemEval have both forms; BEAM and ATM-Bench have only
  this one.
- `Provider.openDocumentStore(transport, settings)` is the provider's document
  API: a benchmark's documents posted as its protocol renders them, in order,
  and searched with exactly the run's settings, every request recorded. Only the
  Supermemory provider implements it, and a run uses it only when its settings
  have a table for the provider.

Compared with a standard run, a run under a protocol:

- has no way to tune on the test questions during a run: settings are hashed
  when a run is created, and a settings file names its dev units so the score is
  also reported without them;
- does not use rerun-until-correct, answer ensembles, or a model that sees the
  gold answer anywhere before the judge;
- computes no retrieval metrics and no MemScore; neither is part of a
  benchmark's protocol;
- with the published settings, does not use Supermemory features outside the
  public documentation, apart from the declared reference-date header.

## Licenses

The code is under this repository's MIT license. Datasets are downloaded at run
time and are not redistributed here. The authors' judge prompts and scoring
functions are in this repository as TypeScript ports of their files, named in
each port's header: `protocol-prompts.ts` in each benchmark's folder, and
`beam/compute-metrics.ts`, `atmbench/evaluate-qa.ts`, `normalizer.ts` and
`memory-text.ts`, `longmemeval/protocol.ts`, and for LoCoMo the port of Mem0's
judge in `locomo/protocol.ts`. Each source keeps its own license, recorded in
the benchmark's `pins.toml`: BEAM's code, ATM-Bench's code and LongMemEval are
MIT; Mem0's LoCoMo judge (prompt and judge function,
https://github.com/mem0ai/mem0) is Apache-2.0.

Nothing is ported or copied from LoCoMo's own evaluation scripts, which are
CC BY-NC 4.0: a LoCoMo run's manifest cites them by commit and sha256 and they
are not fetched. The datasets are not in this repository either: LoCoMo's data
and ATM-Bench's data are CC BY-NC 4.0, and BEAM's chats are CC BY-SA 4.0. A run
directory contains those datasets' questions and reference answers, and stays
under their licenses.
