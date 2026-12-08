import type { UnifiedSession } from "./unified"
import type { ProviderPrompts } from "./prompts"
import type { ConcurrencyConfig } from "./concurrency"
import type { CallResult, Tags, Transport } from "../protocol/transport"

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
   * Opt-in, for protocol runs (`run --config`): direct access to the provider's document API, with
   * every request recorded by `transport`. Only providers that implement it can run a protocol config.
   */
  openDocumentStore?(transport: Transport, settings: DocumentStoreSettings): DocumentStore
}

export interface DocumentStoreSettings {
  baseUrl: string
  apiKey: string
  /** Requests per minute for this process */
  rpm?: number | null
}

/** A provider's document API as protocol runs use it: one namespace per isolated memory store. */
export interface DocumentStore {
  readonly baseUrl: string
  /**
   * Undocumented header that tells search which date is "now". A run sends it only when its config asks
   * for it, and then lists it as a deviation.
   */
  readonly referenceDateHeader: string
  /** A namespace name from its parts; throws if the result is not a valid namespace */
  namespaceName(...parts: string[]): string
  addDocument(ns: string, body: Record<string, unknown>, tags?: Tags): Promise<CallResult>
  deleteDocuments(ns: string, ids: string[], tags?: Tags): Promise<CallResult>
  getDocument(ns: string, id: string, tags?: Tags): Promise<CallResult>
  listDocuments(
    ns: string,
    opts: { limit?: number; cursor?: string | null; tags?: Tags }
  ): Promise<CallResult>
  search(
    ns: string,
    body: Record<string, unknown>,
    opts: { tags?: Tags; referenceDate?: string | null }
  ): Promise<CallResult>
  profile(ns: string, body?: Record<string, unknown>, tags?: Tags): Promise<CallResult>
}

export type ProviderName = "supermemory" | "mem0" | "zep" | "filesystem" | "rag"
