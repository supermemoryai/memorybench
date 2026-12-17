import { Container, getContainer, type StopParams } from "@cloudflare/containers"
import type * as Cloudflare from "alchemy/Cloudflare"
import { artifactPrefix, nextGeneration, recoveryExhausted } from "./run-state.ts"
import type { App } from "../alchemy.run.ts"
import type {
  ContainerStartPayload,
  RunProgress,
  RunRequest,
  RunStatus,
  StoredRunRecord,
} from "./types.ts"

export type WorkerEnv = Cloudflare.InferEnv<typeof App>

const SAFE_RUN_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const ACTIVE_STATUSES = new Set<RunStatus>(["starting", "fetching", "running", "verifying"])
const HEARTBEAT_SECONDS = 60
const DEFAULT_MAX_RETRIES = 50

const SECRET_ENV_KEYS = [
  "SUPERMEMORY_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_API_KEY",
  "MEM0_API_KEY",
  "ZEP_API_KEY",
  "OPENROUTER_API_KEY",
] as const

interface InternalStartRequest {
  request: RunRequest
  callbackOrigin: string
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

function isSafeRelativePath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\")) return false
  return !path.split("/").some((part) => part === "" || part === "." || part === "..")
}

function runtimeSecretsFromEnv(env: WorkerEnv): Record<string, string> {
  const out: Record<string, string> = {}
  const record = env as unknown as Record<string, string | undefined>
  for (const key of SECRET_ENV_KEYS) {
    const val = record[key]
    if (typeof val === "string" && val.length > 0) out[key] = val
  }
  return out
}

function isBearerAuthorized(request: Request, env: WorkerEnv): boolean {
  const expected = env.RUNNER_AUTH_TOKEN
  if (!expected) return false
  const header = request.headers.get("authorization") ?? ""
  if (!header.startsWith("Bearer ")) return false
  return constantTimeEqual(header.slice(7), expected)
}

function isInternalAuthorized(request: Request, env: WorkerEnv): boolean {
  const expected = env.INTERNAL_SECRET
  if (!expected) return false
  const supplied = request.headers.get("x-internal-secret") ?? ""
  return constantTimeEqual(supplied, expected)
}

export function toContainerCallbackOrigin(origin: string): string {
  try {
    const parsed = new URL(origin)
    if (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1"
    ) {
      parsed.hostname = "host.docker.internal"
      return parsed.origin
    }
  } catch {
    // Keep invalid/non-URL origins unchanged so callers see the original error.
  }
  return origin
}

export class MemoryBenchContainer extends Container<WorkerEnv> {
  defaultPort = 8080
  sleepAfter = "15m"
  enableInternet = true
  pingEndpoint = "health"

  private async loadRecord(): Promise<StoredRunRecord | null> {
    return (await this.ctx.storage.get<StoredRunRecord>("run")) ?? null
  }

  private async saveRecord(record: StoredRunRecord): Promise<void> {
    await this.ctx.storage.put("run", record)
    try {
      await this.env.RUNS_BUCKET.put(
        `runs/${record.request.runId}/record.json`,
        JSON.stringify(record, null, 2),
        { httpMetadata: { contentType: "application/json; charset=utf-8" } }
      )
    } catch {
      // Keep DO storage authoritative even if transient R2 write fails.
    }
  }

