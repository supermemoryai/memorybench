/**
 * Supermemory's document API for protocol runs: public, documented v5 endpoints only.
 *
 * Reference: https://supermemory.ai/docs (v5 API reference). Request bodies contain only fields that
 * appear in the public reference. Calls go over plain HTTP rather than through the SDK so that the ledger
 * holds exactly what was exchanged.
 *
 * One undocumented header can be sent, on search calls only, and only when a run's configuration asks for
 * it: `x-supermemory-reference-date`. A run that uses it says so in its manifest and its list of
 * deviations, and every such request is in the ledger with the header value. No other undocumented header
 * or field is sent.
 */

import type { DocumentStore, DocumentStoreSettings } from "../../types/provider"
import { RateLimiter, type CallResult, type Tags, type Transport } from "../../protocol/transport"

const NAMESPACE_INVALID = /[^a-zA-Z0-9_:-]/gu
/** Documented limit */
const NAMESPACE_MAX = 100
/**
 * Tells search which date to treat as "now" when a query contains a date phrase ("last week", "in April").
 * Without it search uses the real current date, which is wrong for histories dated years in the past.
 */
export const REFERENCE_DATE_HEADER = "x-supermemory-reference-date"

/** Parts joined with "-", characters outside [a-zA-Z0-9_:-] replaced by "-"; at most 100 characters. */
export function namespaceName(...parts: string[]): string {
  const name = parts.filter(Boolean).join("-").replace(NAMESPACE_INVALID, "-")
  if (name.length > NAMESPACE_MAX)
    throw new Error(`namespace '${name}' exceeds ${NAMESPACE_MAX} characters`)
  return name
}

export class SupermemoryDocuments implements DocumentStore {
  readonly baseUrl: string
  readonly referenceDateHeader = REFERENCE_DATE_HEADER
  private readonly headers: Record<string, string>
  private readonly limiter: RateLimiter

  constructor(
    private readonly t: Transport,
    settings: DocumentStoreSettings
  ) {
    this.baseUrl = settings.baseUrl.replace(/\/+$/, "")
    this.headers = {
      Authorization: `Bearer ${settings.apiKey}`,
      "Content-Type": "application/json",
    }
    this.limiter = new RateLimiter(settings.rpm)
  }

  namespaceName(...parts: string[]): string {
    return namespaceName(...parts)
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
  addDocument(ns: string, body: Record<string, unknown>, tags?: Tags): Promise<CallResult> {
    return this.call("ingest.add", "POST", `/ns/${ns}/document`, body, tags)
  }

  /** DELETE /ns/{namespace}/document with {"ids": [...]} */
  deleteDocuments(ns: string, ids: string[], tags?: Tags): Promise<CallResult> {
    return this.call("ingest.delete", "DELETE", `/ns/${ns}/document`, { ids }, tags)
  }

  /** GET /ns/{namespace}/document/{id} */
  getDocument(ns: string, id: string, tags?: Tags): Promise<CallResult> {
    return this.call("ingest.status", "GET", `/ns/${ns}/document/${id}`, null, tags)
  }

  /** POST /ns/{namespace}/list/documents (pagination goes in the query string) */
  listDocuments(
    ns: string,
    { limit = 100, cursor, tags }: { limit?: number; cursor?: string | null; tags?: Tags }
  ): Promise<CallResult> {
    const query = `?limit=${limit}` + (cursor ? `&cursor=${cursor}` : "")
    return this.call("ingest.list", "POST", `/ns/${ns}/list/documents${query}`, {}, tags)
  }

  /** POST /ns/{namespace}/search */
  search(
    ns: string,
    body: Record<string, unknown>,
    { tags, referenceDate }: { tags?: Tags; referenceDate?: string | null }
  ): Promise<CallResult> {
    const headers = referenceDate ? { [REFERENCE_DATE_HEADER]: referenceDate } : undefined
    return this.call("search", "POST", `/ns/${ns}/search`, body, tags, headers)
  }

  /** POST /ns/{namespace}/profile */
  profile(ns: string, body?: Record<string, unknown>, tags?: Tags): Promise<CallResult> {
    return this.call("profile", "POST", `/ns/${ns}/profile`, body ?? {}, tags)
  }
}
