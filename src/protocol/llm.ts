/**
 * Model-provider clients for protocol runs: OpenAI-compatible chat completions, the OpenAI Responses API,
 * and the Anthropic Messages API.
 *
 * Parameters are passed through exactly as the caller gives them, because the official judges specify
 * exact parameters (model snapshot, temperature, max_tokens). The served model id, system fingerprint and
 * token usage reported by the provider are returned and stored with every call. Requests go over plain
 * HTTP so that the ledger holds exactly what was sent.
 */

import { PyTypeError } from "./pycompat"
import { RateLimiter, type Tags, type Transport } from "./transport"

export interface ChatMessage {
  role: string
  content: unknown
}

export interface ChatResult {
  text: string
  servedModel: string | null
  systemFingerprint: string | null
  finishReason: string | null
  usage: Record<string, unknown> | null
  seq: number
  seqs: number[]
  latencyMs: number
  request: Record<string, unknown>
  /** The provider's full response body */
  raw: Record<string, unknown> | null
}

export interface ChatArgs {
  purpose: string
  model: string
  messages: ChatMessage[]
  params?: Record<string, unknown>
  tags?: Tags
}

export interface ModelClient {
  readonly name: string
  chat(args: ChatArgs): Promise<ChatResult>
  responses(args: {
    purpose: string
    body: Record<string, unknown>
    tags?: Tags
  }): Promise<ChatResult>
}

const str = (v: unknown): string | null => (v === undefined || v === null ? null : (v as string))

/** Completion text from a provider response body (OpenAI chat, OpenAI Responses or Anthropic Messages shape). */
export function extractText(body: unknown): string {
  const b = (body ?? {}) as Record<string, any>
  if ("choices" in b) {
    const text = ((b.choices?.[0] ?? {}).message ?? {}).content
    return typeof text === "string" ? text : ""
  }
  if (Array.isArray(b.output)) {
    // Responses API: message items hold output_text parts
    let out = ""
    for (const item of b.output) {
      if (item.type !== "message") continue
      for (const part of item.content ?? []) if (part.type === "output_text") out += part.text ?? ""
    }
    return out
  }
  if (Array.isArray(b.content)) {
    // Anthropic: thinking blocks are skipped, text blocks concatenated
    let out = ""
    for (const block of b.content) if (block.type === "text") out += block.text ?? ""
    return out
  }
  return ""
}

export class OpenAICompatibleClient implements ModelClient {
  private readonly baseUrl: string
  private readonly headers: Record<string, string>
  private readonly limiter: RateLimiter

  constructor(
    private readonly t: Transport,
    opts: {
      name: string
      baseUrl: string
      apiKey: string
      rpm?: number | null
      modelPrefix?: string
    }
  ) {
    this.name = opts.name
    // A router that serves another lab's models names them with a prefix ("openai/gpt-4o-2024-08-06").
    // The prefix is applied to the model id only; the request recorded in traces is the one actually sent.
    this.modelPrefix = opts.modelPrefix ?? ""
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "")
    this.headers = { Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json" }
    this.limiter = new RateLimiter(opts.rpm)
  }

  readonly name: string
  readonly modelPrefix: string

  async chat({ purpose, model, messages, params, tags }: ChatArgs): Promise<ChatResult> {
    const body: Record<string, unknown> = {
      model: this.modelPrefix + model,
      messages,
      ...(params ?? {}),
    }
    const res = await this.t.request({
      kind: "llm",
      purpose,
      method: "POST",
      url: `${this.baseUrl}/chat/completions`,
      headers: this.headers,
      jsonBody: body,
      tags: { provider: this.name, ...(tags ?? {}) },
      limiter: this.limiter,
      timeout: 600,
    })
    const data = (res.body ?? {}) as Record<string, any>
    const choice = (data.choices ?? [{}])[0] ?? {}
    return {
      text: extractText(data),
      servedModel: str(data.model),
      systemFingerprint: str(data.system_fingerprint),
      finishReason: str(choice.finish_reason),
      usage: data.usage ?? null,
      seq: res.seq,
      seqs: res.seqs,
      latencyMs: res.latencyMs,
      request: body,
      raw: data,
    }
  }