  private async launchInContainer(
    record: StoredRunRecord,
    callbackOrigin: string,
    isResume: boolean
  ): Promise<void> {
    await this.startAndWaitForPorts()
    const payload: ContainerStartPayload = {
      generation: record.generation,
      request: isResume ? { ...record.request, force: false } : record.request,
      callbackOrigin: toContainerCallbackOrigin(callbackOrigin),
      internalSecret: this.env.INTERNAL_SECRET,
      runtimeEnv: runtimeSecretsFromEnv(this.env),
    }
    const res = await this.containerFetch("http://container/start", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-secret": this.env.INTERNAL_SECRET,
      },
      body: JSON.stringify(payload),
    })
    if (!res.ok) {
      throw new Error(`container /start failed (${res.status}): ${await res.text()}`)
    }
  }

  private async pollContainerStatus(): Promise<RunProgress | null> {
    try {
      const state = await this.getState()
      if (state.status !== "running" && state.status !== "healthy") return null
      const res = await this.containerFetch("http://container/status", {
        headers: { "x-internal-secret": this.env.INTERNAL_SECRET },
      })
      if (!res.ok) return null
      return (await res.json()) as RunProgress
    } catch {
      return null
    }
  }

  private applyProgress(
    record: StoredRunRecord,
    progress: RunProgress,
    callbackOrigin?: string
  ): StoredRunRecord {
    const next: StoredRunRecord = {
      ...record,
      status: progress.status === "idle" ? record.status : progress.status,
      updatedAt: progress.updatedAt || new Date().toISOString(),
      finishedAt: progress.finishedAt ?? record.finishedAt,
      error: progress.error ?? record.error,
      gitSha: progress.gitSha || record.gitSha,
      verification: progress.verification ?? record.verification,
      summary: progress.summary ?? record.summary,
      lastContainerStatus: progress,
      lastProgressAttempt: progress.checkpointAdvanced
        ? record.attempts
        : record.lastProgressAttempt,
    }
    if (progress.verification?.reportGenerated && callbackOrigin) {
      next.reportUrl = `${callbackOrigin}/reports/${encodeURIComponent(record.request.runId)}/report/index.html`
    }
    return next
  }

  // Prevents container idle-sleep from killing multi-hour BEAM/LongMemEval runs.
  override async onActivityExpired(): Promise<void> {
    const record = await this.loadRecord()
    if (record && ACTIVE_STATUSES.has(record.status)) {
      this.renewActivityTimeout()
      return
    }
    await super.onActivityExpired()
  }

  override async onStop(params: StopParams): Promise<void> {
    const record = await this.loadRecord()
    if (record && ACTIVE_STATUSES.has(record.status)) {
      record.error = `container stopped unexpectedly (exit=${params.exitCode}, reason=${params.reason}); scheduling resume`
      record.updatedAt = new Date().toISOString()
      await this.saveRecord(record)
      await this.schedule(10, "heartbeat")
    }
  }

  // Periodically keeps the container alive and resumes from R2 checkpoint if it was recycled.
  async heartbeat(): Promise<void> {
    const record = await this.loadRecord()
    if (!record || !ACTIVE_STATUSES.has(record.status)) return

    const callbackOrigin = (await this.ctx.storage.get<string>("callbackOrigin")) ?? ""
    this.renewActivityTimeout()

    const containerProgress = await this.pollContainerStatus()
    if (containerProgress && containerProgress.status !== "idle") {
      const updated = this.applyProgress(record, containerProgress, callbackOrigin)
      await this.saveRecord(updated)
      if (ACTIVE_STATUSES.has(updated.status)) {
        await this.schedule(HEARTBEAT_SECONDS, "heartbeat")
      }
      return
    }

    if (recoveryExhausted(record)) {
      record.status = "failed"
      record.error = record.error ?? `container exited after ${record.attempts} attempts`
      record.finishedAt = new Date().toISOString()
      record.updatedAt = record.finishedAt
      await this.saveRecord(record)
      return
    }

    record.attempts += 1
    record.status = "starting"
    record.updatedAt = new Date().toISOString()
    await this.saveRecord(record)
    try {
      await this.launchInContainer(record, callbackOrigin, true)
      await this.schedule(HEARTBEAT_SECONDS, "heartbeat")
    } catch (err) {
      record.error = err instanceof Error ? err.message : String(err)
      record.updatedAt = new Date().toISOString()
      if (recoveryExhausted(record)) {
        record.status = "failed"
        record.finishedAt = record.updatedAt
        await this.saveRecord(record)
      } else {
        await this.saveRecord(record)
        await this.schedule(30, "heartbeat")
      }
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (request.method === "POST" && url.pathname === "/_do/start") {
      const body = (await request.json()) as InternalStartRequest
      const existing = await this.loadRecord()
      if (existing && ACTIVE_STATUSES.has(existing.status)) {
        if (body.request.force)
          return Response.json(
            { error: "cancel the active run before restarting" },
            { status: 409 }
          )
        return Response.json(
          { started: false, alreadyRunning: true, record: existing },
          { status: 200 }
        )
      }
      const now = new Date().toISOString()
      const record: StoredRunRecord = {
        request: body.request,
        generation: nextGeneration(body.request.force, existing),
        status: "starting",
        attempts: 1,
        maxRetries: body.request.maxRetries ?? DEFAULT_MAX_RETRIES,
        createdAt: body.request.force ? now : (existing?.createdAt ?? now),
        updatedAt: now,
        gitSha: body.request.gitSha,
      }
      await this.ctx.storage.put("callbackOrigin", body.callbackOrigin)
      await this.saveRecord(record)

      try {
        await this.launchInContainer(record, body.callbackOrigin, false)
        await this.schedule(HEARTBEAT_SECONDS, "heartbeat")
        return Response.json({ started: true, record }, { status: 202 })
      } catch (err) {
        record.status = "failed"
        record.error = err instanceof Error ? err.message : String(err)
        record.finishedAt = new Date().toISOString()
        record.updatedAt = record.finishedAt
        await this.saveRecord(record)
        return Response.json({ error: record.error, record }, { status: 500 })
      }
    }

    if (request.method === "GET" && url.pathname === "/_do/status") {
      const record = await this.loadRecord()
      if (!record) return Response.json({ error: "run not found" }, { status: 404 })
      if (ACTIVE_STATUSES.has(record.status)) {
        const callbackOrigin = (await this.ctx.storage.get<string>("callbackOrigin")) ?? ""
        const live = await this.pollContainerStatus()
        if (live && live.status !== "idle") {
          const updated = this.applyProgress(record, live, callbackOrigin)
          await this.saveRecord(updated)
          return Response.json(updated)
        }
      }
      return Response.json(record)
    }

    if (request.method === "POST" && url.pathname === "/_do/cancel") {
      const record = await this.loadRecord()
      if (!record) return Response.json({ error: "run not found" }, { status: 404 })
      try {
        const state = await this.getState()
        if (state.status === "running" || state.status === "healthy") {
          await this.containerFetch("http://container/cancel", {
            method: "POST",
            headers: { "x-internal-secret": this.env.INTERNAL_SECRET },
          })
        }
      } catch {
        // Container may already be stopped.
      }
      record.status = "cancelled"
      record.finishedAt = new Date().toISOString()
      record.updatedAt = record.finishedAt
      await this.saveRecord(record)
      await this.stop().catch(() => undefined)
      return Response.json(record)
    }

    return Response.json({ error: "not found" }, { status: 404 })
  }
}

