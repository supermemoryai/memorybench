import { createHash } from "crypto"
import { PiyAPIClient, RateLimitError, ServiceBusyError } from "@piyapi/sdk"
import type { CreateMemoryInput, PiyAPIClientConfig } from "@piyapi/sdk"
import type {
  Provider,
  ProviderConfig,
  IngestOptions,
  IngestResult,
  SearchOptions,
  IndexingProgressCallback,
} from "../../types/provider"
import type { UnifiedMessage, UnifiedSession } from "../../types/unified"
import { logger } from "../../utils/logger"
import { PIYAPI_PROMPTS } from "./prompts"

const DEFAULT_BASE_URL = "https://api.piyapi.cloud"
/** Memories per POST /api/v1/memories/batch (the API's maximum) */
const BATCH_SIZE = 100
/** The free plan's longest memory; paid plans allow more (maxMemoryChars raises it) */
const DEFAULT_MAX_MEMORY_CHARS = 10000
/** The most memories /ask retrieves (its topK range is 1-50) */
const MAX_TOP_K = 50
/** Memories whose indexing state is read before assuming the rest (see awaitIndexing) */
const STATUS_SAMPLE = 5
/** Rate-limit waits sat out here, past the SDK's own (it resends when the wait is 30 s or less) */
const RATE_LIMIT_RETRIES = 6
/** A longer wait means a plan's daily request budget is used up: the phase stops, and the run resumes with -r */
const MAX_RATE_LIMIT_WAIT_S = 120

/**
 * Tunable settings (--provider-config). Whatever is left unset is the hosted API's own default.
 */
export interface PiyAPISettings {
  /**
   * Where each question's context comes from. "ask" (default): POST /ask with returnContextOnly and purpose "agent",
   * the memory block PiyAPI hands an agent's own model (no server-side LLM call). "retrieve": the packed text of
   * POST /context/retrieve, which has no depth setting and returns less (see the README).
   */
  source?: "ask" | "retrieve"
  /**
   * ask: memories retrieved, 1-50. Unset: the benchmark's results per search (options.limit: 30 for LoCoMo, 10
   * otherwise), as the other providers use it
   */
  topK?: number
  /** Token ceiling of the context: maxContextTokens for ask (500-400000), maxTokens for retrieve (100-200000) */
  maxTokens?: number
  /** retrieve: retriever ("lean", the API's default, "standard" or "pipeline") */
  mode?: "lean" | "standard" | "pipeline"
  /** Longest memory written, in characters; longer conversation windows are split at line ends */
  maxMemoryChars?: number
}

const SETTING_KEYS: (keyof PiyAPISettings)[] = [
  "source",
  "topK",
  "maxTokens",
  "mode",
  "maxMemoryChars",
]

/** The parts of the SDK client this provider calls (an interface so tests can pass a fake) */
export type PiyAPIClientLike = Pick<PiyAPIClient, "memories" | "context" | "ask">

/**
 * One namespace per container. Namespaces take [a-zA-Z0-9._:-] and start with a letter or digit; the namespace
 * delete route takes at most 100 characters, so a longer tag is cut and given a hash of the whole tag.
 */
export function toNamespace(containerTag: string): string {
  const namespace = `memorybench_${containerTag}`.replace(/[^a-zA-Z0-9._:-]/g, "_")
  if (namespace.length <= 100) return namespace
  const hash = createHash("sha256").update(containerTag).digest("hex").slice(0, 12)
  return `${namespace.slice(0, 87)}_${hash}`
}

function messageLine(message: UnifiedMessage): string | null {
  const text = message.content?.trim()
  if (!text) return null
  return `${message.speaker || (message.role === "user" ? "User" : "Assistant")}: ${text}`
}

function isoDate(value: unknown): string | undefined {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) return undefined
  return new Date(value).toISOString()
}

/** Splits text into parts of at most maxChars, at line ends where it can and at a space within an overlong line */
export function splitText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text]
  const parts: string[] = []
  let current = ""
  const flush = () => {
    if (current.trim()) parts.push(current)
    current = ""
  }
  for (const line of text.split("\n")) {
    let rest = line
    while (rest.length > maxChars) {
      flush()
      let cut = rest.lastIndexOf(" ", maxChars)
      if (cut < maxChars / 2) cut = maxChars
      parts.push(rest.slice(0, cut))
      rest = rest.slice(cut).trimStart()
    }
    if (current && current.length + 1 + rest.length > maxChars) flush()
    current = current ? `${current}\n${rest}` : rest
  }
  flush()
  return parts
}

/**
 * A session as PiyAPI memories: two turns each plus the turn before them, every memory labelled with the session's
 * day and dated by event_time, grouped by session_id. This is the layout of PiyAPI's own published LoCoMo,
 * LongMemEval and ConvoMem runs.
 */
