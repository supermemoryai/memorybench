/**
 * In-process stand-ins for Supermemory and a model provider, for offline tests.
 *
 * They exist to exercise the protocol runner end to end (ledger, retries, freeze rule, traces, scoring,
 * verification) without network access or spend. They follow the documented v5 request and response shapes. They
 * say nothing about how the real service performs, and no number produced with them is a benchmark result.
 */

import type { Fetch } from "../transport"
import { pyEqual, pyRepr, pyRound, pyStrip } from "../pycompat"

export const SM_HOST = "fake.supermemory.test"
export const LLM_HOST = "fake.llm.test"

export interface FakeRequest {
  method: string
  url: URL
  /** the parsed JSON body, or {} */
  body: any
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

export function tokens(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
}

interface StoredDoc {
  body: Record<string, any>
  polls: number
  failed: boolean
  stuck: boolean
}

export interface FakeSupermemoryOptions {
  pollsUntilDone?: number
  /** [path regex, status], consumed in order, one per matching request */
  failPlan?: [string, number][]
  /** document id -> how many posts of it end in status "failed" */
  failingDocs?: Record<string, number>
  /** document id -> how many posts of it never leave "queued" */
  stuckDocs?: Record<string, number>
}

export class FakeSupermemory {
  readonly failingDocs: Record<string, number>
  readonly stuckDocs: Record<string, number>
  readonly deleted: [string, string][] = []
  readonly posts = new Map<string, number>()
  readonly namespaces = new Map<string, Map<string, StoredDoc>>()
  readonly pollsUntilDone: number
  readonly failPlan: [string, number][]
  readonly requests: FakeRequest[] = []

  constructor(opts: FakeSupermemoryOptions = {}) {
    this.failingDocs = { ...(opts.failingDocs ?? {}) }
    this.stuckDocs = { ...(opts.stuckDocs ?? {}) }
    this.pollsUntilDone = opts.pollsUntilDone ?? 1
    this.failPlan = [...(opts.failPlan ?? [])]
  }

  handle(request: FakeRequest): Response {
    this.requests.push(request)
    const path = request.url.pathname
    const method = request.method
    const i = this.failPlan.findIndex(([pattern]) => new RegExp(pattern).test(path))
    if (i >= 0) {
      const [, status] = this.failPlan.splice(i, 1)[0]
      return json(status, { error: "injected failure" })
    }
    const body = request.body
    let m = /^\/ns\/([^/]+)\/document$/.exec(path)
    if (m && method === "POST") {
      const allowed = [
        "content",
        "id",
        "metadata",
        "supportingContext",
        "date",
        "group",
        "taskType",
        "dreaming",
      ]
      const unknown = Object.keys(body).filter((k) => !allowed.includes(k))
      if (unknown.length) return json(400, { error: `unknown keys ${pyRepr(unknown.sort())}` })
      if (!this.namespaces.has(m[1])) this.namespaces.set(m[1], new Map())
      const docs = this.namespaces.get(m[1])!
      const existing = docs.get(body.id)
      if (existing && !existing.failed && pyEqual(existing.body, body)) {
        // as the real service: an unchanged document that has not failed is a duplicate and is ignored
        return json(200, { id: body.id, status: existing.stuck ? "queued" : "done" })
      }
      const key = `${m[1]}\u0000${body.id}`
      const n = (this.posts.get(key) ?? 0) + 1
      this.posts.set(key, n)
      docs.set(body.id, {
        body,
        polls: 0,
        failed: n <= (this.failingDocs[body.id] ?? 0),
        stuck: n <= (this.stuckDocs[body.id] ?? 0),
      })
      return json(200, { id: body.id, status: "queued" })
    }
    if (m && method === "DELETE") {
      const docs = this.namespaces.get(m[1]) ?? new Map<string, StoredDoc>()
      const ids: string[] = body.ids ?? []
      const errors = ids.filter((id) => !docs.has(id)).map((id) => ({ id, error: "not found" }))
      for (const id of ids) {
        if (docs.delete(id)) this.deleted.push([m[1], id])
      }
      return json(200, { count: ids.length - errors.length, errors })
    }
    m = /^\/ns\/([^/]+)\/document\/([^/]+)$/.exec(path)
    if (m && method === "GET") {
      const id = decodeURIComponent(m[2])
      const doc = this.namespaces.get(m[1])?.get(id)
      if (!doc) return json(404, { error: "not found" })
      if (doc.stuck || doc.failed) {
        return json(200, {
          id,
          system: {
            status: doc.stuck ? "queued" : "failed",
            dreamingStatus: "dreaming",
            memoryCount: 0,
          },
        })
      }
      doc.polls += 1
      const done = doc.polls >= this.pollsUntilDone
      return json(200, {
        id,
        system: {
          status: done ? "done" : "embedding",
          dreamingStatus: done ? "done" : "dreaming",
          memoryCount: done ? 1 : 0,
        },
      })
    }
    m = /^\/ns\/([^/]+)\/list\/documents$/.exec(path)
    if (m && method === "POST") {
      const docs = this.namespaces.get(m[1]) ?? new Map<string, StoredDoc>()
      const ids = [...docs.keys()].sort(codePointCompare)
      const limit = Number(request.url.searchParams.get("limit") ?? 10)
      const start = Number(request.url.searchParams.get("cursor") || 0)
      const items = ids.slice(start, start + limit).map((id) => {
        const doc = docs.get(id)!
        doc.polls += 1
        const done = doc.polls >= this.pollsUntilDone
        let system: Record<string, unknown> = {
          status: done ? "done" : "embedding",
          dreamingStatus: done ? "done" : "dreaming",
        }
        if (doc.failed) system = { status: "failed", dreamingStatus: null }
        if (doc.stuck) system = { status: "queued", dreamingStatus: "dreaming" }
        return { id, metadata: doc.body.metadata || {}, system }
      })
      const more = start + limit < ids.length
      return json(200, {
        documents: items,
        chunks: [],
        memories: [],
        pagination: { limit, hasMore: more, nextCursor: more ? String(start + limit) : null },
      })
    }
    m = /^\/ns\/([^/]+)\/search$/.exec(path)
    if (m && method === "POST") {
      const allowed = [
        "query",
        "searchMode",
        "limit",
        "threshold",
        "rerank",
        "rewriteQuery",
        "filter",
        "include",
      ]
      const unknown = Object.keys(body).filter((k) => !allowed.includes(k))
      if (unknown.length) return json(400, { error: `unknown keys ${pyRepr(unknown.sort())}` })
      return json(200, this.search(m[1], body))
    }
    m = /^\/ns\/([^/]+)\/profile$/.exec(path)
    if (m && method === "POST")
      return json(200, { profile: { static: [], dynamic: [], buckets: {} } })
    return json(404, { error: `no route ${method} ${path}` })
  }

