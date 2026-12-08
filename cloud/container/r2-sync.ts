import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "fs"
import { dirname, join, relative, resolve, sep } from "path"
import type { RunProgress } from "../src/types.ts"

export interface SyncClientConfig {
  callbackOrigin: string
  internalSecret: string
  runId: string
  fetchImpl?: typeof fetch
}

export interface FileStamp {
  size: number
  mtimeMs: number
}

function contentTypeFor(relPath: string): string {
  if (relPath.endsWith(".html")) return "text/html; charset=utf-8"
  if (relPath.endsWith(".json")) return "application/json; charset=utf-8"
  if (relPath.endsWith(".jsonl")) return "application/x-ndjson; charset=utf-8"
  if (relPath.endsWith(".css")) return "text/css; charset=utf-8"
  if (relPath.endsWith(".js")) return "application/javascript; charset=utf-8"
  if (relPath.endsWith(".svg")) return "image/svg+xml"
  if (relPath.endsWith(".png")) return "image/png"
  if (relPath.endsWith(".txt") || relPath.endsWith(".log") || relPath.endsWith(".md")) {
    return "text/plain; charset=utf-8"
  }
  return "application/octet-stream"
}

const CONTROL_FILES = new Set(["record.json", "status.json"])

function isSafeRelPath(relPath: string): boolean {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\\")) return false
  return !relPath.split("/").some((part) => part === "" || part === "." || part === "..")
}

function walkFiles(rootDir: string): string[] {
  if (!existsSync(rootDir)) return []
  const out: string[] = []
  const stack = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()!
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        out.push(full)
      }
    }
  }
  return out.sort()
}

export class R2RunSyncClient {
  private readonly baseUrl: string
  private readonly headers: Record<string, string>
  private readonly fetchFn: typeof fetch
  private readonly uploaded = new Map<string, FileStamp>()

  constructor(config: SyncClientConfig) {
    const origin = config.callbackOrigin.replace(/\/+$/, "")
    this.baseUrl = `${origin}/internal/runs/${encodeURIComponent(config.runId)}`
    this.headers = { "x-internal-secret": config.internalSecret }
    this.fetchFn = config.fetchImpl ?? fetch
  }

  // Pulls previously synced run artifacts from R2 so restarts resume from checkpoint.
  async restoreRunDir(runDir: string): Promise<number> {
    const res = await this.fetchFn(`${this.baseUrl}/list`, { headers: this.headers })
    if (res.status === 404) return 0
    if (!res.ok) {
      throw new Error(`R2 list failed (${res.status}): ${await res.text()}`)
    }
    const body = (await res.json()) as { files?: string[] }
    const files = body.files ?? []
    mkdirSync(runDir, { recursive: true })
    const rootResolved = resolve(runDir)
    let restored = 0
    for (const relPath of files) {
      if (!isSafeRelPath(relPath) || CONTROL_FILES.has(relPath)) continue
      const target = resolve(rootResolved, relPath)
      if (!target.startsWith(rootResolved + sep)) continue
      const fileRes = await this.fetchFn(`${this.baseUrl}/files/${encodeURI(relPath)}`, {
        headers: this.headers,
      })
      if (!fileRes.ok) continue
      const bytes = new Uint8Array(await fileRes.arrayBuffer())
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, bytes)
      const st = statSync(target)
      this.uploaded.set(relPath, { size: st.size, mtimeMs: st.mtimeMs })
      restored++
    }
    return restored
  }

  // Uploads any new or modified files in runDir to R2 via the Worker proxy.
  async syncRunDir(runDir: string): Promise<number> {
    if (!existsSync(runDir)) return 0
    const files = walkFiles(runDir)
    let uploadedCount = 0
    for (const fullPath of files) {
      const relPath = relative(runDir, fullPath).split(sep).join("/")
      if (!isSafeRelPath(relPath)) continue
      const st = statSync(fullPath)
      const prev = this.uploaded.get(relPath)
      if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) continue

      const bytes = readFileSync(fullPath)
      const res = await this.fetchFn(`${this.baseUrl}/files/${encodeURI(relPath)}`, {
        method: "PUT",
        headers: {
          ...this.headers,
          "content-type": contentTypeFor(relPath),
        },
        body: bytes,
      })
      if (!res.ok) {
        throw new Error(`R2 upload failed for ${relPath} (${res.status}): ${await res.text()}`)
      }
      this.uploaded.set(relPath, { size: st.size, mtimeMs: st.mtimeMs })
      uploadedCount++
    }
    return uploadedCount
  }

  async uploadStatus(progress: RunProgress): Promise<void> {
    const res = await this.fetchFn(`${this.baseUrl}/files/status.json`, {
      method: "PUT",
      headers: {
        ...this.headers,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(progress, null, 2),
    })
    if (!res.ok) {
      throw new Error(`R2 status upload failed (${res.status}): ${await res.text()}`)
    }
  }
}
