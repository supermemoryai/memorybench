# Providers

Memory provider integrations. Each provider implements the `Provider` interface.

## Interface

```typescript
interface Provider {
    name: string
    prompts?: ProviderPrompts
    initialize(config: ProviderConfig): Promise<void>
    ingest(sessions: UnifiedSession[], options: IngestOptions): Promise<IngestResult>
    awaitIndexing(result: IngestResult, containerTag: string): Promise<void>
    search(query: string, options: SearchOptions): Promise<unknown[]>
    clear(containerTag: string): Promise<void>
}
```

## Adding a Provider

1. Create `src/providers/myprovider/index.ts`
2. Implement `Provider` interface
3. Register in `src/providers/index.ts`
4. Add to `ProviderName` type in `src/types/provider.ts`
5. Add config in `src/utils/config.ts`

**Required returns:**
- `initialize()` - Set up client with API key
- `ingest()` - Return `{ documentIds: string[], taskIds?: string[] }`
- `awaitIndexing()` - Wait for async indexing to complete
- `search()` - Return array of results (provider-specific format)
- `clear()` - Delete data by containerTag

## Custom Prompts

Providers can override answer generation and judge prompts via `ProviderPrompts`:

```typescript
interface ProviderPrompts {
    answerPrompt?: string | ((question: string, context: unknown[], questionDate?: string) => string)
    judgePrompt?: (question: string, groundTruth: string, hypothesis: string) => { default: string, [type: string]: string }
}
```

**Answer Prompt:** Transform search results into an LLM prompt. Function receives raw search results.

**Judge Prompt:** Return prompts keyed by question type. Must include `default`. Falls back to built-in prompts if not provided.

Example: See `src/providers/zep/prompts.ts`

## Existing Providers

| Provider | SDK | Notes |
|----------|-----|-------|
| `supermemory` | `supermemory` | Raw JSON sessions |
| `mem0` | `mem0ai` | v2 API with graph |
| `zep` | `@getzep/zep-cloud` | Graph-based, custom prompts |
| `piyapi` | `@piyapi/sdk` | Dated conversation windows, one packed context per question |

### PiyAPI

Set `PIYAPI_API_KEY` (and `PIYAPI_BASE_URL` for a self-hosted server). Each container is one namespace,
`memorybench_<containerTag>`; `clear()` erases it.

- Ingest: each memory holds two turns and the turn before them, labelled with the session's day and dated with
  `event_time`; written 100 at a time with `memories.batchCreate`.
- Search: `ask(question, { returnContextOnly: true, purpose: "agent" })` returns the memory block PiyAPI hands an
  agent's own model: the memories it picks, dated, oldest first, with no LLM call on PiyAPI's side. `search()` returns
  that block as one result, so retrieval metrics (Hit@K, MRR) score the whole context as one item.
- `formatContext` removes the age the API adds to old dates ("4 years before the current date"), which counts from
  the server's clock rather than the benchmark's question date.
- Settings (`--provider-config`): `topK` (memories retrieved, 1-50; unset, the benchmark's results per search:
  30 for LoCoMo, 10 otherwise), `maxTokens` (context ceiling), `source: "retrieve"` (the packed text of
  `context.retrieve` instead, which has no depth setting and returns less), `mode` (retrieve only), `maxMemoryChars`
  (default 10000, the free plan's limit).
- The free plan (1,000 memories and 1,000 searches a month, 30 `/ask` calls an hour) covers a small slice (`-l`);
  a full run needs a paid key.