export function sessionToMemories(
  session: UnifiedSession,
  namespace: string,
  maxChars: number = DEFAULT_MAX_MEMORY_CHARS
): CreateMemoryInput[] {
  const lines = session.messages.map(messageLine).filter((l): l is string => l !== null)
  const eventTime = isoDate(session.metadata?.date)
  const label = eventTime ? `[Session from ${eventTime.slice(0, 10)}]\n` : ""
  const sessionDate = session.metadata?.formattedDate as string | undefined
  const memories: CreateMemoryInput[] = []
  for (let i = 0; i < lines.length; i += 2) {
    const window = [...(i > 0 ? [lines[i - 1]] : []), ...lines.slice(i, i + 2)].join("\n")
    for (const part of splitText(window, maxChars - label.length)) {
      memories.push({
        content: label + part,
        namespace,
        memory_type: "conversation",
        session_id: session.sessionId.slice(0, 255),
        ...(eventTime ? { event_time: eventTime } : {}),
        metadata: { sessionId: session.sessionId, ...(sessionDate ? { sessionDate } : {}) },
      })
    }
  }
  return memories
}

/** Indexes of at most `n` items spread evenly over a list of `length` (always the first and the last) */
export function spreadSample(length: number, n: number): number[] {
  if (length <= n) return Array.from({ length }, (_, i) => i)
  const picks = new Set<number>()
  for (let k = 0; k < n; k++) picks.add(Math.round((k * (length - 1)) / (n - 1)))
  return [...picks]
}

/** A packed context as one search result; nothing found is no result */
export function packedResult(
  context: string | undefined,
  memories: number | undefined,
  abstain?: boolean,
  abstainReason?: string | null
): unknown[] {
  const text = context?.trim()
  if (!text) return []
  return [
    {
      context: text,
      ...(memories !== undefined ? { memories } : {}),
      ...(abstain !== undefined ? { abstain, abstainReason: abstainReason ?? null } : {}),
    },
  ]
}

export class PiyAPIProvider implements Provider {
  name = "piyapi"
  prompts = PIYAPI_PROMPTS
  // The free plan allows 60 requests a minute (and 30 /ask calls an hour); raise with --concurrency on a paid key
  concurrency = {
    default: 5,
    ingest: 2,
    indexing: 5,
    search: 4,
  }
  private client: PiyAPIClientLike | null = null
  private apiKey = ""
  private baseUrl = DEFAULT_BASE_URL
  private settings: PiyAPISettings = {}

  constructor(
    private readonly createClient: (config: PiyAPIClientConfig) => PiyAPIClientLike = (config) =>
      new PiyAPIClient(config)
  ) {}

  async initialize(config: ProviderConfig): Promise<void> {
    if (!config.apiKey) throw new Error("PIYAPI_API_KEY is not set")
    this.apiKey = config.apiKey
    if (config.baseUrl) this.baseUrl = config.baseUrl.replace(/\/+$/, "").replace(/\/api\/v1$/, "")
    for (const key of SETTING_KEYS) {
      if (config[key] !== undefined) (this.settings as Record<string, unknown>)[key] = config[key]
    }
    const unknown = Object.keys(config).filter(
      (k) => !["apiKey", "baseUrl", ...SETTING_KEYS].includes(k)
    )
    if (unknown.length > 0) logger.warn(`Unknown PiyAPI settings ignored: ${unknown.join(", ")}`)
    this.client = this.createClient({
      apiKey: this.apiKey,
      baseUrl: this.baseUrl,
      timeout: 120000,
      maxRetries: 5,
    })
    logger.info(
      `Initialized PiyAPI provider (${this.baseUrl}, settings: ${Object.keys(this.settings).length ? JSON.stringify(this.settings) : "defaults"})`
    )
  }

  private requireClient(): PiyAPIClientLike {
    if (!this.client) throw new Error("Provider not initialized")
    return this.client
  }

