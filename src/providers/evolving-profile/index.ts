import type {
  Provider,
  ProviderConfig,
  IngestOptions,
  IngestResult,
  SearchOptions,
  IndexingProgressCallback,
} from "../../types/provider"
import type { UnifiedSession } from "../../types/unified"
import { logger } from "../../utils/logger"
import { EVOLVING_PROFILE_PROMPTS, type EvolvingProfileSearchResult } from "./prompts"

const DEFAULT_EP_API_URL = "http://127.0.0.1:12088"
const BANK_PREFIX = "mb-ep"
const INGEST_BATCH_SIZE = 3
const MAX_READBACK_DOCS = 10

interface EPRecallItem {
  id?: string
  text?: string
  document_id?: string
  source_document_id?: string
  chunk_id?: string
  score?: number
  timestamp?: string
  metadata?: Record<string, unknown>
}

interface EPRecallResponse {
  results?: EPRecallItem[]
  chunks?: Record<string, { document_id?: string; text?: string }>
}

interface EPDocumentResponse {
  original_text?: string
  content?: string
  text?: string
  timestamp?: string
}

function safeBankId(containerTag: string): string {
  const cleaned = containerTag.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "")
  return cleaned ? `${BANK_PREFIX}-${cleaned.slice(0, 48)}` : `${BANK_PREFIX}-default`
}

function formatSessionContent(session: UnifiedSession): string {
  const lines = session.messages
    .map((m) => {
      const speaker = m.speaker || (m.role === "user" ? "User" : "Assistant")
      const ts = m.timestamp ? `[${m.timestamp}] ` : ""
      return `${ts}${speaker}: ${m.content.trim()}`
    })
    .filter((l) => l.length > 0)

  const headerDate = (session.metadata?.date as string | undefined) || (session.metadata?.formattedDate as string | undefined)
  if (headerDate) {
    return `[Date: ${headerDate}]\n${lines.join("\n")}`
  }
  return lines.join("\n")
}

/**
 * Evolving Profile (EP 6.2+) Memory Provider
 *
 * Connects to a local or self-hosted Evolving Profile Memory API
 * (default: http://127.0.0.1:12088, override via EP_API_URL) with zero cloud
 * dependencies and zero additional packages.
 *
 * Features:
 * - Isolated per-containerTag banks (`mb-ep-<tag>`) cleaned up via `clear()`
 * - Multi-facet recall + chronological `read_source()` original-document readback
 * - Full source-document attribution for anti-hallucination verification
 */
export class EvolvingProfileProvider implements Provider {
  name = "evolving-profile"
  prompts = EVOLVING_PROFILE_PROMPTS
  concurrency = {
    default: 2,
    ingest: 2,
    indexing: 2,
  }

  private apiUrl: string = DEFAULT_EP_API_URL
  private budget: string = "high"
  private maxTokens: number = 6000
  private docOrder: Map<string, Map<string, string>> = new Map()

  async initialize(config: ProviderConfig): Promise<void> {
    this.apiUrl = (config.baseUrl || process.env.EP_API_URL || DEFAULT_EP_API_URL).replace(/\/+$/, "")
    if (typeof config.budget === "string" && config.budget) {
      this.budget = config.budget
    }
    if (typeof config.maxTokens === "number" && config.maxTokens > 0) {
      this.maxTokens = config.maxTokens
    }
    logger.info(`Initialized Evolving Profile provider (${this.apiUrl}, budget=${this.budget})`)
  }

  private bankUrl(containerTag: string): { bankId: string; base: string } {
    const bankId = safeBankId(containerTag)
    return { bankId, base: `${this.apiUrl}/v1/default/banks/${encodeURIComponent(bankId)}` }
  }

  private async httpJson<T>(method: string, url: string, body?: unknown): Promise<T> {
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    if (!res.ok) {
      const errText = await res.text().catch(() => "")
      throw new Error(`EP API ${method} ${url} failed (${res.status}): ${errText.slice(0, 240)}`)
    }
    const raw = await res.text()
    return (raw.trim() ? JSON.parse(raw) : {}) as T
  }

  async ingest(sessions: UnifiedSession[], options: IngestOptions): Promise<IngestResult> {
    const { bankId, base } = this.bankUrl(options.containerTag)
    let orderMap = this.docOrder.get(bankId)
    if (!orderMap) {
      orderMap = new Map()
      this.docOrder.set(bankId, orderMap)
    }

    const items = sessions.map((session, idx) => {
      const dateStr =
        (session.metadata?.date as string | undefined) ||
        (session.metadata?.formattedDate as string | undefined) ||
        session.messages[0]?.timestamp
      orderMap!.set(session.sessionId, dateStr || String(idx).padStart(6, "0"))
      return {
        content: formatSessionContent(session),
        document_id: session.sessionId,
        context: `Session ${session.sessionId}`,
        ...(dateStr ? { timestamp: dateStr } : {}),
      }
    })

    const documentIds: string[] = []
    for (let i = 0; i < items.length; i += INGEST_BATCH_SIZE) {
      const batch = items.slice(i, i + INGEST_BATCH_SIZE)
      await this.httpJson("POST", `${base}/memories`, { items: batch, async: false })
      for (const item of batch) {
        documentIds.push(item.document_id)
      }
    }

    return { documentIds }
  }

