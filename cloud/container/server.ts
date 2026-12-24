import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs"
import { join, resolve } from "path"
import type {
  ContainerStartPayload,
  RunProgress,
  RunRequest,
  VerificationSummary,
} from "../src/types.ts"
import { R2RunSyncClient } from "./r2-sync.ts"

const MAX_LOG_TAIL_LINES = 200
const DEFAULT_SYNC_INTERVAL_MS = 30_000

const BENCHMARK_PIN_SOURCES: Record<string, string[]> = {
  locomo: ["locomo", "locomo_driver", "mem0_locomo_judge", "mem0_locomo_support"],
  longmemeval: ["longmemeval_code", "longmemeval_data"],
  beam: ["beam_code", "beam_chats"],
  atmbench: ["atm_code", "atm_data"],
}

const PYTHON_PROTOCOL_BENCHMARKS = new Set(["beam", "longmemeval", "locomo", "atmbench"])

function normalizeBenchmarkName(name: string): string {
  const lower = name.trim().toLowerCase()
  if (lower === "longmemeval_s" || lower === "longmemeval_m") return "longmemeval"
  if (lower === "longmemeval_v2" || lower === "lme-v2" || lower === "lme_v2")
    return "longmemeval-v2"
  if (lower === "atm_bench") return "atmbench"
  return lower
}

export function sourcesForBenchmark(benchmark: string): string[] {
  return BENCHMARK_PIN_SOURCES[normalizeBenchmarkName(benchmark)] ?? []
}

export function inferBenchmarkFromConfig(configPath: string | undefined, repoRoot: string): string {
  if (!configPath) return ""
  const full = resolve(repoRoot, configPath)
  if (existsSync(full)) {
    try {
      const content = readFileSync(full, "utf8")
      const match = content.match(/^\s*benchmark\s*=\s*["']([^"']+)["']/m)
      if (match?.[1]) return normalizeBenchmarkName(match[1])
    } catch {
      // Fall through to path heuristic.
    }
  }
  const lower = configPath.toLowerCase()
  for (const name of Object.keys(BENCHMARK_PIN_SOURCES)) {
    if (lower.includes(name)) return name
  }
  return ""
}

export function shouldUsePythonProtocolRunner(req: RunRequest, repoRoot: string): boolean {
  const benchmark = normalizeBenchmarkName(
    req.benchmark || inferBenchmarkFromConfig(req.config, repoRoot)
  )
  if (!PYTHON_PROTOCOL_BENCHMARKS.has(benchmark)) return false
  return !req.provider || req.provider === "supermemory" || req.provider === "lexical"
}

export function resolvePythonConfigPath(req: RunRequest, repoRoot: string): string {
  if (req.config) return req.config
  const benchmark = normalizeBenchmarkName(
    req.benchmark || inferBenchmarkFromConfig(req.config, repoRoot)
  )
  if (benchmark === "longmemeval") {
    const preset = !req.preset || req.preset === "published" ? "lme" : req.preset
    return `src/benchmarks/longmemeval/configs/${preset}.toml`
  }
  if (benchmark === "locomo") {
    const preset = !req.preset || req.preset === "published" ? "locomo" : req.preset
    return `src/benchmarks/locomo/configs/${preset}.toml`
  }
  if (benchmark === "atmbench") {
    const preset = !req.preset || req.preset === "published" ? "atm" : req.preset
    return `src/benchmarks/atmbench/configs/${preset}.toml`
  }
  if (benchmark === "beam") {
    if (req.preset && req.preset !== "published") {
      return `src/benchmarks/beam/configs/${req.preset}.toml`
    }
    const tier =
      typeof req.benchmarkConfig?.tier === "string"
        ? req.benchmarkConfig.tier.toLowerCase()
        : "100k"
    return `src/benchmarks/beam/configs/beam${tier}.toml`
  }
  throw new Error(`No Python protocol config mapping for benchmark '${req.benchmark}'`)
}