async function currentPrefix(env: WorkerEnv, runId: string): Promise<string> {
  const record = await env.RUNS_BUCKET.get(`runs/${runId}/record.json`)
  return artifactPrefix(runId, (await record?.json<StoredRunRecord>())?.generation)
}

async function handleInternalR2(request: Request, env: WorkerEnv, url: URL): Promise<Response> {
  if (!isInternalAuthorized(request, env)) {
    return Response.json({ error: "unauthorized" }, { status: 401 })
  }
  const match = url.pathname.match(/^\/internal\/runs\/([^/]+)\/(list|files\/(.+))$/)
  if (!match) return Response.json({ error: "invalid internal path" }, { status: 400 })

  const runId = decodeURIComponent(match[1])
  if (!SAFE_RUN_ID.test(runId)) {
    return Response.json({ error: "invalid runId" }, { status: 400 })
  }
  const generation = request.headers.get("x-run-generation") || undefined
  if (generation && !SAFE_RUN_ID.test(generation))
    return new Response("invalid generation", { status: 400 })
  const prefix = artifactPrefix(runId, generation)

  if (match[2] === "list" && request.method === "GET") {
    const files: string[] = []
    let cursor: string | undefined
    while (true) {
      const page = await env.RUNS_BUCKET.list({ prefix, cursor })
      for (const obj of page.objects) {
        files.push(obj.key.slice(prefix.length))
      }
      if (!page.truncated) break
      cursor = page.cursor
    }
    return Response.json({ files })
  }

  const relPath = decodeURIComponent(match[3] ?? "")
  if (!isSafeRelativePath(relPath)) {
    return Response.json({ error: "invalid file path" }, { status: 400 })
  }
  const key = `${prefix}${relPath}`

  if (request.method === "GET") {
    const obj = await env.RUNS_BUCKET.get(key)
    if (!obj) return new Response("not found", { status: 404 })
    const headers = new Headers()
    obj.writeHttpMetadata(headers)
    return new Response(obj.body, { headers })
  }

  if (request.method === "PUT") {
    const contentType = request.headers.get("content-type") ?? "application/octet-stream"
    await env.RUNS_BUCKET.put(key, request.body, { httpMetadata: { contentType } })
    return Response.json({ ok: true, key })
  }

  return Response.json({ error: "method not allowed" }, { status: 405 })
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url)

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, service: "memorybench-runner" })
    }

    if (url.pathname.startsWith("/internal/runs/")) {
      return handleInternalR2(request, env, url)
    }

    const reportMatch = url.pathname.match(/^\/reports\/([^/]+)(?:\/(.*))?$/)
    if (request.method === "GET" && reportMatch) {
      if (env.PUBLIC_REPORTS !== "true" && !isBearerAuthorized(request, env)) {
        return Response.json({ error: "unauthorized" }, { status: 401 })
      }
      const runId = decodeURIComponent(reportMatch[1])
      if (!SAFE_RUN_ID.test(runId)) return new Response("invalid runId", { status: 400 })
      const rel = decodeURIComponent(reportMatch[2] || "report/index.html")
      if (!isSafeRelativePath(rel)) return new Response("invalid path", { status: 400 })
      const prefix = rel === "record.json" ? artifactPrefix(runId) : await currentPrefix(env, runId)
      const obj = await env.RUNS_BUCKET.get(prefix + rel)
      if (!obj) return new Response("not found", { status: 404 })
      const headers = new Headers()
      obj.writeHttpMetadata(headers)
      return new Response(obj.body, { headers })
    }

    if (!isBearerAuthorized(request, env)) {
      return Response.json({ error: "unauthorized" }, { status: 401 })
    }

    if (request.method === "GET" && url.pathname === "/runs") {
      const listed = await env.RUNS_BUCKET.list({ prefix: "runs/", delimiter: "/" })
      const runs = listed.delimitedPrefixes.map((p) => p.replace(/^runs\//, "").replace(/\/$/, ""))
      return Response.json({ runs })
    }

    if (request.method === "POST" && url.pathname === "/runs") {
      const body = (await request.json()) as RunRequest
      if (!body?.runId || !SAFE_RUN_ID.test(body.runId)) {
        return Response.json({ error: "valid runId is required" }, { status: 400 })
      }
      if (!body.benchmark && !body.config) {
        return Response.json({ error: "benchmark or config is required" }, { status: 400 })
      }
      if (body.benchmark === "beam" && body.preset === "published" && !body.config) {
        return Response.json(
          {
            error:
              "For BEAM cloud runs, pass one tier preset (beam100k, beam500k, beam1m, or beam10m) so each tier runs in its own isolated container",
          },
          { status: 400 }
        )
      }
      const callbackOrigin = env.PUBLIC_ORIGIN || url.origin
      const stub = getContainer(env.RUNNER, body.runId)
      return stub.fetch("http://do/_do/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ request: body, callbackOrigin } satisfies InternalStartRequest),
      })
    }

    const runAction = url.pathname.match(/^\/runs\/([^/]+)(?:\/(logs|cancel))?$/)
    if (runAction) {
      const runId = decodeURIComponent(runAction[1])
      if (!SAFE_RUN_ID.test(runId)) {
        return Response.json({ error: "invalid runId" }, { status: 400 })
      }
      const action = runAction[2]
      const stub = getContainer(env.RUNNER, runId)

      if (!action && request.method === "GET") {
        const res = await stub.fetch("http://do/_do/status")
        if (res.status !== 404) return res
        const archived =
          (await env.RUNS_BUCKET.get(`runs/${runId}/record.json`)) ??
          (await env.RUNS_BUCKET.get(`runs/${runId}/status.json`))
        if (!archived) return Response.json({ error: "run not found" }, { status: 404 })
        return new Response(archived.body, {
          headers: { "content-type": "application/json; charset=utf-8" },
        })
      }

      if (action === "logs" && request.method === "GET") {
        const logObj = await env.RUNS_BUCKET.get((await currentPrefix(env, runId)) + "runner.log")
        if (logObj) {
          return new Response(logObj.body, {
            headers: { "content-type": "text/plain; charset=utf-8" },
          })
        }
        const statusRes = await stub.fetch("http://do/_do/status")
        if (!statusRes.ok) return statusRes
        const rec = (await statusRes.json()) as StoredRunRecord
        return new Response((rec.lastContainerStatus?.logTail ?? []).join("\n"), {
          headers: { "content-type": "text/plain; charset=utf-8" },
        })
      }

      if (action === "cancel" && request.method === "POST") {
        return stub.fetch("http://do/_do/cancel", { method: "POST" })
      }
    }

    return Response.json({ error: "not found" }, { status: 404 })
  },
}