  async awaitIndexing(
    result: IngestResult,
    _containerTag: string,
    onProgress?: IndexingProgressCallback
  ): Promise<void> {
    // Synchronous ingestion (async: false) completes indexing before returning
    onProgress?.({
      completedIds: result.documentIds,
      failedIds: [],
      total: result.documentIds.length,
    })
  }

  private async readSource(base: string, docId: string): Promise<{ text: string; date?: string }> {
    try {
      const resp = await this.httpJson<EPDocumentResponse>(
        "GET",
        `${base}/documents/${encodeURIComponent(docId)}`
      )
      const text = String(resp.original_text || resp.content || resp.text || "").trim()
      return { text, date: resp.timestamp }
    } catch {
      return { text: "" }
    }
  }

  async search(query: string, options: SearchOptions): Promise<unknown[]> {
    const { bankId, base } = this.bankUrl(options.containerTag)
    const limit = options.limit ?? 10

    const stop = new Set([
      "what", "when", "where", "who", "why", "how", "did", "does", "do",
      "is", "are", "was", "were", "the", "a", "an", "to", "of", "in",
      "on", "for", "with", "about", "and", "or", "has", "have", "had",
      "from", "that", "this", "her", "his", "their", "she", "he", "they",
    ])
    const kws = (query.match(/[A-Za-z0-9+'-]+/g) || []).filter(
      (w) => !stop.has(w.toLowerCase()) && w.length > 1
    )
    const kwQuery = kws.length > 0 ? kws.slice(0, 10).join(" ") : query
    const facets = [
      query,
      kwQuery,
      `dates, events, places, preferences, updates, and timeline for: ${kwQuery.slice(0, 180)}`,
    ]
    const weights = [1.8, 1.4, 1.0]

    const seenIds = new Set<string>()
    const recalled: EPRecallItem[] = []
    const docScores = new Map<string, number>()

    for (let fIdx = 0; fIdx < facets.length; fIdx++) {
      const resp = await this.httpJson<EPRecallResponse>("POST", `${base}/memories/recall`, {
        query: facets[fIdx],
        budget: this.budget,
        max_tokens: this.maxTokens,
        include: { chunks: { max_tokens: 4000 } },
      })
      const weight = weights[fIdx]
      const chunks = resp.chunks || {}
      const items = resp.results || []
      for (let rank = 0; rank < items.length; rank++) {
        const item = items[rank]
        const rid = String(item.id || `${fIdx}:${rank}`)
        if (!seenIds.has(rid)) {
          seenIds.add(rid)
          recalled.push(item)
        }
        let did = item.document_id || item.source_document_id
        if (!did && item.chunk_id && chunks[item.chunk_id]?.document_id) {
          did = chunks[item.chunk_id].document_id
        }
        if (did) {
          docScores.set(did, (docScores.get(did) || 0) + weight / (rank + 1))
        }
      }
      for (const cobj of Object.values(chunks)) {
        if (cobj?.document_id) {
          docScores.set(cobj.document_id, (docScores.get(cobj.document_id) || 0) + 0.35 * weight)
        }
      }
    }

    const results: EvolvingProfileSearchResult[] = []

    // Chronological read_source() original-document readback for top-scoring source docs
    if (docScores.size > 0) {
      const orderMap = this.docOrder.get(bankId)
      const topDocIds = [...docScores.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, Math.min(limit, MAX_READBACK_DOCS))
        .map(([did]) => did)
        .sort((a, b) => (orderMap?.get(a) || a).localeCompare(orderMap?.get(b) || b))

      for (const did of topDocIds) {
        const src = await this.readSource(base, did)
        if (src.text) {
          results.push({
            id: did,
            documentId: did,
            content: src.text,
            source: "read_source",
            score: docScores.get(did),
            date: src.date || orderMap?.get(did),
          })
        }
      }
    }

    // Backfill remaining slots with recalled memory snippets
    for (const item of recalled) {
      if (results.length >= limit) break
      const text = String(item.text || "").trim()
      if (!text) continue
      results.push({
        id: String(item.id || results.length),
        documentId: item.document_id || item.source_document_id,
        content: text,
        source: "recall",
        score: item.score,
        date: item.timestamp,
        metadata: item.metadata,
      })
    }

    return results
  }

  async clear(containerTag: string): Promise<void> {
    const { bankId, base } = this.bankUrl(containerTag)
    try {
      await this.httpJson("DELETE", base)
      logger.info(`Cleared Evolving Profile bank: ${bankId}`)
    } catch (e) {
      logger.warn(`Failed to clear Evolving Profile bank ${bankId}: ${e}`)
    }
    this.docOrder.delete(bankId)
  }
}

export default EvolvingProfileProvider
