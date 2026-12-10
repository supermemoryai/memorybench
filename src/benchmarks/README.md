# Benchmarks

One folder per benchmark. Every benchmark runs through the same pipeline (`run`, any provider). Some can also, or only, run under their authors' own protocol; the folder then holds what that needs:

| Benchmark | Folder | Standard form (shared prompts, judge of your choice) | Authors' protocol (their data release, judge and scoring; every model request recorded) |
|-----------|--------|-------------------------------|----------------------------------------------------------|
| LoCoMo | `locomo/` | `index.ts` | `protocol.ts`, `PROTOCOL.md`, `pins.toml`, `configs/` |
| LongMemEval | `longmemeval/` | `index.ts` | `protocol.ts`, `PROTOCOL.md`, `pins.toml`, `configs/` (LongMemEval-S) |
| LongMemEval-V2 | [longmemeval-v2/](longmemeval-v2/README.md) | | Official Python harness with Supermemory Cloud retrieval; `bun run longmemeval-v2 --help` |
| ConvoMem | `convomem/` | `index.ts` | |
| BEAM | `beam/` | | `index.ts`, `protocol.ts`, `PROTOCOL.md`, `pins.toml`, `configs/` |
| ATM-Bench | `atmbench/` | | `index.ts`, `protocol.ts`, `PROTOCOL.md`, `pins.toml`, `configs/` |
| DolphinBench | `dolphinbench/` | | its own driver around DolphinBench's runner and grader; see `dolphinbench/README.md` |

- **Standard form**: `bun run src/index.ts run -p <provider> -b <benchmark> -j <judge>`. The benchmark is a TypeScript adapter implementing the `Benchmark` interface below; prompts and judge are shared across providers.
- **Authors' protocol**: the same `run` command and the same phases. The benchmark's optional `protocol()` hook builds its protocol module (the pinned data, the reader request, the authors' judge and aggregation, ported from pinned files), and `load()` given protocol settings serves that module's units and questions through the standard methods (`protocol-view.ts`). The orchestrator then asks the module for the reader request, the judgement and the scores, and keeps a ledger of every model request. See [`src/protocol`](../protocol/README.md).
  - BEAM and ATM-Bench have only this form, so they always run this way, with any provider: `bun run src/index.ts run -p mem0 -b beam`. The pinned files come from `bun run src/index.ts protocol fetch`.
  - LoCoMo and LongMemEval run this way when a run names its settings: `--preset published` (the settings behind Supermemory's published number), `--preset <name>` (a file of the benchmark's `configs/`, without `.toml`) or `--config <file>`. Without one they run in their standard form.
- **DolphinBench**: `bun run src/index.ts dolphinbench <stage>`.

## Pipeline adapters

Each one implements the `Benchmark` interface.

## Interface

```typescript
interface Benchmark {
    name: string
    load(config?: BenchmarkConfig): Promise<void>
    getQuestions(filter?: QuestionFilter): UnifiedQuestion[]
    getHaystackSessions(questionId: string): UnifiedSession[]
    getGroundTruth(questionId: string): string
    getQuestionTypes(): QuestionTypeRegistry
    // Optional
    getContainerKey?(questionId: string): string   // questions sharing a haystack share a container
    headlineExcludedTypes?: string[]                 // left out of the comparable headline score
    searchLimit?: number                             // results per search (default 10)
    buildAnswerPrompt?(question, context): string    // standard answer prompt, overrides provider prompts
    buildJudgePrompt?({ question, hypothesis }): string
    protocol?(settings): BenchmarkProtocol           // opt-in: the benchmark under its authors' protocol
    loaded?: LoadedProtocol | null                   // set by load({ protocol }): the protocol form being served
}
```

## Adding a Benchmark

1. Create `src/benchmarks/mybenchmark/index.ts`
2. Implement `Benchmark` interface
3. Register in `src/benchmarks/index.ts`
4. Add to `BenchmarkName` type in `src/types/benchmark.ts`

**Required returns:**
- `load()` - Parse data, populate internal maps
- `getQuestions()` - Return `UnifiedQuestion[]` with filtering support
- `getHaystackSessions()` - Return `UnifiedSession[]` for a question
- `getGroundTruth()` - Return expected answer string
- `getQuestionTypes()` - Return `{ [id]: { id, alias, description } }`

## Pipeline benchmarks

| Benchmark | Source | Description |
|-----------|--------|-------------|
| `locomo` | GitHub snap-research/locomo | Long context memory benchmark |
| `longmemeval` | HuggingFace xiaowu0162/longmemeval-cleaned | Long-term memory evaluation |
| `convomem` | HuggingFace Salesforce/ConvoMem | Conversational memory benchmark |
| `beam` | pinned files (`beam/pins.toml`) | Long conversations probed for ten memory abilities; one tier per run (100K by default, `--benchmark-config '{"tier":"500K"}'`) |
| `atmbench` | pinned files (`atmbench/pins.toml`) | Questions over one archive of emails, images and videos |

For `beam` and `atmbench`, each of the benchmark's documents goes to the provider as a session (BEAM: the turns of that part of the conversation, with their roles; ATM-Bench: one message holding the item's text), the reader is the model of `-m`, and the judge is the benchmark's official judge (called at OpenAI with `OPENAI_API_KEY`; `-j` is not used). The report's `official` block holds the authors' aggregation.

## Question Types

### LoCoMo
Category ids follow the dataset (snap-research/locomo): 1 multi-hop, 2 temporal, 3 open-domain, 4 single-hop, 5 adversarial.

| Type | Alias | Description |
|------|-------|-------------|
| `multi-hop` | multi | Answer spread across sessions (cat 1, 282 questions) |
| `temporal` | temporal | Temporal reasoning (cat 2, 321) |
| `open-domain` | open | Needs commonsense/world knowledge (cat 3, 96) |
| `single-hop` | single | Single-hop fact recall (cat 4, 841) |
| `adversarial` | adversarial | False premise; gold is "Not mentioned in the conversation" (cat 5, 446) |

Comparable protocol (Mem0 paper harness, reused by Zep, Memobase, MemOS, LangMem):
- Answer and judge prompts are Mem0's, verbatim (`locomo/prompts.ts`), for every provider; providers only format their search results.
- Run with `-m gpt-5 -j gpt-5` (answering and judging).
- 30 results per search for every provider.
- The headline score leaves out adversarial (1,540 questions); adversarial is still scored and reported per type.
- Each conversation is ingested once into one container shared by its questions. Photo captions are part of the message text, as in LoCoMo's own evaluation.

### LongMemEval
| Type | Alias | Description |
|------|-------|-------------|
| `single-session-user` | ss-user | Single-session user facts |
| `single-session-assistant` | ss-asst | Single-session assistant facts |
| `single-session-preference` | ss-pref | Single-session preferences |
| `multi-session` | multi | Multi-session reasoning |
| `temporal-reasoning` | temporal | Temporal reasoning |
| `knowledge-update` | update | Knowledge update tracking |

### ConvoMem
| Type | Alias | Description |
|------|-------|-------------|
| `user_evidence` | user | User-stated facts |
| `assistant_facts_evidence` | asst | Assistant-stated facts |
| `preference_evidence` | pref | User preferences |
| `changing_evidence` | change | Information updates |
| `implicit_connection_evidence` | implicit | Implicit reasoning |
| `abstention_evidence` | abstain | Unanswerable questions |
