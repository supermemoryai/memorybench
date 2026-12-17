import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
  writeSync,
} from "fs"
import { dirname, join, relative, resolve, sep } from "path"
import type { RunProgress } from "../src/types.ts"

export interface SyncClientConfig {
  callbackOrigin: string
  internalSecret: string
  runId: string
  fetchImpl?: typeof fetch
  generation?: string
  chunkMaxBytes?: number
}

export interface FileStamp {
  size: number
  mtimeMs: number
  progress: number
}

// Count durable work, not writes. Rewriting a question after every crash or updating
// a poll timestamp must not reset the retry budget.
function checkpointProgress(relPath: string, bytes: Uint8Array): number {
  if (relPath === "freeze.json") return 1
  if (relPath.startsWith("v2_state/history-"))
    return JSON.parse(new TextDecoder().decode(bytes)).ready
  if (/^v2_state\/(prompt|answer|result)-\d+\.json$/.test(relPath)) return 1
  if (!/^(ingest|questions)\/.+\.json$/.test(relPath)) return 0
  const data = JSON.parse(new TextDecoder().decode(bytes))
  if (relPath.startsWith("questions/")) {
    return data.status === "judged" ? 2 : data.status === "answered" ? 1 : 0
  }
  const docs: { ready_at?: string }[] = data.docs ?? []
  return docs.length + docs.filter((doc) => doc.ready_at).length + (data.ready ? 1 : 0)
}

interface AppendSyncState {
  syncedBytes: number
  nextChunk: number
}

