/**
 * Supermemory's document API for runs under a benchmark's protocol: public, documented v5 endpoints only.
 *
 * Reference: https://supermemory.ai/docs (v5 API reference). Request bodies contain only fields that
 * appear in the public reference. Calls go over plain HTTP rather than through the SDK so that the ledger
 * holds exactly what was exchanged.
 *
 * One undocumented header can be sent, on search calls only, and only when a run's settings ask for
 * it: `x-supermemory-reference-date`. A run that uses it says so in its manifest and its list of
 * deviations, and every such request is in the ledger with the header value. No other undocumented header
 * or field is sent.
 */

import type {
  DocumentContainer,
  DocumentStore,
  DocumentStoreSettings,
  IngestRecord,
} from "../../types/provider"
import type { ProtocolDoc } from "../../types/protocol"
import { truthy } from "../../protocol/context"
import { StageError } from "../../protocol/files"
import { sha256Text } from "../../protocol/ledger"
import { pyRepr } from "../../protocol/pycompat"
import {
  CallFailed,
  RateLimiter,
  type CallResult,
  type Tags,
  type Transport,
} from "../../protocol/transport"

const NAMESPACE_INVALID = /[^a-zA-Z0-9_:-]/gu
/** Documented limit */
const NAMESPACE_MAX = 100
/**
 * Tells search which date to treat as "now" when a query contains a date phrase ("last week", "in April").
 * Without it search uses the real current date, which is wrong for histories dated years in the past.
 */
export const REFERENCE_DATE_HEADER = "x-supermemory-reference-date"

const SEARCH_BODY_FIELDS = new Set([
  "searchMode",
  "limit",
  "threshold",
  "rerank",
  "rewriteQuery",
  "filter",
  "include",
])
const INGEST_BODY_FIELDS = new Set(["dreaming", "taskType"])

/** Parts joined with "-", characters outside [a-zA-Z0-9_:-] replaced by "-"; at most 100 characters. */
export function namespaceName(...parts: string[]): string {
  const name = parts.filter(Boolean).join("-").replace(NAMESPACE_INVALID, "-")
  if (name.length > NAMESPACE_MAX)
    throw new Error(`namespace '${name}' exceeds ${NAMESPACE_MAX} characters`)
  return name
}

