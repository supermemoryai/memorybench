/**
 * HTTP layer of protocol runs. Every attempt, including every retry, is written to the ledger.
 *
 * Retries exist only for infrastructure conditions (connection errors, 408/425/429, 5xx). A response is
 * never retried because of what it says, so the harness cannot re-ask a question until it gets an answer
 * it likes.
 */

import type { Ledger } from "./ledger"
import { pyJsonLoads, pyRound, pySlice } from "./pycompat"

export const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 529])
const REDACTED_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "openai-organization",
  "cookie",
  "set-cookie",
])
const KEPT_RESPONSE_HEADERS = new Set([
  "content-type",
  "date",
  "retry-after",
  "x-request-id",
  "request-id",
  "cf-ray",
  "openai-processing-ms",
  "openai-version",
])

export type Tags = Record<string, unknown>

export class CallFailed extends Error {
  override name = "CallFailed"
  constructor(
    message: string,
    readonly status: number | null,
    readonly seqs: number[],
    readonly body: unknown = null
  ) {
    super(message)
  }
}

export interface CallResult {
  status: number
  body: any
  /** Ledger sequence number of the successful attempt */
  seq: number
  /** Every attempt, in order */
  seqs: number[]
  latencyMs: number
  /** The body exactly as sent on the successful attempt */
  requestBody: unknown
}

/** What one try sent and what came back. */
export interface Attempt {
  request: { method: string; url: string; headers: Record<string, string>; body: unknown }
  status?: number | null
  headers?: Record<string, string> | null
  body?: unknown
  error?: string | null
}

export type Sleep = (seconds: number) => Promise<void>
export const realSleep: Sleep = (s) => new Promise((resolve) => setTimeout(resolve, s * 1000))
export type Fetch = (url: string, init: RequestInit) => Promise<Response>

/** Spaces calls evenly so a run stays under a requests-per-minute budget, on the transport's clock. */
export class RateLimiter {
  private readonly interval: number
  private next = 0

  constructor(rpm?: number | null) {
    this.interval = rpm ? 60 / rpm : 0
  }

  async wait(now: () => number, sleep: Sleep): Promise<void> {
    if (!this.interval) return
    const at = now()
    const slot = Math.max(at, this.next)
    this.next = slot + this.interval
    const delay = slot - at
    if (delay > 0) await sleep(delay)
  }
}

export interface TransportOptions {
  maxAttempts?: number
  backoffBase?: number
  backoffCap?: number
  sleep?: Sleep
  fetch?: Fetch
  /** Seconds on a monotonic clock, for latencies; tests replace it with their virtual clock */
  monotonic?: () => number
}

export class Transport {
  readonly maxAttempts: number
  private readonly backoffBase: number
  private readonly backoffCap: number
  private readonly sleep: Sleep
  private readonly monotonic: () => number
  readonly fetch: Fetch

  constructor(
    readonly ledger: Ledger,
    opts: TransportOptions = {}
  ) {
    this.maxAttempts = opts.maxAttempts ?? 8
    this.backoffBase = opts.backoffBase ?? 1
    this.backoffCap = opts.backoffCap ?? 60
    this.sleep = opts.sleep ?? realSleep
    this.fetch = opts.fetch ?? ((url, init) => fetch(url, init))
    this.monotonic = opts.monotonic ?? (() => performance.now() / 1000)
  }

  request(args: {
    kind: "supermemory" | "llm"
    purpose: string
    method: string
    url: string
    headers: Record<string, string>
    jsonBody?: unknown
    tags?: Tags
    limiter?: RateLimiter
    timeout?: number
  }): Promise<CallResult> {
    const { method, url, headers } = args
    const jsonBody = args.jsonBody ?? null
    const attempt = async (): Promise<Attempt> => {
      const request = { method, url, headers, body: jsonBody }
      try {
        const resp = await this.fetch(url, {
          method,
          headers,
          body: jsonBody === null ? undefined : JSON.stringify(jsonBody),
          redirect: "manual",
          signal: AbortSignal.timeout((args.timeout ?? 300) * 1000),
        })
        return {
          request,
          status: resp.status,
          headers: Object.fromEntries(resp.headers),
          body: await parseBody(resp),
        }
      } catch (err) {
        const e = err as Error
        return { request, error: `${e.name}: ${e.message}` }
      }
    }
    return this.run({
      kind: args.kind,
      purpose: args.purpose,
      tags: args.tags,
      limiter: args.limiter,
      attempt,
    })
  }

  /** Run one logical call. `attempt` performs a single try and reports exactly what was sent and received. */
  async run(args: {
    kind: string
    purpose: string
    tags?: Tags
    limiter?: RateLimiter
    attempt: () => Promise<Attempt>
  }): Promise<CallResult> {
    const seqs: number[] = []
    let lastStatus: number | null = null
    let lastBody: unknown = null
    for (let n = 1; n <= this.maxAttempts; n++) {
      if (args.limiter) await args.limiter.wait(this.monotonic, this.sleep)
      const started = this.monotonic()
      const a = await args.attempt()
      const latencyMs = pyRound((this.monotonic() - started) * 1000, 1)
      const respHeaders: Record<string, string> = {}
      for (const [k, v] of Object.entries(a.headers ?? {})) {
        if (KEPT_RESPONSE_HEADERS.has(k.toLowerCase())) respHeaders[k.toLowerCase()] = v
      }
      const status = a.status ?? null
      const error = a.error ?? null
      const seq = this.ledger.append({
        kind: args.kind,
        purpose: args.purpose,
        tags: args.tags ?? {},
        attempt: n,
        request: { ...a.request, headers: redact(a.request.headers ?? {}) },
        response: { status, headers: respHeaders, body: a.body ?? null },
        latency_ms: latencyMs,
        error,
      })
      seqs.push(seq)
      if (error === null && status !== null && status < 400) {
        return { status, body: a.body ?? null, seq, seqs, latencyMs, requestBody: a.request.body }
      }
      lastStatus = status
      lastBody = a.body ?? null
      const retryable = error !== null || (status !== null && RETRYABLE_STATUS.has(status))
      if (!retryable || n === this.maxAttempts) break
      await this.sleep(this.delay(n, respHeaders))
    }
    throw new CallFailed(
      `${args.kind}/${args.purpose} failed after ${seqs.length} attempt(s); last status ${lastStatus === null ? "None" : lastStatus}`,
      lastStatus,
      seqs,
      lastBody
    )
  }

  private delay(attempt: number, respHeaders: Record<string, string>): number {
    const retryAfter = respHeaders["retry-after"]
    if (retryAfter) {
      const value = Number(retryAfter.trim())
      if (retryAfter.trim() !== "" && Number.isFinite(value))
        return Math.min(value, this.backoffCap)
    }
    return Math.min(this.backoffBase * 2 ** (attempt - 1), this.backoffCap)
  }
}

async function parseBody(resp: Response): Promise<unknown> {
  const text = await resp.text()
  if (!text) return null
  try {
    return pyJsonLoads(text.replace(/^﻿/, ""))
  } catch {
    return { _non_json_text: pySlice(text, 0, 20000) }
  }
}

function redact(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers))
    out[k] = REDACTED_HEADERS.has(k.toLowerCase()) ? "<redacted>" : v
  return out
}