export function inferBeamTierPrefix(
  req: RunRequest,
  configPath: string,
  repoRoot: string
): string | undefined {
  if (typeof req.benchmarkConfig?.tier === "string" && req.benchmarkConfig.tier.trim()) {
    return `chats/${req.benchmarkConfig.tier.trim()}/`
  }
  const full = resolve(repoRoot, configPath)
  if (existsSync(full)) {
    try {
      const content = readFileSync(full, "utf8")
      const match = content.match(/^\s*tier\s*=\s*["']([^"']+)["']/m)
      if (match?.[1]) return `chats/${match[1].trim()}/`
    } catch {
      // Fall through to full fetch if config cannot be read.
    }
  }
  return undefined
}

export function isLongMemEvalV2Request(req: RunRequest, repoRoot: string): boolean {
  const benchmark = normalizeBenchmarkName(
    req.benchmark || inferBenchmarkFromConfig(req.config, repoRoot)
  )
  return benchmark === "longmemeval-v2"
}

export function buildLongMemEvalV2CliArgs(req: RunRequest, runDir: string): string[] {
  const cfg = req.benchmarkConfig ?? {}
  const domain = typeof cfg.domain === "string" && cfg.domain.trim() ? cfg.domain.trim() : "web"
  const tier = typeof cfg.tier === "string" && cfg.tier.trim() ? cfg.tier.trim() : "small"
  const isSmoke = cfg.smoke === true || req.preset === "smoke"
  const args = [
    "src/benchmarks/longmemeval-v2/run.py",
    "--domain",
    domain,
    "--tier",
    tier,
    "--output",
    runDir,
    "--allow-existing",
  ]
  if (isSmoke) {
    args.push("--smoke")
  } else if (typeof req.limit === "number") {
    args.push("--limit", String(req.limit))
  } else {
    args.push("--all")
  }
  if (req.answeringModel) args.push("--answering-model", req.answeringModel)
  if (req.judge) args.push("--judge", req.judge)
  if (typeof cfg.questionTypes === "string" && cfg.questionTypes.trim()) {
    args.push("--question-types", cfg.questionTypes.trim())
  }
  if (typeof cfg.searchLimit === "number") args.push("--search-limit", String(cfg.searchLimit))
  if (cfg.includeRelated === true) args.push("--include-related")
  if (typeof cfg.pollInterval === "number") args.push("--poll-interval", String(cfg.pollInterval))
  return args
}

export function buildPythonRunCliArgs(
  req: RunRequest,
  runsDir: string,
  repoRoot: string
): string[] {
  const configPath = resolvePythonConfigPath(req, repoRoot)
  const args = [
    "-m",
    "protocol.cli",
    "run",
    "-c",
    configPath,
    "-r",
    req.runId,
    "--runs-dir",
    runsDir,
  ]
  if (typeof req.limit === "number") args.push("--limit", String(req.limit))
  if (req.provider === "lexical") args.push("--provider", req.provider)
  if (req.benchmarkConfig) args.push("--benchmark-config", JSON.stringify(req.benchmarkConfig))
  if (req.answeringModel) args.push("--answering-model", req.answeringModel)
  if (req.judge) args.push("--judge", req.judge)
  return args
}

export interface ContainerServerOptions {
  repoRoot?: string
  runsDir?: string
  syncIntervalMs?: number
  gitSha?: string
  fetchImpl?: typeof fetch
  skipDatasetFetch?: boolean
  pythonBin?: string
}

interface SubprocessResult {
  exitCode: number
  output: string
}