/** UTC to the second */
const stamp = (seconds: number): string =>
  new Date(Math.floor(seconds) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")

export class SupermemoryDocuments implements DocumentStore {
  readonly baseUrl: string
  readonly referenceDateHeader: string | null
  private readonly headers: Record<string, string>
  private readonly limiter: RateLimiter
  private readonly searchBody: Record<string, unknown>
  private readonly icfg: Record<string, any>
  private readonly referenceDateRationale: string
  private readonly clock: () => number
  private readonly sleep: (seconds: number) => Promise<void>

  constructor(
    private readonly t: Transport,
    settings: DocumentStoreSettings
  ) {
    const smc = settings.provider
    const keyName = smc.api_key_env ?? "SUPERMEMORY_API_KEY"
    const apiKey = settings.env[keyName]
    if (!apiKey) throw new StageError(`environment variable ${keyName} is not set`)
    this.baseUrl = String(smc.base_url ?? "https://api.supermemory.ai").replace(/\/+$/, "")
    this.headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }
    this.limiter = new RateLimiter(smc.rpm ?? null)
    this.searchBody = settings.search
    this.icfg = settings.ingest
    this.clock = settings.clock
    this.sleep = settings.sleep
    // Optional and always a recorded deviation: tell search which date is "now" for each question.
    const mode = smc.reference_date ?? null
    if (mode !== null && mode !== "question")
      throw new StageError('[supermemory].reference_date must be absent or "question"')
    this.referenceDateRationale = String(smc.reference_date_rationale ?? "")
    if (mode && !this.referenceDateRationale.trim()) {
      throw new StageError(
        "[supermemory].reference_date_rationale is required when reference_date is set"
      )
    }
    this.referenceDateHeader = mode ? REFERENCE_DATE_HEADER : null
    let unknown = Object.keys(this.searchBody).filter((k) => !SEARCH_BODY_FIELDS.has(k))
    if (unknown.length)
      throw new StageError(
        `[search] has fields outside the documented search body: ${pyRepr(unknown.sort())}`
      )
    unknown = Object.keys(this.icfg.body ?? {}).filter((k) => !INGEST_BODY_FIELDS.has(k))
    if (unknown.length)
      throw new StageError(
        `[ingest.body] has fields outside the documented add body: ${pyRepr(unknown.sort())}`
      )
  }

  namespaceName(...parts: string[]): string {
    return namespaceName(...parts)
  }

  manifest(): Record<string, unknown> {
    const header = this.referenceDateHeader
    return {
      supermemory_api: {
        base_url: this.baseUrl,
        surface: header
          ? "public v5 REST endpoints; one undocumented header on search calls: " + header
          : "public v5 REST endpoints only; no undocumented headers or parameters",
        undocumented_search_headers: header ? [header] : [],
      },
    }
  }

  deviations(): string[] {
    if (!this.referenceDateHeader) return []
    return [
      `Search requests carry the header ${this.referenceDateHeader}, which is not part of Supermemory's ` +
        "documented API. It tells search which date to treat as 'now' when a question contains a date " +
        "phrase. Its value is the question's own date where the dataset gives one, otherwise the date of " +
        "the latest document in that namespace; it never depends on the reference answer. Reason: " +
        this.referenceDateRationale,
    ]
  }

  private call(
    purpose: string,
    method: string,
    path: string,
    body: unknown,
    tags?: Tags,
    headers?: Record<string, string>
  ): Promise<CallResult> {
    return this.t.request({
      kind: "supermemory",
      purpose,
      method,
      url: this.baseUrl + path,
      headers: { ...this.headers, ...(headers ?? {}) },
      jsonBody: body,
      tags,
      limiter: this.limiter,
    })
  }

  /** POST /ns/{namespace}/document */
  private addDocument(ns: string, body: Record<string, unknown>, tags?: Tags): Promise<CallResult> {
    return this.call("ingest.add", "POST", `/ns/${ns}/document`, body, tags)
  }

  /** DELETE /ns/{namespace}/document with {"ids": [...]} */
  private deleteDocuments(ns: string, ids: string[], tags?: Tags): Promise<CallResult> {
    return this.call("ingest.delete", "DELETE", `/ns/${ns}/document`, { ids }, tags)
  }

  /** GET /ns/{namespace}/document/{id} */
  private getDocument(ns: string, id: string, tags?: Tags): Promise<CallResult> {
    return this.call("ingest.status", "GET", `/ns/${ns}/document/${id}`, null, tags)
  }

  /** POST /ns/{namespace}/list/documents (pagination goes in the query string) */
  private listDocuments(
    ns: string,
    { limit = 100, cursor, tags }: { limit?: number; cursor?: string | null; tags?: Tags }
  ): Promise<CallResult> {
    const query = `?limit=${limit}` + (cursor ? `&cursor=${cursor}` : "")
    return this.call("ingest.list", "POST", `/ns/${ns}/list/documents${query}`, {}, tags)
  }

  /** POST /ns/{namespace}/search: the query and the run's [search] fields, the same for every question */
  search(
    ns: string,
    query: string,
    { tags, referenceDate }: { tags?: Tags; referenceDate?: string | null }
  ): Promise<CallResult> {
    const headers =
      referenceDate && this.referenceDateHeader
        ? { [this.referenceDateHeader]: referenceDate }
        : undefined
    const body = { query, ...this.searchBody }
    return this.call("search", "POST", `/ns/${ns}/search`, body, tags, headers)
  }

  /** POST /ns/{namespace}/profile */
  profile(ns: string, tags?: Tags): Promise<CallResult> {
    return this.call("profile", "POST", `/ns/${ns}/profile`, {}, tags)
  }

  // ----------------------------------------------------------------------------------------- ingest

  private now(): string {
    return stamp(this.clock())
  }

  private epoch(value: unknown): number {
    const t = Date.parse(String(value))
    return Number.isNaN(t) ? this.clock() : t / 1000
  }

  /** The request body for one document. The same function builds a first post and a re-post. */
  private docBody(container: DocumentContainer, doc: ProtocolDoc): Record<string, unknown> {
    const body: Record<string, unknown> = { id: doc.id, content: doc.content }
    if (doc.date) body.date = doc.date
    if (Object.keys(doc.metadata).length) body.metadata = doc.metadata
    if (container.supportingContext) body.supportingContext = container.supportingContext
    Object.assign(body, this.icfg.body ?? {})
    return body
  }

  /** True when a document counts as processed: memories are waited for unless the run asks for chunks only */
  private isReady(system: Record<string, any>): boolean {
    const memoryStage = (this.icfg.body?.taskType ?? "memory") === "memory"
    return (
      (system.status ?? null) === "done" &&
      ((system.dreamingStatus ?? null) === "done" || !memoryStage)
    )
  }

  async ingest(
    container: DocumentContainer,
    record: IngestRecord,
    save: () => void
  ): Promise<void> {
    // [ingest] max_in_flight: how many consecutive documents of one namespace may be in processing at once.
    // Unset: no limit (documents are posted back to back). wait_for_each = true is the same as 1.
    const icfg = this.icfg
    const maxInFlight = Math.trunc(Number(icfg.max_in_flight || (icfg.wait_for_each ? 1 : 0)))
    const done = new Set(record.docs.map((d) => d.id))
    // document id -> [time of next status request, current interval]
    const polls = new Map<string, [number, number]>()
    for (const doc of container.docs) {
      // Strictly in order: oldest first, one request at a time per namespace
      if (done.has(doc.id)) continue
      if (maxInFlight) {
        // In order of time. With max_in_flight = 1 the previous document is fully processed before the next
        // is sent, as in an application, where sessions arrive hours or days apart. A larger value lets that
        // many documents be in processing at once.
        await this.makeRoom(container, record, save, polls, maxInFlight)
      }
      const res = await this.addDocument(container.namespace, this.docBody(container, doc), {
        unit: container.key,
        doc: doc.id,
      })
      record.docs.push({
        id: doc.id,
        server_id: res.body?.id ?? null,
        initial_status: res.body?.status ?? null,
        content_sha256: sha256Text(doc.content),
        posted_at: this.now(),
        ledger_seq: res.seq,
        attempt_seqs: res.seqs,
      })
      save()
    }
    // Until nothing is in processing
    if (maxInFlight) await this.makeRoom(container, record, save, polls, 1)
  }

  /** Block until fewer than `limit` posted documents of this namespace are still in processing. */
  private async makeRoom(
    container: DocumentContainer,
    record: IngestRecord,
    save: () => void,
    polls: Map<string, [number, number]>,
    limit: number
  ): Promise<void> {
    const first = this.icfg.wait_first_poll_seconds ?? 0
    const interval = this.icfg.wait_poll_seconds ?? 10
    const timeout = (this.icfg.wait_timeout_minutes ?? 60) * 60
    for (;;) {
      const pending = record.docs.filter((e) => !e.ready_at)
      if (pending.length < limit) return
      const nowT = this.clock()
      let asked = false
      let roomOpened = false
      for (const entry of pending) {
        // Oldest first
        const since = this.epoch(entry.reposted_at || entry.posted_at)
        const [due, step] = polls.get(entry.id) ?? [since + first, interval]
        if (due > nowT) continue
        asked = true
        if (await this.checkDocument(container, record, save, entry)) {
          polls.delete(entry.id)
          roomOpened = true
          break // room may have opened; count again
        }
        if (nowT - this.epoch(entry.reposted_at || entry.posted_at) > timeout) {
          throw new StageError(
            `${container.key}: document ${entry.id} was not processed within the wait timeout`
          )
        }
        // A document that is slow is asked about less and less often, so one stuck document does not use up
        // the request budget.
        polls.set(entry.id, [this.clock() + step, Math.min(step * 1.5, 120)])
      }
      if (!roomOpened && !asked) {
        const soonest = Math.min(
          ...pending.map(
            (e) => (polls.get(e.id) ?? [this.epoch(e.reposted_at || e.posted_at) + first, 0])[0]
          )
        )
        await this.sleep(Math.max(0.5, Math.min(soonest - this.clock(), 30)))
      }
    }
  }

  /**
   * One status request for a posted document. True once it is fully processed.
   *
   * Two faults of the service are handled here, both logged in the ledger and in this namespace's ingest
   * record, and both limited to `max_reposts` per document:
   *   - the document is reported `failed`: the identical document is posted again (Supermemory reprocesses a
   *     failed document that is posted again);
   *   - processing has not started `stuck_minutes` after the post (the status is still one of the stages
   *     before `done`): the document is deleted and the identical document is posted again. Posting it again
   *     without deleting would be ignored, because an unchanged document that has not failed is treated as a
   *     duplicate.
   * A document that reached `done` and is still forming memories is never deleted; it is waited for.
   */
  private async checkDocument(
    container: DocumentContainer,
    record: IngestRecord,
    save: () => void,
    entry: Record<string, any>
  ): Promise<boolean> {
    const icfg = this.icfg
    const ns = container.namespace
    const docId: string = entry.server_id || entry.id
    let missing = false
    let seq: number | null
    let system: Record<string, any>
    try {
      const res = await this.getDocument(ns, docId, { unit: container.key, doc: entry.id })
      seq = res.seq
      system = res.body?.system || {}
    } catch (exc) {
      if (!(exc instanceof CallFailed) || exc.status !== 404) throw exc
      // Not there: a stuck document was deleted and the run stopped before it was posted again.
      missing = true
      seq = exc.seqs.length ? exc.seqs[exc.seqs.length - 1] : null
      system = {}
    }
    const status = system.status ?? null
    const dreaming = system.dreamingStatus ?? null
    if (this.isReady(system)) {
      entry.ready_at = this.now()
      entry.ready_seq = seq
      save()
      return true
    }
    record.reposts ??= []
    const tries = record.reposts.filter((r) => r.id === docId)
    const since = this.epoch(entry.reposted_at || entry.posted_at)
    const stuck =
      !missing &&
      status !== "done" &&
      status !== "failed" &&
      this.clock() - since >= (icfg.stuck_minutes ?? 15) * 60
    if (missing || status === "failed" || dreaming === "failed" || stuck) {
      const reason = missing ? "missing" : stuck ? `stuck in ${status ?? "None"}` : "failed"
      if (tries.length >= (icfg.max_reposts ?? 3)) {
        throw new StageError(
          `${container.key}: document ${docId} is ${reason} after ${tries.length} re-post(s) (ledger seq ${seq ?? "None"})`
        )
      }
      const doc = container.docs.find((d) => d.id === entry.id)!
      const note: Record<string, unknown> = {
        id: docId,
        n: tries.length + 1,
        at: this.now(),
        reason,
        reported_seq: seq,
      }
      if (stuck) {
        const gone = await this.deleteDocuments(ns, [docId], { unit: container.key, doc: doc.id })
        note.delete_seq = gone.seq
        const errors = gone.body?.errors
        if (truthy(errors)) {
          throw new StageError(
            `${container.key}: could not delete stuck document ${docId}: ${pyRepr(errors)}`
          )
        }
      }
      const again = await this.addDocument(ns, this.docBody(container, doc), {
        unit: container.key,
        doc: doc.id,
        repost: tries.length + 1,
      })
      Object.assign(note, { ledger_seq: again.seq, attempt_seqs: again.seqs })
      record.reposts.push(note)
      entry.reposted_at = this.now()
      save()
    }
    return false
  }

  // ------------------------------------------------------------------------------------------ await

  async awaitReady(
    container: DocumentContainer,
    record: IngestRecord,
    save: () => void
  ): Promise<void> {
    const icfg = this.icfg
    const ns = container.namespace
    const interval = icfg.poll_seconds ?? 30
    const deadline = this.clock() + (icfg.timeout_minutes ?? 24 * 60) * 60
    const maxReposts = icfg.max_reposts ?? 3
    // Poll with the documented list endpoint (100 documents per page) so that a namespace holding thousands
    // of documents is checked in a few calls. A document absent from the listing is checked directly with
    // GET /ns/{namespace}/document/{id}.
    const wanted = new Set<string>(record.docs.map((d) => d.server_id || d.id))
    const byServer = new Map<string, string>(record.docs.map((d) => [d.server_id || d.id, d.id]))
    const state: Record<string, unknown> = {}
    for (;;) {
      const seen = new Map<string, [Record<string, any>, number]>()
      let cursor: string | null = null
      for (;;) {
        const res = await this.listDocuments(ns, {
          limit: 100,
          cursor,
          tags: { unit: container.key },
        })
        for (const item of res.body?.documents || [])
          seen.set(item.id ?? null, [item.system || {}, res.seq])
        const page = res.body?.pagination || {}
        cursor = page.nextCursor ?? null
        if (!cursor || !truthy("hasMore" in page ? page.hasMore : true)) break
      }
      for (const docId of wanted) {
        if (seen.has(docId)) continue
        const res = await this.getDocument(ns, docId, { unit: container.key, doc: docId })
        seen.set(docId, [res.body?.system || {}, res.seq])
      }
      const pending: string[] = []
      for (const docId of [...wanted].sort()) {
        const [system, seq] = seen.get(docId)!
        const status = system.status ?? null
        const dreaming = system.dreamingStatus ?? null
        if (status === "failed" || dreaming === "failed") {
          // Supermemory reports that it could not process this document. That is a fault of the service, not
          // a result, so the identical document is posted again, a limited number of times. Every re-post is
          // in the ledger and listed in this namespace's ingest record.
          record.reposts ??= []
          const tries = record.reposts.filter((r) => r.id === docId)
          if (tries.length >= maxReposts) {
            throw new StageError(
              `${container.key}: document ${docId} failed processing after ${tries.length} re-post(s) (ledger seq ${seq})`
            )
          }
          const doc = container.docs.find((d) => d.id === docId || byServer.get(docId) === d.id)!
          const res = await this.addDocument(ns, this.docBody(container, doc), {
            unit: container.key,
            doc: doc.id,
            repost: tries.length + 1,
          })
          record.reposts.push({
            id: docId,
            n: tries.length + 1,
            at: this.now(),
            reported_failed_seq: seq,
            ledger_seq: res.seq,
            attempt_seqs: res.seqs,
          })
          save()
          delete state[docId]
          pending.push(docId)
          continue
        }
        if (this.isReady(system)) {
          state[docId] = {
            status,
            dreamingStatus: dreaming,
            memoryCount: system.memoryCount ?? null,
            ledger_seq: seq,
          }
        } else {
          delete state[docId]
          pending.push(docId)
        }
      }
      if (!pending.length) break
      if (this.clock() > deadline)
        throw new StageError(
          `${container.key}: ${pending.length} documents not ready before timeout`
        )
      await this.sleep(interval)
    }
    record.ready = { at: this.now(), docs: state }
    save()
  }
}