  /** Paragraphs that share words with the query, best overlap first. */
  protected scored(
    ns: string,
    query: string
  ): { sim: number; cid: string; text: string; meta: any; docId: string }[] {
    const q = tokens(query)
    const out: { sim: number; cid: string; text: string; meta: any; docId: string }[] = []
    for (const [docId, doc] of this.namespaces.get(ns) ?? []) {
      const content: string = doc.body.content
      const meta = doc.body.metadata || {}
      const paras = content.split("\n").filter((p) => pyStrip(p))
      paras.forEach((para, n) => {
        let overlap = 0
        for (const t of tokens(para)) if (q.has(t)) overlap++
        if (overlap)
          out.push({ sim: overlap / (q.size || 1), cid: `${docId}:${n}`, text: para, meta, docId })
      })
    }
    return out.sort((a, b) => b.sim - a.sim || codePointCompare(a.cid, b.cid))
  }

  protected search(ns: string, body: any): Record<string, unknown> {
    const results = this.scored(ns, body.query)
      .slice(0, body.limit ?? 10)
      .map(({ sim, cid, text, meta }) => ({
        id: cid,
        chunk: text,
        similarity: pyRound(Math.min(sim, 1), 4),
        metadata: meta,
        isLatest: true,
        isInference: false,
        system: { updatedAt: "2026-01-01T00:00:00Z" },
      }))
    return { results, searchTime: 1 }
  }
}

/** `responder(body) -> string` decides the completion text; the default echoes a fixed string. */
export class FakeLLM {
  readonly requests: any[] = []

  constructor(readonly responder: (body: any) => string = () => "ok") {}

  handle(request: FakeRequest): Response {
    const body = request.body
    this.requests.push(body)
    const path = request.url.pathname
    if (path.endsWith("/responses")) {
      const probe = {
        ...body,
        messages: Array.isArray(body.input)
          ? body.input
          : [{ role: "user", content: body.input ?? "" }],
      }
      return json(200, {
        id: `resp-fake-${this.requests.length}`,
        object: "response",
        model: body.model,
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: this.responder(probe) }],
          },
        ],
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      })
    }
    if (path.endsWith("/v1/messages")) {
      return json(200, {
        id: `msg-fake-${this.requests.length}`,
        type: "message",
        role: "assistant",
        model: body.model,
        content: [{ type: "text", text: this.responder(body) }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      })
    }
    const text = this.responder(body)
    return json(200, {
      id: `chatcmpl-fake-${this.requests.length}`,
      model: body.model,
      system_fingerprint: "fp_fake",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })
  }
}

/** A `fetch` that routes the fakes' hosts to them and refuses every other host. */
export function fakeFetch(sm: FakeSupermemory, llm: FakeLLM): Fetch {
  return async (url, init) => {
    const u = new URL(url)
    const text = typeof init.body === "string" ? init.body : ""
    const request: FakeRequest = {
      method: init.method ?? "GET",
      url: u,
      body: text ? JSON.parse(text) : {},
    }
    if (u.host === SM_HOST) return sm.handle(request)
    if (u.host === LLM_HOST) return llm.handle(request)
    return json(599, { error: `offline test: unexpected host ${u.host}` })
  }
}

export function fakeConfig(
  benchmark: string,
  runId: string,
  run: Record<string, unknown> = {}
): Record<string, any> {
  return {
    run: { id: runId, benchmark, namespace_prefix: "offline", ...run },
    supermemory: { base_url: `https://${SM_HOST}`, api_key_env: "FAKE_SM_KEY" },
    providers: { fake: { base_url: `https://${LLM_HOST}/v1`, api_key_env: "FAKE_LLM_KEY" } },
    reader: {
      provider: "fake",
      model: "fake-reader",
      rationale: "offline test double; not a model",
    },
    judge: { provider: "fake" },
    search: { limit: 5 },
    ingest: { poll_seconds: 0, concurrency: 2 },
    transport: { max_attempts: 3, backoff_base: 0 },
  }
}

export const FAKE_ENV = {
  FAKE_SM_KEY: "sm_fake_key_for_offline_tests",
  FAKE_LLM_KEY: "sk-fake-key-for-offline-tests",
}

export function codePointCompare(a: string, b: string): number {
  const x = Array.from(a)
  const y = Array.from(b)
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!
    if (d !== 0) return d
  }
  return x.length - y.length
}