export function createContainerApp(options: ContainerServerOptions = {}) {
  const repoRoot = resolve(options.repoRoot ?? process.cwd())
  const runsRoot = resolve(options.runsDir ?? join(repoRoot, "data", "runs"))
  const syncIntervalMs = options.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS
  const gitSha = options.gitSha ?? process.env.MEMORYBENCH_GIT_SHA ?? "dev"
  const pythonBin = options.pythonBin ?? process.env.PROTOCOL_PYTHON ?? "python3"
  const lmev2PythonBin =
    options.pythonBin ?? process.env.LMEV2_PYTHON ?? "/opt/lmev2-venv/bin/python"

  let activeSecret: string | null = null
  let activeChild: ReturnType<typeof Bun.spawn> | null = null
  let activeSync: R2RunSyncClient | null = null
  let activeRunDir: string | null = null
  let syncTimer: ReturnType<typeof setInterval> | null = null
  let syncInFlight: Promise<void> | null = null
  let activeTask: Promise<void> | null = null
  let cancelRequested = false

  let progress: RunProgress | null = null

  function appendLog(line: string, logPath?: string): void {
    const trimmed = line.replace(/\r$/, "")
    if (!trimmed) return
    if (progress) {
      progress.logTail.push(trimmed)
      if (progress.logTail.length > MAX_LOG_TAIL_LINES) {
        progress.logTail.splice(0, progress.logTail.length - MAX_LOG_TAIL_LINES)
      }
      progress.updatedAt = new Date().toISOString()
    }
    if (logPath) {
      try {
        appendFileSync(logPath, `${trimmed}\n`, "utf8")
      } catch {
        // Ignore transient log write errors during shutdown.
      }
    }
  }

  async function runSubprocess(
    cmd: string[],
    env: Record<string, string | undefined>,
    logPath?: string,
    trackActive = false
  ): Promise<SubprocessResult> {
    const child = Bun.spawn(cmd, {
      cwd: repoRoot,
      env,
      stdout: "pipe",
      stderr: "pipe",
    })
    if (trackActive) activeChild = child

    const chunks: string[] = []
    async function drain(stream: ReadableStream<Uint8Array> | null): Promise<void> {
      if (!stream) return
      const reader = stream.getReader()
      const decoder = new TextDecoder()
      let buf = ""
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const text = decoder.decode(value, { stream: true })
        chunks.push(text)
        buf += text
        let nl = buf.indexOf("\n")
        while (nl >= 0) {
          appendLog(buf.slice(0, nl), logPath)
          buf = buf.slice(nl + 1)
          nl = buf.indexOf("\n")
        }
      }
      if (buf.length > 0) appendLog(buf, logPath)
    }

    await Promise.all([drain(child.stdout), drain(child.stderr)])
    const exitCode = await child.exited
    if (trackActive && activeChild === child) activeChild = null
    return { exitCode, output: chunks.join("") }
  }

  function runPythonSubprocess(
    pyArgs: string[],
    env: Record<string, string | undefined>,
    logPath?: string,
    trackActive = false
  ): Promise<SubprocessResult> {
    return runSubprocess([pythonBin, ...pyArgs], env, logPath, trackActive)
  }

  async function flushSync(waitForInFlight = false): Promise<void> {
    if (syncInFlight) {
      if (!waitForInFlight) return
      await syncInFlight
    }
    if (!activeSync || !activeRunDir || !progress) return
    const run = (async () => {
      try {
        if (!existsSync(activeRunDir!) && progress!.logTail.length > 0) {
          mkdirSync(activeRunDir!, { recursive: true })
          writeFileSync(
            join(activeRunDir!, "runner.log"),
            `${progress!.logTail.join("\n")}\n`,
            "utf8"
          )
        }
        const uploaded = await activeSync!.syncRunDir(activeRunDir!)
        progress!.syncedFiles += uploaded
        progress!.checkpointAdvanced = activeSync!.checkpointAdvanced
        progress!.lastSyncAt = new Date().toISOString()
        progress!.updatedAt = progress!.lastSyncAt
        await activeSync!.uploadStatus(progress!)
      } catch (err) {
        appendLog(`[cloud-sync] warning: ${err instanceof Error ? err.message : String(err)}`)
      }
    })()
    syncInFlight = run
    try {
      await run
    } finally {
      if (syncInFlight === run) syncInFlight = null
    }
  }

  async function executeRun(payload: ContainerStartPayload): Promise<void> {
    const { request, callbackOrigin, internalSecret, runtimeEnv } = payload
    const runsDir = payload.generation ? join(runsRoot, "reruns", payload.generation) : runsRoot
    const runDir = join(runsDir, request.runId)
    const logPath = join(runDir, "runner.log")
    const sync = new R2RunSyncClient({
      callbackOrigin,
      internalSecret,
      runId: request.runId,
      generation: payload.generation,
      fetchImpl: options.fetchImpl,
    })

    activeSync = null // never upload a partial restore over a valid checkpoint
    activeRunDir = runDir
    cancelRequested = false
    mkdirSync(runDir, { recursive: true })

    const childEnv: Record<string, string | undefined> = {
      ...process.env,
      ...runtimeEnv,
      MEMORYBENCH_GIT_SHA: request.gitSha ?? gitSha,
      PYTHONPATH: join(repoRoot, "src"),
      PYTHONUNBUFFERED: "1",
    }

    const now = new Date().toISOString()
    progress = {
      runId: request.runId,
      status: "starting",
      gitSha: request.gitSha ?? gitSha,
      startedAt: now,
      updatedAt: now,
      syncedFiles: 0,
      logTail: [],
    }

    try {
      if (request.provider && request.provider !== "supermemory"
          && (request.provider !== "lexical" || isLongMemEvalV2Request(request, repoRoot))) {
        throw new Error("Select a memory provider installed for this benchmark")
      }

      if (!request.force) {
        const restored = await sync.restoreRunDir(runDir)
        appendLog(`[cloud] restored ${restored} file(s) from R2`, logPath)
      }

      activeSync = sync
      const resolvedBenchmark = normalizeBenchmarkName(
        request.benchmark || inferBenchmarkFromConfig(request.config, repoRoot)
      )
      const isLmeV2 = isLongMemEvalV2Request(request, repoRoot)
      const usePython = shouldUsePythonProtocolRunner(request, repoRoot)
      if (!isLmeV2 && !usePython) {
        throw new Error(
          `Unsupported benchmark '${request.benchmark || request.config || ""}'. Supported: beam, longmemeval, longmemeval-v2, locomo, atmbench.`
        )
      }

      const pythonConfigPath = usePython ? resolvePythonConfigPath(request, repoRoot) : ""
      const pinSources = options.skipDatasetFetch ? [] : sourcesForBenchmark(resolvedBenchmark)
      if (pinSources.length > 0) {
        progress.status = "fetching"
        progress.updatedAt = new Date().toISOString()
        await sync.uploadStatus(progress)
        for (const source of pinSources) {
          if (cancelRequested) break
          const prefix =
            usePython && source === "beam_chats"
              ? inferBeamTierPrefix(request, pythonConfigPath, repoRoot)
              : undefined
          appendLog(
            `[cloud] ensuring pinned dataset source '${source}'${prefix ? ` (prefix ${prefix})` : ""}`,
            logPath
          )
          const fetched = await runPythonSubprocess(
            [
              "-m",
              "protocol.cli",
              "fetch",
              "--source",
              source,
              ...(prefix ? ["--prefix", prefix] : []),
            ],
            childEnv,
            logPath,
            true
          )
          if (fetched.exitCode !== 0) {
            throw new Error(`protocol fetch failed for '${source}' (exit ${fetched.exitCode})`)
          }
        }
      }

      if (cancelRequested) {
        progress.status = "cancelled"
        progress.finishedAt = new Date().toISOString()
        await flushSync()
        return
      }

      progress.status = "running"
      progress.updatedAt = new Date().toISOString()
      await sync.uploadStatus(progress)

      syncTimer = setInterval(() => {
        void flushSync()
      }, syncIntervalMs)

      let result: SubprocessResult
      if (isLmeV2) {
        const lmev2Args = buildLongMemEvalV2CliArgs(request, runDir)
        appendLog(`[cloud] running: ${lmev2PythonBin} ${lmev2Args.join(" ")}`, logPath)
        result = await runSubprocess([lmev2PythonBin, ...lmev2Args], childEnv, logPath, true)
      } else {
        const pyArgs = buildPythonRunCliArgs(request, runsDir, repoRoot)
        if (payload.generation) pyArgs.push("--namespace-suffix", payload.generation.slice(0, 12))
        appendLog(`[cloud] running: ${pythonBin} ${pyArgs.join(" ")}`, logPath)
        result = await runPythonSubprocess(pyArgs, childEnv, logPath, true)
      }
      progress.exitCode = result.exitCode

      if (syncTimer) {
        clearInterval(syncTimer)
        syncTimer = null
      }

      if (cancelRequested) {
        progress.status = "cancelled"
        progress.finishedAt = new Date().toISOString()
        await flushSync(true)
        return
      }

      if (result.exitCode !== 0) {
        progress.status = "failed"
        progress.error = `memorybench exited with code ${result.exitCode}`
        progress.finishedAt = new Date().toISOString()
        await flushSync(true)
        return
      }

      const reportJsonPath = join(runDir, "report.json")
      const scoresJsonPath = join(runDir, "scores.json")
      const lmev2MetricsPath = join(runDir, "aggregated_metrics.json")
      if (existsSync(reportJsonPath)) {
        try {
          const parsed = JSON.parse(readFileSync(reportJsonPath, "utf8")) as {
            summary?: Record<string, unknown>
          }
          if (parsed.summary) progress.summary = parsed.summary
        } catch {
          // Leave summary unset if report.json is partial.
        }
      } else if (existsSync(scoresJsonPath)) {
        try {
          const parsed = JSON.parse(readFileSync(scoresJsonPath, "utf8")) as {
            results?: Record<string, unknown>
          }
          if (parsed.results) progress.summary = parsed.results
        } catch {
          // Leave summary unset if scores.json is partial.
        }
      } else if (existsSync(lmev2MetricsPath)) {
        try {
          const parsed = JSON.parse(readFileSync(lmev2MetricsPath, "utf8")) as Record<
            string,
            unknown
          >
          progress.summary = parsed
        } catch {
          // Leave summary unset if aggregated_metrics.json is partial.
        }
      }

      if (usePython && !existsSync(join(runDir, "manifest.json"))) {
        throw new Error("Protocol run did not produce a manifest")
      }
      if (usePython) {
        progress.status = "verifying"
        progress.updatedAt = new Date().toISOString()
        await sync.uploadStatus(progress)

        const verifyRes = await runPythonSubprocess(
          ["-m", "protocol.cli", "verify", runDir],
          childEnv,
          logPath
        )
        const auditRes = await runPythonSubprocess(
          ["-m", "protocol.cli", "audit", runDir],
          childEnv,
          logPath
        )
        const reportRes = await runPythonSubprocess(
          ["-m", "protocol.cli", "report", runDir],
          childEnv,
          logPath
        )

        const verification: VerificationSummary = {
          verifyOk: verifyRes.exitCode === 0,
          auditOk: auditRes.exitCode === 0,
          reportGenerated:
            reportRes.exitCode === 0 && existsSync(join(runDir, "report", "index.html")),
          verifyOutput: verifyRes.output.trim().slice(-4000),
          auditOutput: auditRes.output.trim().slice(-4000),
          reportPath: existsSync(join(runDir, "report", "index.html"))
            ? "report/index.html"
            : undefined,
        }
        progress.verification = verification
        writeFileSync(join(runDir, "verification.json"), JSON.stringify(verification, null, 2))
        if (!verification.verifyOk || !verification.auditOk || !verification.reportGenerated) {
          throw new Error(
            "Protocol checks failed (verify=" +
              verifyRes.exitCode +
              ", audit=" +
              auditRes.exitCode +
              ", report=" +
              reportRes.exitCode +
              "). See verification.json and runner.log."
          )
        }
      }

      // Publish completion only after all artifacts have reached storage.
      if (syncInFlight) await syncInFlight
      progress.syncedFiles += await sync.syncRunDir(runDir)
      progress.lastSyncAt = new Date().toISOString()
      progress.status = "completed"
      progress.finishedAt = new Date().toISOString()
      progress.updatedAt = progress.finishedAt
      await sync.uploadStatus(progress)
    } catch (err) {
      if (syncTimer) {
        clearInterval(syncTimer)
        syncTimer = null
      }
      if (progress) {
        progress.status = cancelRequested ? "cancelled" : "failed"
        progress.error = err instanceof Error ? err.message : String(err)
        progress.finishedAt = new Date().toISOString()
        progress.updatedAt = progress.finishedAt
      }
      await flushSync(true)
    } finally {
      activeTask = null
    }
  }

  async function cancel(): Promise<void> {
    cancelRequested = true
    if (activeChild) {
      activeChild.kill("SIGTERM")
      await Promise.race([activeChild.exited, new Promise((r) => setTimeout(r, 5_000))])
    }
    if (activeTask) await activeTask
    await flushSync(true)
  }

  function isAuthorized(req: Request): boolean {
    if (!activeSecret) return true
    return req.headers.get("x-internal-secret") === activeSecret
  }

  async function fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)

    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true,
        gitSha,
        status: progress?.status ?? "idle",
        runId: progress?.runId ?? null,
      })
    }

    if (req.method === "GET" && url.pathname === "/status") {
      if (!isAuthorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 })
      return Response.json(
        progress ?? {
          runId: "",
          status: "idle",
          gitSha,
          startedAt: "",
          updatedAt: new Date().toISOString(),
          syncedFiles: 0,
          logTail: [],
        }
      )
    }

    if (req.method === "POST" && url.pathname === "/start") {
      const payload = (await req.json()) as ContainerStartPayload
      if (!payload?.request?.runId || !payload?.callbackOrigin || !payload?.internalSecret) {
        return Response.json({ error: "invalid start payload" }, { status: 400 })
      }
      if (payload.request.force && !payload.generation) {
        return Response.json(
          { error: "forced restart requires a fresh generation" },
          { status: 400 }
        )
      }
      if (activeSecret && payload.internalSecret !== activeSecret) {
        return Response.json({ error: "unauthorized" }, { status: 401 })
      }
      if (activeTask && progress) {
        if (progress.runId === payload.request.runId) {
          return Response.json({ accepted: true, alreadyRunning: true, progress }, { status: 200 })
        }
        return Response.json({ error: "another run is active", progress }, { status: 409 })
      }
      activeSecret = payload.internalSecret
      activeTask = executeRun(payload)
      return Response.json({ accepted: true, runId: payload.request.runId }, { status: 202 })
    }

    if (req.method === "POST" && url.pathname === "/cancel") {
      if (!isAuthorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 })
      await cancel()
      return Response.json({ cancelled: true, progress })
    }

    return Response.json({ error: "not found" }, { status: 404 })
  }

  return {
    fetch,
    cancel,
    flushSync,
    getProgress: () => progress,
    waitForIdle: async () => {
      if (activeTask) await activeTask
    },
  }
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 8080)
  const app = createContainerApp()
  const server = Bun.serve({ port, fetch: app.fetch })
  console.log(`[memorybench-container] listening on :${server.port}`)

  const shutdown = async () => {
    console.log("[memorybench-container] received shutdown signal, flushing R2 sync...")
    await app.cancel()
    server.stop(true)
    process.exit(0)
  }
  process.on("SIGTERM", () => void shutdown())
  process.on("SIGINT", () => void shutdown())
}