  /** The SDK resends a 429 or busy 503 itself when the wait is 30 s or less; a minute window can ask for longer */
  private async withRateLimitRetry<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call()
      } catch (e) {
        if (!(e instanceof RateLimitError || e instanceof ServiceBusyError)) throw e
        if (e.retryAfter > MAX_RATE_LIMIT_WAIT_S) {
          throw new Error(
            `PiyAPI asks to wait ${e.retryAfter}s (${e.message}); resume the run with -r once it has passed`
          )
        }
        if (attempt >= RATE_LIMIT_RETRIES) throw e
        const waitMs = Math.max(e.retryAfter, 1) * 1000 + Math.random() * 1000
        logger.warn(`PiyAPI rate limit: waiting ${Math.round(waitMs / 1000)}s`)
        await new Promise((r) => setTimeout(r, waitMs))
      }
    }
  }

  async ingest(sessions: UnifiedSession[], options: IngestOptions): Promise<IngestResult> {
    const client = this.requireClient()
    const namespace = toNamespace(options.containerTag)
    const maxChars = this.settings.maxMemoryChars ?? DEFAULT_MAX_MEMORY_CHARS
    const documentIds: string[] = []

    for (const session of sessions) {
      const memories = sessionToMemories(session, namespace, maxChars)
      for (let i = 0; i < memories.length; i += BATCH_SIZE) {
        const batch = memories.slice(i, i + BATCH_SIZE)
        // Text already stored comes back with the existing memory's id, so a resumed ingest adds nothing twice
        const result = await this.withRateLimitRetry(() => client.memories.batchCreate(batch))
        if (result.failed.length > 0) {
          throw new Error(
            `PiyAPI stored ${result.summary.successful} of ${batch.length} memories for session ${session.sessionId}: ${result.failed[0].error}`
          )
        }
        const ids = result.results?.length
          ? result.results.map((r) => r.id).filter((id): id is string => Boolean(id))
          : result.successful.map((m) => m.id)
        documentIds.push(...ids)
      }
      logger.debug(`Ingested session ${session.sessionId} as ${memories.length} memories`)
    }

    return { documentIds }
  }

  /**
   * PiyAPI embeds each memory during the write, so batch create returns searchable memories; a vector that failed
   * is retried in the background and shows as not ready in GET /memories/:id/status. A sample spread over the
   * container is read first, and every memory is polled only when one of the sample is not ready: one status
   * request per memory would cost a free-plan key a fifth of its daily requests per LoCoMo conversation.
   */
  async awaitIndexing(
    result: IngestResult,
    _containerTag: string,
    onProgress?: IndexingProgressCallback
  ): Promise<void> {
    const client = this.requireClient()
    const ids = [...new Set(result.documentIds)]
    const total = ids.length
    onProgress?.({ completedIds: [], failedIds: [], total })
    if (total === 0) return

    const readStatus = async (id: string) => {
      const s = await this.withRateLimitRetry(() => client.memories.getStatus(id))
      return s.status === "ready" || s.status === "skipped"
        ? "done"
        : s.status === "failed"
          ? "failed"
          : "pending"
    }

    const sample = spreadSample(total, STATUS_SAMPLE).map((i) => ids[i])
    const sampled = await Promise.all(sample.map(readStatus))
    if (sampled.every((s) => s === "done")) {
      onProgress?.({ completedIds: ids, failedIds: [], total })
      return
    }

    const pending = new Set(ids)
    const completedIds: string[] = []
    const failedIds: string[] = []
    let backoffMs = 1000
    while (pending.size > 0) {
      const batch = [...pending]
      for (let i = 0; i < batch.length; i += this.concurrency.indexing) {
        const slice = batch.slice(i, i + this.concurrency.indexing)
        const states = await Promise.all(slice.map(readStatus))
        slice.forEach((id, k) => {
          if (states[k] === "pending") return
          pending.delete(id)
          ;(states[k] === "done" ? completedIds : failedIds).push(id)
        })
      }
      onProgress?.({ completedIds: [...completedIds], failedIds: [...failedIds], total })
      if (pending.size > 0) {
        await new Promise((r) => setTimeout(r, backoffMs))
        backoffMs = Math.min(backoffMs * 1.5, 10000)
      }
    }
    // A memory without a vector is still found by keyword search
    if (failedIds.length > 0) logger.warn(`${failedIds.length} memories have no vector yet`)
  }

  /**
   * One context per question: PiyAPI packs the memories it picks into dated text (oldest first), the way its own
   * readers get them, so the result is one item rather than a ranked list.
   */
  async search(query: string, options: SearchOptions): Promise<unknown[]> {
    const client = this.requireClient()
    const namespace = toNamespace(options.containerTag)
    const { source = "ask", topK, maxTokens, mode } = this.settings

    if (source === "retrieve") {
      const r = await this.withRateLimitRetry(() =>
        client.context.retrieve(query, {
          namespace,
          format: "text",
          ...(maxTokens ? { maxTokens } : {}),
          ...(mode ? { mode } : {}),
        })
      )
      return packedResult(r.content, r.metadata?.memoriesReturned, r.abstain, r.abstain_reason)
    }

    const depth = topK ?? options.limit
    const r = await this.withRateLimitRetry(() =>
      client.ask(query, {
        namespace,
        returnContextOnly: true,
        purpose: "agent",
        // Benchmark dates are UTC days; the SDK would otherwise date memories in this machine's zone
        timezone: "UTC",
        ...(depth ? { topK: Math.min(Math.max(Math.round(depth), 1), MAX_TOP_K) } : {}),
        ...(maxTokens ? { maxContextTokens: maxTokens } : {}),
      })
    )
    // abstained: nothing came back, and the block only says "(no matching memories)"
    if (r.abstained) return []
    return packedResult(r.memoryBlock, r.sources?.length, r.abstain, r.abstain_reason)
  }

  /** Erases the container's namespace (DELETE /api/v1/memories/namespace/:namespace?hard=true; not in the SDK) */
  async clear(containerTag: string): Promise<void> {
    const namespace = toNamespace(containerTag)
    const res = await fetch(
      `${this.baseUrl}/api/v1/memories/namespace/${encodeURIComponent(namespace)}?hard=true`,
      { method: "DELETE", headers: { Authorization: `Bearer ${this.apiKey}` } }
    )
    if (!res.ok) {
      throw new Error(
        `PiyAPI namespace delete failed (${res.status}): ${(await res.text()).slice(0, 300)}`
      )
    }
    const body = (await res.json()) as { deletedCount?: number }
    logger.info(`Cleared ${body.deletedCount ?? 0} memories from PiyAPI namespace ${namespace}`)
  }
}

export default PiyAPIProvider