  /**
   * OpenAI Responses API. `body` is sent as given (some official evaluators use this API); only a
   * configured router prefix is added to the model id.
   */
  async responses({
    purpose,
    body,
    tags,
  }: {
    purpose: string
    body: Record<string, unknown>
    tags?: Tags
  }): Promise<ChatResult> {
    const sent =
      this.modelPrefix && "model" in body
        ? { ...body, model: this.modelPrefix + (body.model as string) }
        : body
    const res = await this.t.request({
      kind: "llm",
      purpose,
      method: "POST",
      url: `${this.baseUrl}/responses`,
      headers: this.headers,
      jsonBody: sent,
      tags: { provider: this.name, api: "responses", ...(tags ?? {}) },
      limiter: this.limiter,
      timeout: 600,
    })
    const data = (res.body ?? {}) as Record<string, any>
    return {
      text: extractText(data),
      servedModel: str(data.model),
      systemFingerprint: null,
      finishReason: str(data.status),
      usage: data.usage ?? null,
      seq: res.seq,
      seqs: res.seqs,
      latencyMs: res.latencyMs,
      request: sent,
      raw: data,
    }
  }
}

const ANTHROPIC_VERSION = "2023-06-01"

/**
 * The keyword arguments `Messages.create()` takes in the anthropic SDK (2.10.0) the reported runs used, in the order
 * it puts them on the wire. Any other request field is rejected as the SDK rejects it: with a TypeError, before a
 * request is sent. That SDK has no sampling parameters, so `temperature` must be dropped for Claude readers.
 */
const SDK_FIELDS = [
  "max_tokens",
  "messages",
  "model",
  "cache_control",
  "container",
  "diagnostics",
  "inference_geo",
  "metadata",
  "output_config",
  "service_tier",
  "speed",
  "stop_sequences",
  "stream",
  "system",
  "thinking",
  "tool_choice",
  "tools",
  "user_profile_id",
  "workspace_id",
]
/** Arguments of that call that set SDK behaviour rather than request fields; not supported here */
const SDK_OPTIONS = ["extra_headers", "extra_query", "extra_body", "timeout", "stream"]

/** The request body the SDK sends for these keyword arguments, or the TypeError it raises. */
export function anthropicBody(kwargs: Record<string, unknown>): Record<string, unknown> {
  if (!["max_tokens", "messages", "model"].every((k) => k in kwargs)) {
    throw new PyTypeError(
      "Missing required arguments; Expected either ('max_tokens', 'messages' and 'model') or " +
        "('max_tokens', 'messages', 'model' and 'stream') arguments to be given"
    )
  }
  for (const k of Object.keys(kwargs)) {
    if (!SDK_FIELDS.includes(k) && !SDK_OPTIONS.includes(k)) {
      throw new PyTypeError(`Messages.create() got an unexpected keyword argument '${k}'`)
    }
  }
  for (const k of Object.keys(kwargs)) {
    if (SDK_OPTIONS.includes(k))
      throw new Error(
        `'${k}' is an option of the Python SDK call, not a request field; not supported`
      )
  }
  return Object.fromEntries(SDK_FIELDS.filter((k) => k in kwargs).map((k) => [k, kwargs[k]]))
}

/**
 * Claude through the Anthropic Messages API. System messages are joined into the `system` field. There is
 * no fallback model: if the named reader declines a request, that response stands as the answer.
 */
export class AnthropicClient implements ModelClient {
  private readonly url: string
  private readonly headers: Record<string, string>
  private readonly limiter: RateLimiter

  constructor(
    private readonly t: Transport,
    opts: { name: string; apiKey: string; baseUrl?: string | null; rpm?: number | null }
  ) {
    this.name = opts.name
    this.url = `${(opts.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "")}/v1/messages`
    this.headers = {
      "x-api-key": opts.apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
      "content-type": "application/json",
    }
    this.limiter = new RateLimiter(opts.rpm)
  }

  readonly name: string

  async chat({ purpose, model, messages, params, tags }: ChatArgs): Promise<ChatResult> {
    const system = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content as string)
      .join("\n\n")
    const turns = messages.filter((m) => m.role !== "system")
    const fields: Record<string, unknown> = { model, messages: turns, ...(params ?? {}) }
    if (system) fields.system = system
    const body = anthropicBody(fields)
    const res = await this.t.request({
      kind: "llm",
      purpose,
      method: "POST",
      url: this.url,
      headers: this.headers,
      jsonBody: body,
      tags: { provider: this.name, ...(tags ?? {}) },
      limiter: this.limiter,
      timeout: 600,
    })
    const data = (res.body ?? {}) as Record<string, any>
    return {
      text: extractText(data),
      servedModel: str(data.model),
      systemFingerprint: null,
      finishReason: str(data.stop_reason),
      usage: data.usage ?? null,
      seq: res.seq,
      seqs: res.seqs,
      latencyMs: res.latencyMs,
      request: body,
      raw: data,
    }
  }

  responses(): Promise<ChatResult> {
    throw new Error(
      "the Responses API is an OpenAI endpoint; configure an openai_compatible judge provider"
    )
  }
}
