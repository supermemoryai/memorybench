import type { UnifiedSession } from "./unified"
import type { ProviderPrompts } from "./prompts"
import type { ConcurrencyConfig } from "./concurrency"
import type { CallResult, Tags, Transport } from "../protocol/transport"
import type { ProtocolDoc } from "./protocol"

export interface ProviderConfig {
  apiKey: string
  baseUrl?: string
  [key: string]: unknown
}

export interface IngestOptions {
  containerTag: string
  metadata?: Record<string, unknown>
}

export interface SearchOptions {
  containerTag: string
  limit?: number
  threshold?: number
}

export interface IngestResult {
  documentIds: string[]
  taskIds?: string[]
}

export interface IndexingProgress {
  completedIds: string[]
  failedIds: string[]
  total: number
}

export type IndexingProgressCallback = (progress: IndexingProgress) => void

export interface Provider {
  name: string
  prompts?: ProviderPrompts
  concurrency?: ConcurrencyConfig
  initialize(config: ProviderConfig): Promise<void>
  ingest(sessions: UnifiedSession[], options: IngestOptions): Promise<IngestResult>
  awaitIndexing(
    result: IngestResult,
    containerTag: string,
    onProgress?: IndexingProgressCallback
  ): Promise<void>
  search(query: string, options: SearchOptions): Promise<unknown[]>
  clear(containerTag: string): Promise<void>
  /**
   * Opt-in: the provider's document API, for a run whose settings name every request it may send. Benchmark
   * documents are posted as the benchmark's protocol renders them, in order, and every request is recorded by
   * `transport`. A run uses it only when its settings have a table for this provider.
   */
  openDocumentStore?(transport: Transport, settings: DocumentStoreSettings): DocumentStore
}

export interface DocumentStoreSettings {
  /** The provider's own table of the run settings: base URL, key variable, request rate, reference date */
  provider: Record<string, any>
  /** [search]: body fields sent with every search */
  search: Record<string, unknown>
  /** [ingest]: how documents are ordered and waited for, and body fields sent with every document */
  ingest: Record<string, any>
  env: Record<string, string | undefined>
  /** Seconds since the epoch; tests replace it together with `sleep` */
  clock: () => number
  sleep: (seconds: number) => Promise<void>
}

/** One container's documents as the benchmark's protocol renders them, oldest first. */
export interface DocumentContainer {
  key: string
  namespace: string
  supportingContext: string | null
  docs: ProtocolDoc[]
}

/** What was posted to one container. Kept in the run directory and saved after every post. */
export interface IngestRecord {
  unit: string
  namespace: string
  supporting_context: string | null
  docs: Record<string, any>[]
  reposts?: Record<string, any>[]
  ready?: { at: string; docs?: Record<string, unknown> }
}

export interface DocumentStore {
  readonly baseUrl: string
  /** The undocumented header that tells search which date is "now"; null unless the run's settings ask for it */
  readonly referenceDateHeader: string | null
  /** A namespace name from its parts; throws if the result is not a valid namespace */
  namespaceName(...parts: string[]): string
  /** What the run's manifest says about how the provider is reached */
  manifest(): Record<string, unknown>
  /** Departures from the provider's documented API, which the run declares */
  deviations(): string[]
  /** Posts the documents `record` does not hold yet, in order, calling `save` after each */
  ingest(container: DocumentContainer, record: IngestRecord, save: () => void): Promise<void>
  /** Returns once every document of the container is processed, with that state in `record.ready` */
  awaitReady(container: DocumentContainer, record: IngestRecord, save: () => void): Promise<void>
  search(
    namespace: string,
    query: string,
    opts: { tags?: Tags; referenceDate?: string | null }
  ): Promise<CallResult>
  profile(namespace: string, tags?: Tags): Promise<CallResult>
}

export type ProviderName = "supermemory" | "mem0" | "zep" | "filesystem" | "rag" | "evolving-profile"