const DEFAULT_CHUNK_MAX_BYTES = 16 * 1024 * 1024
const APPEND_ONLY_FILES = new Set(["ledger.jsonl"])
const CHUNK_DIR_SUFFIX = ".chunks"
const CHUNK_PATH_RE = /^(.+)\.chunks\/(\d+)\.part$/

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
  checkpointAdvanced = false
  private readonly baseUrl: string
  private readonly headers: Record<string, string>
  private readonly fetchFn: typeof fetch
  private readonly chunkMaxBytes: number
  private readonly uploaded = new Map<string, FileStamp>()
  private readonly appendState = new Map<string, AppendSyncState>()

  constructor(config: SyncClientConfig) {
    const origin = config.callbackOrigin.replace(/\/+$/, "")
    this.baseUrl = `${origin}/internal/runs/${encodeURIComponent(config.runId)}`
    this.headers = { "x-internal-secret": config.internalSecret }
    if (config.generation) this.headers["x-run-generation"] = config.generation
    this.fetchFn = config.fetchImpl ?? fetch
    this.chunkMaxBytes = config.chunkMaxBytes ?? DEFAULT_CHUNK_MAX_BYTES
  }

  // Retry one idempotent GET, including the body read. A dropped stream must not
  // append half a chunk or restart a multi-gigabyte download from part one.
  private async read(path: string): Promise<Uint8Array> {
    const attempts = 4
    for (let attempt = 1; ; attempt++) {
      let response: Response | undefined
      try {
        response = await this.fetchFn(this.baseUrl + "/" + path, {
          headers: this.headers,
          signal: AbortSignal.timeout(60_000),
        })
        if (response.ok) return new Uint8Array(await response.arrayBuffer())
        await response.body?.cancel()
      } catch (cause) {
        if (attempt === attempts) throw new Error("R2 read failed for " + path, { cause })
      }

      const status = response?.status
      if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        throw new Error("R2 read failed for " + path + " (" + status + ")")
      }
      if (attempt === attempts) {
        throw new Error(
          "R2 read failed for " + path + " (" + status + ") after " + attempts + " attempts"
        )
      }
      const retryAfter = Number(response?.headers.get("retry-after") ?? NaN)
      const delay =
        Number.isFinite(retryAfter) && retryAfter >= 0
          ? Math.min(retryAfter * 1000, 15_000)
          : 500 * 2 ** (attempt - 1)
      await Bun.sleep(delay)
    }
  }

  private readFile(relPath: string) {
    return this.read("files/" + encodeURI(relPath))
  }

  // Even a new run gets a valid, empty listing. A missing or invalid list is not a fresh run.
  async restoreRunDir(runDir: string): Promise<number> {
    const { files } = JSON.parse(new TextDecoder().decode(await this.read("list"))) as {
      files: string[]
    }
    if (!Array.isArray(files)) throw new Error("Invalid R2 listing")
    mkdirSync(runDir, { recursive: true })
    const rootResolved = resolve(runDir)

    const chunkGroups = new Map<string, { num: number; relPath: string }[]>()
    const regularFiles: string[] = []
    for (const relPath of files) {
      if (!isSafeRelPath(relPath) || CONTROL_FILES.has(relPath)) continue
      const match = relPath.match(CHUNK_PATH_RE)
      if (match) {
        const base = match[1]
        const num = Number(match[2])
        if (isSafeRelPath(base) && Number.isFinite(num)) {
          const group = chunkGroups.get(base) ?? []
          group.push({ num, relPath })
          chunkGroups.set(base, group)
        }
        continue
      }
      regularFiles.push(relPath)
    }

    let restored = 0
    for (const [baseRelPath, chunks] of chunkGroups) {
      const target = resolve(rootResolved, baseRelPath)
      if (!target.startsWith(rootResolved + sep)) continue
      chunks.sort((a, b) => a.num - b.num)
      if (chunks.some((chunk, i) => chunk.num !== i + 1)) {
        throw new Error("Missing or duplicate ledger chunk")
      }
      // A pre-chunking deployment wrote the initial ledger as one file.
      // The first chunk created after a resume starts at that file's end.
      if (regularFiles.includes(baseRelPath)) chunks.unshift({ num: 0, relPath: baseRelPath })
      mkdirSync(dirname(target), { recursive: true })
      let totalBytes = 0
      let maxNum = 0
      const fd = openSync(target, "w")
      try {
        for (const chunk of chunks) {
          const bytes = await this.readFile(chunk.relPath)
          if (bytes.length > 0) {
            let offset = 0
            while (offset < bytes.length)
              offset += writeSync(fd, bytes, offset, bytes.length - offset)
            totalBytes += bytes.length
          }
          if (chunk.num > maxNum) maxNum = chunk.num
        }
      } finally {
        closeSync(fd)
      }
      this.appendState.set(baseRelPath, { syncedBytes: totalBytes, nextChunk: maxNum + 1 })
      restored++
    }

    for (const relPath of regularFiles) {
      if (chunkGroups.has(relPath)) continue
      const target = resolve(rootResolved, relPath)
      if (!target.startsWith(rootResolved + sep)) continue
      const bytes = await this.readFile(relPath)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, bytes)
      const st = statSync(target)
      if (APPEND_ONLY_FILES.has(relPath)) {
        this.appendState.set(relPath, { syncedBytes: st.size, nextChunk: 1 })
      } else {
        this.uploaded.set(relPath, {
          size: st.size,
          mtimeMs: st.mtimeMs,
          progress: checkpointProgress(relPath, bytes),
        })
      }
      restored++
    }
    return restored
  }

  private async syncAppendOnlyFile(
    fullPath: string,
    relPath: string,
    size: number
  ): Promise<number> {
    const state = this.appendState.get(relPath) ?? { syncedBytes: 0, nextChunk: 1 }
    if (size === state.syncedBytes) return 0
    if (size < state.syncedBytes) {
      throw new Error("Ledger shrank during sync. Start a fresh run instead of overwriting chunks.")
    }
    let uploadedChunks = 0
    const fd = openSync(fullPath, "r")
    try {
      while (state.syncedBytes < size) {
        const len = Math.min(this.chunkMaxBytes, size - state.syncedBytes)
        const buf = Buffer.allocUnsafe(len)
        const bytesRead = readSync(fd, buf, 0, len, state.syncedBytes)
        if (bytesRead <= 0) break
        const slice = bytesRead === len ? buf : buf.subarray(0, bytesRead)
        const chunkRel = `${relPath}${CHUNK_DIR_SUFFIX}/${String(state.nextChunk).padStart(6, "0")}.part`
        const res = await this.fetchFn(`${this.baseUrl}/files/${encodeURI(chunkRel)}`, {
          method: "PUT",
          headers: {
            ...this.headers,
            "content-type": "application/octet-stream",
          },
          body: slice,
        })
        if (!res.ok) {
          throw new Error(`R2 upload failed for ${chunkRel} (${res.status}): ${await res.text()}`)
        }
        state.syncedBytes += bytesRead
        state.nextChunk += 1
        uploadedChunks++
      }
    } finally {
      closeSync(fd)
    }
    this.appendState.set(relPath, state)
    return uploadedChunks
  }

  // Uploads any new or modified files in runDir to R2 via the Worker proxy.
  async syncRunDir(runDir: string): Promise<number> {
    if (!existsSync(runDir)) return 0
    const files = walkFiles(runDir)
    let uploadedCount = 0
    for (const fullPath of files) {
      const relPath = relative(runDir, fullPath).split(sep).join("/")
      if (!isSafeRelPath(relPath) || CHUNK_PATH_RE.test(relPath) || relPath.endsWith(".tmp"))
        continue
      const st = statSync(fullPath)
      if (APPEND_ONLY_FILES.has(relPath)) {
        uploadedCount += await this.syncAppendOnlyFile(fullPath, relPath, st.size)
        continue
      }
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
      const progress = checkpointProgress(relPath, bytes)
      this.uploaded.set(relPath, { size: st.size, mtimeMs: st.mtimeMs, progress })
      if (progress > (prev?.progress ?? 0)) this.checkpointAdvanced = true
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
