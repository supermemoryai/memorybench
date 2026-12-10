import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join, resolve } from "path"
import { R2RunSyncClient } from "../container/r2-sync.ts"
import {
  resolveOpenAICompatibleConfig,
  resolveProviderConfig,
} from "../../src/orchestrator/protocol.ts"
import {
  buildPythonRunCliArgs,
  buildRunCliArgs,
  createContainerApp,
  inferBeamTierPrefix,
  inferBenchmarkFromConfig,
  resolvePythonConfigPath,
  shouldUsePythonProtocolRunner,
  sourcesForBenchmark,
} from "../container/server.ts"
import type { ContainerStartPayload, RunProgress } from "../src/types.ts"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

// Creates an in-memory mock of the Worker's /internal/runs/:runId R2 proxy.
function createMockR2Fetch(expectedSecret: string) {
  const store = new Map<string, { body: Uint8Array; contentType: string }>()
  let putCount = 0

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init)
    if (req.headers.get("x-internal-secret") !== expectedSecret) {
      return Response.json({ error: "unauthorized" }, { status: 401 })
    }
    const url = new URL(req.url)
    const match = url.pathname.match(/^\/internal\/runs\/([^/]+)\/(list|files\/(.+))$/)
    if (!match) return Response.json({ error: "bad path" }, { status: 400 })

    const runId = decodeURIComponent(match[1])
    const prefix = `runs/${runId}/`

    if (match[2] === "list" && req.method === "GET") {
      const files = [...store.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length))
        .sort()
      return Response.json({ files })
    }

    const relPath = decodeURIComponent(match[3] ?? "")
    const key = `${prefix}${relPath}`

    if (req.method === "GET") {
      const entry = store.get(key)
      if (!entry) return new Response("not found", { status: 404 })
      return new Response(new Uint8Array(entry.body), {
        headers: { "content-type": entry.contentType },
      })
    }

    if (req.method === "PUT") {
      putCount++
      const body = new Uint8Array(await req.arrayBuffer())
      store.set(key, {
        body,
        contentType: req.headers.get("content-type") ?? "application/octet-stream",
      })
      return Response.json({ ok: true, key })
    }

    return Response.json({ error: "method not allowed" }, { status: 405 })
  }) as typeof fetch

  return { fetchImpl, store, getPutCount: () => putCount }
}

describe("cloud runner CLI argument construction", () => {
  test("builds preset args for published protocol runs", () => {
    const args = buildRunCliArgs(
      {
        runId: "locomo-prod-1",
        benchmark: "locomo",
        provider: "supermemory",
        preset: "published",
        limit: 10,
      },
      "/app/data/runs"
    )
    expect(args).toEqual([
      "run",
      "--runs-dir",
      "/app/data/runs",
      "-r",
      "locomo-prod-1",
      "-p",
      "supermemory",
      "-b",
      "locomo",
      "--preset",
      "published",
      "-l",
      "10",
    ])
  })

  test("prefers -c config over -b/--preset and forwards benchmarkConfig", () => {
    const args = buildRunCliArgs(
      {
        runId: "beam-500k-1",
        benchmark: "beam",
        config: "src/benchmarks/beam/configs/beam500k.toml",
        benchmarkConfig: { tier: "500K" },
        force: true,
      },
      "/tmp/runs"
    )
    expect(args).toEqual([
      "run",
      "--runs-dir",
      "/tmp/runs",
      "-r",
      "beam-500k-1",
      "-c",
      "src/benchmarks/beam/configs/beam500k.toml",
      "--benchmark-config",
      '{"tier":"500K"}',
      "--force",
    ])
  })

  test("maps each protocol benchmark to its pinned dataset sources", () => {
    expect(sourcesForBenchmark("locomo")).toEqual([
      "locomo",
      "mem0_locomo_judge",
      "mem0_locomo_support",
    ])
    expect(sourcesForBenchmark("longmemeval")).toEqual(["longmemeval_code", "longmemeval_data"])
    expect(sourcesForBenchmark("beam")).toEqual(["beam_code", "beam_chats"])
    expect(sourcesForBenchmark("atmbench")).toEqual(["atm_code", "atm_data"])
    expect(sourcesForBenchmark("convomem")).toEqual([])
  })

  test("infers benchmark name from TOML config when benchmark field is omitted", () => {
    const repoRoot = resolve(import.meta.dir, "..", "..")
    expect(inferBenchmarkFromConfig("src/benchmarks/locomo/configs/locomo.toml", repoRoot)).toBe(
      "locomo"
    )
    expect(inferBenchmarkFromConfig("src/benchmarks/beam/configs/beam100k.toml", repoRoot)).toBe(
      "beam"
    )
    expect(inferBenchmarkFromConfig("nonexistent/longmemeval/custom.toml", repoRoot)).toBe(
      "longmemeval"
    )
  })

  test("supports OpenRouter when configured and falls back to direct OPENAI_API_KEY", () => {
    const pcfg = {
      type: "openai_compatible",
      base_url: "https://openrouter.ai/api/v1",
      api_key_env: "OPENROUTER_API_KEY",
      model_prefix: "openai/",
      rpm: 60,
    }
    expect(resolveProviderConfig(pcfg, { OPENROUTER_API_KEY: "or-key" })).toEqual(pcfg)
    expect(resolveProviderConfig(pcfg, { OPENAI_API_KEY: "oa-key" })).toEqual({
      type: "openai_compatible",
      base_url: "https://api.openai.com/v1",
      api_key_env: "OPENAI_API_KEY",
      rpm: 60,
    })
    expect(resolveProviderConfig(pcfg, {})).toEqual(pcfg)
    expect(resolveOpenAICompatibleConfig(pcfg, { OPENROUTER_API_KEY: "or-key" })).toEqual({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "or-key",
      modelPrefix: "openai/",
    })
    expect(resolveOpenAICompatibleConfig(pcfg, { OPENAI_API_KEY: "oa-key" })).toEqual({
      baseUrl: "https://api.openai.com/v1",
      apiKey: "oa-key",
      modelPrefix: "",
    })
    expect(() => resolveOpenAICompatibleConfig(pcfg, {})).toThrow("OPENROUTER_API_KEY")
  })
})

describe("benchmark-run.yml workflow trigger script", () => {
  function extractTriggerScript(): string {
    const workflowPath = resolve(import.meta.dir, "..", "..", ".github", "workflows", "benchmark-run.yml")
    const yaml = readFileSync(workflowPath, "utf8")
    const marker = "        run: |\n"
    const start = yaml.indexOf(marker)
    if (start < 0) throw new Error("trigger run block not found in benchmark-run.yml")
    return yaml
      .slice(start + marker.length)
      .split("\n")
      .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
      .join("\n")
  }

  test("exports RUN_ID to Python and posts valid JSON payload for both generated and explicit run IDs", async () => {
    const script = extractTriggerScript()
    const received: { path: string; auth: string | null; body: Record<string, unknown> }[] = []

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (req.method === "POST" && url.pathname === "/runs") {
          const body = (await req.json()) as Record<string, unknown>
          received.push({
            path: url.pathname,
            auth: req.headers.get("authorization"),
            body,
          })
          return Response.json({ ok: true, runId: body.runId }, { status: 202 })
        }
        return Response.json({ error: "not found" }, { status: 404 })
      },
    })

    const summaryDir = makeTempDir("mb-gh-summary-")
    try {
      const baseEnv: Record<string, string> = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        RUNNER_URL: `${server.url.origin}/`,
        RUNNER_AUTH_TOKEN: "test-runner-token",
        INPUT_BENCHMARK: "beam",
        INPUT_PROVIDER: "supermemory",
        INPUT_PRESET: "beam100k",
        INPUT_CONFIG: "",
        INPUT_RUN_ID: "",
        INPUT_LIMIT: "",
        INPUT_ANSWERING_MODEL: "",
        INPUT_JUDGE_MODEL: "",
        INPUT_BENCHMARK_CONFIG: '{"tier":"100K"}',
        INPUT_FORCE: "true",
        INPUT_WAIT: "false",
        GIT_SHA: "9ab0357deadbeef",
        TRIGGERED_BY: "tester",
        GITHUB_STEP_SUMMARY: join(summaryDir, "summary-auto.md"),
      }

      // Case 1: auto-generated RUN_ID
      const autoProc = Bun.spawn(["bash", "-euo", "pipefail", "-c", script], {
        env: baseEnv,
        stdout: "pipe",
        stderr: "pipe",
      })
      const autoExit = await autoProc.exited
      expect(autoExit).toBe(0)
      expect(received).toHaveLength(1)
      expect(received[0].auth).toBe("Bearer test-runner-token")
      expect(String(received[0].body.runId)).toMatch(/^beam-supermemory-9ab0357-\d{8}-\d{6}$/)
      expect(received[0].body).toMatchObject({
        benchmark: "beam",
        provider: "supermemory",
        preset: "beam100k",
        benchmarkConfig: { tier: "100K" },
        force: true,
        gitSha: "9ab0357deadbeef",
        triggeredBy: "tester",
      })
      expect(readFileSync(baseEnv.GITHUB_STEP_SUMMARY, "utf8")).toContain(
        String(received[0].body.runId)
      )

      // Case 2: explicit RUN_ID and config/limit overrides
      const explicitSummary = join(summaryDir, "summary-explicit.md")
      const explicitProc = Bun.spawn(["bash", "-euo", "pipefail", "-c", script], {
        env: {
          ...baseEnv,
          INPUT_RUN_ID: "explicit-run-42",
          INPUT_CONFIG: "src/benchmarks/locomo/configs/locomo.toml",
          INPUT_LIMIT: "5",
          INPUT_BENCHMARK_CONFIG: "",
          INPUT_FORCE: "false",
          GITHUB_STEP_SUMMARY: explicitSummary,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const explicitExit = await explicitProc.exited
      expect(explicitExit).toBe(0)
      expect(received).toHaveLength(2)
      expect(received[1].body).toEqual({
        runId: "explicit-run-42",
        benchmark: "beam",
        provider: "supermemory",
        config: "src/benchmarks/locomo/configs/locomo.toml",
        limit: 5,
        gitSha: "9ab0357deadbeef",
        triggeredBy: "tester",
      })
    } finally {
      server.stop(true)
    }
  })
})

describe("R2RunSyncClient", () => {
  test("syncs new/modified files incrementally and restores them into a fresh directory", async () => {
    const secret = "test-internal-secret"
    const mock = createMockR2Fetch(secret)
    const srcDir = makeTempDir("mb-r2-src-")
    mkdirSync(join(srcDir, "report"), { recursive: true })
    writeFileSync(join(srcDir, "checkpoint.json"), JSON.stringify({ step: 1 }))
    writeFileSync(join(srcDir, "report", "index.html"), "<html>ok</html>")

    const client = new R2RunSyncClient({
      callbackOrigin: "https://runner.example.com",
      internalSecret: secret,
      runId: "sync-run-1",
      fetchImpl: mock.fetchImpl,
    })

    const first = await client.syncRunDir(srcDir)
    expect(first).toBe(2)
    expect(mock.getPutCount()).toBe(2)

    // Unmodified files should not be re-uploaded.
    const second = await client.syncRunDir(srcDir)
    expect(second).toBe(0)
    expect(mock.getPutCount()).toBe(2)

    // Updating one file uploads only that file.
    writeFileSync(join(srcDir, "checkpoint.json"), JSON.stringify({ step: 2, done: true }))
    const third = await client.syncRunDir(srcDir)
    expect(third).toBe(1)
    expect(mock.getPutCount()).toBe(3)

    // Restoring into a fresh directory reproduces all synced artifacts.
    const dstDir = makeTempDir("mb-r2-dst-")
    const restoreClient = new R2RunSyncClient({
      callbackOrigin: "https://runner.example.com",
      internalSecret: secret,
      runId: "sync-run-1",
      fetchImpl: mock.fetchImpl,
    })
    const restored = await restoreClient.restoreRunDir(dstDir)
    expect(restored).toBe(2)
    expect(JSON.parse(readFileSync(join(dstDir, "checkpoint.json"), "utf8"))).toEqual({
      step: 2,
      done: true,
    })
    expect(readFileSync(join(dstDir, "report", "index.html"), "utf8")).toBe("<html>ok</html>")
  })

  test("syncs append-only ledger.jsonl in bounded chunks and resumes byte offsets after restore", async () => {
    const secret = "test-internal-secret"
    const mock = createMockR2Fetch(secret)
    const srcDir = makeTempDir("mb-r2-ledger-src-")
    const ledgerPath = join(srcDir, "ledger.jsonl")
    const line1 = '{"seq":1,"payload":"aaaaaaaaaa"}\n'
    const line2 = '{"seq":2,"payload":"bbbbbbbbbb"}\n'
    const line3 = '{"seq":3,"payload":"cccccccccc"}\n'
    writeFileSync(ledgerPath, line1 + line2)

    const client = new R2RunSyncClient({
      callbackOrigin: "https://runner.example.com",
      internalSecret: secret,
      runId: "sync-ledger-1",
      fetchImpl: mock.fetchImpl,
      chunkMaxBytes: 25,
    })

    const chunks1 = await client.syncRunDir(srcDir)
    expect(chunks1).toBe(Math.ceil((line1.length + line2.length) / 25))
    expect(await client.syncRunDir(srcDir)).toBe(0)

    // Restore into a fresh container dir, append line3, and verify only new bytes upload.
    const dstDir = makeTempDir("mb-r2-ledger-dst-")
    const resumedClient = new R2RunSyncClient({
      callbackOrigin: "https://runner.example.com",
      internalSecret: secret,
      runId: "sync-ledger-1",
      fetchImpl: mock.fetchImpl,
      chunkMaxBytes: 25,
    })
    expect(await resumedClient.restoreRunDir(dstDir)).toBe(1)
    expect(readFileSync(join(dstDir, "ledger.jsonl"), "utf8")).toBe(line1 + line2)

    const putsBeforeAppend = mock.getPutCount()
    writeFileSync(join(dstDir, "ledger.jsonl"), line1 + line2 + line3)
    const chunks2 = await resumedClient.syncRunDir(dstDir)
    expect(chunks2).toBe(Math.ceil(line3.length / 25))
    expect(mock.getPutCount()).toBe(putsBeforeAppend + chunks2)

    // Final restore into a third dir reproduces all three lines intact.
    const finalDir = makeTempDir("mb-r2-ledger-final-")
    const finalClient = new R2RunSyncClient({
      callbackOrigin: "https://runner.example.com",
      internalSecret: secret,
      runId: "sync-ledger-1",
      fetchImpl: mock.fetchImpl,
    })
    expect(await finalClient.restoreRunDir(finalDir)).toBe(1)
    expect(readFileSync(join(finalDir, "ledger.jsonl"), "utf8")).toBe(line1 + line2 + line3)
  })
})

describe("createContainerApp end-to-end", () => {
  test("restores prior checkpoint, runs CLI, auto-verifies protocol output, and syncs report to R2", async () => {
    const secret = "container-secret-123"
    const mock = createMockR2Fetch(secret)
    const fakeRepo = makeTempDir("mb-fake-repo-")
    const runsDir = join(fakeRepo, "data", "runs")
    mkdirSync(join(fakeRepo, "src"), { recursive: true })

    // Pre-seed a checkpoint file in R2 to prove restore runs before execution.
    mock.store.set("runs/e2e-run-1/checkpoint.json", {
      body: new TextEncoder().encode(JSON.stringify({ resumedFrom: "r2" })),
      contentType: "application/json",
    })

    // Minimal fake memorybench CLI entrypoint that checks restored checkpoint and handles verify/audit/report.
    writeFileSync(
      join(fakeRepo, "src", "index.ts"),
      `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs"
import { join } from "path"

const args = process.argv.slice(2)
const cmd = args[0]
if (cmd === "run") {
  const runsDirIdx = args.indexOf("--runs-dir")
  const runIdIdx = args.indexOf("-r")
  const runDir = join(args[runsDirIdx + 1], args[runIdIdx + 1])
  const prior = JSON.parse(readFileSync(join(runDir, "checkpoint.json"), "utf8"))
  if (prior.resumedFrom !== "r2") process.exit(2)
  console.log("resumed checkpoint from R2 successfully")
  writeFileSync(join(runDir, "manifest.json"), JSON.stringify({ benchmark: "locomo" }))
  writeFileSync(join(runDir, "report.json"), JSON.stringify({ summary: { accuracy: 1, totalQuestions: 2 } }))
  process.exit(0)
}
if (cmd === "protocol" && args[1] === "verify") {
  console.log("VERIFIED: 2 questions, 10 ledger records")
  process.exit(0)
}
if (cmd === "protocol" && args[1] === "audit") {
  console.log("ALL CHECKS PASSED across 1 run(s)")
  process.exit(0)
}
if (cmd === "protocol" && args[1] === "report") {
  const runDir = args[2]
  mkdirSync(join(runDir, "report"), { recursive: true })
  writeFileSync(join(runDir, "report", "index.html"), "<h1>Verified Report</h1>")
  console.log(join(runDir, "report", "index.html"))
  process.exit(0)
}
process.exit(1)
`
    )

    const app = createContainerApp({
      repoRoot: fakeRepo,
      runsDir,
      syncIntervalMs: 60_000,
      gitSha: "abc1234",
      fetchImpl: mock.fetchImpl,
      skipDatasetFetch: true,
    })

    const health = await app.fetch(new Request("http://container/health"))
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({
      ok: true,
      gitSha: "abc1234",
      status: "idle",
      runId: null,
    })

    const payload: ContainerStartPayload = {
      request: {
        runId: "e2e-run-1",
        benchmark: "locomo",
        provider: "supermemory",
        preset: "published",
        gitSha: "deadbeef",
      },
      callbackOrigin: "https://runner.example.com",
      internalSecret: secret,
      runtimeEnv: { SUPERMEMORY_API_KEY: "test-key" },
    }

    const startRes = await app.fetch(
      new Request("http://container/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      })
    )
    expect(startRes.status).toBe(202)

    await app.waitForIdle()

    // Unauthorized status check must fail once secret is bound.
    const unauth = await app.fetch(new Request("http://container/status"))
    expect(unauth.status).toBe(401)

    const statusRes = await app.fetch(
      new Request("http://container/status", {
        headers: { "x-internal-secret": secret },
      })
    )
    expect(statusRes.status).toBe(200)
    const status = (await statusRes.json()) as RunProgress
    expect(status.status).toBe("completed")
    expect(status.gitSha).toBe("deadbeef")
    expect(status.summary).toEqual({ accuracy: 1, totalQuestions: 2 })
    expect(status.verification?.verifyOk).toBe(true)
    expect(status.verification?.auditOk).toBe(true)
    expect(status.verification?.reportGenerated).toBe(true)

    // Verify all artifacts landed in R2.
    expect(mock.store.has("runs/e2e-run-1/report/index.html")).toBe(true)
    expect(mock.store.has("runs/e2e-run-1/verification.json")).toBe(true)
    expect(mock.store.has("runs/e2e-run-1/status.json")).toBe(true)
    expect(mock.store.has("runs/e2e-run-1/runner.log")).toBe(true)
    expect(new TextDecoder().decode(mock.store.get("runs/e2e-run-1/report/index.html")!.body)).toBe(
      "<h1>Verified Report</h1>"
    )
    expect(existsSync(resolve(runsDir, "e2e-run-1", "verification.json"))).toBe(true)
  })

  test("routes Supermemory BEAM and LongMemEval runs to the Python protocol runner", () => {
    const repoRoot = resolve(import.meta.dir, "..", "..")

    expect(
      shouldUsePythonProtocolRunner({ runId: "r1", benchmark: "beam", provider: "supermemory", preset: "beam100k" }, repoRoot)
    ).toBe(true)
    expect(
      shouldUsePythonProtocolRunner({ runId: "r2", benchmark: "longmemeval", provider: "supermemory", preset: "published" }, repoRoot)
    ).toBe(true)
    expect(
      shouldUsePythonProtocolRunner({ runId: "r3", benchmark: "", config: "src/benchmarks/longmemeval/configs/lme.toml" }, repoRoot)
    ).toBe(true)
    // Non-Supermemory providers and deferred benchmarks stay on the Bun CLI path.
    expect(
      shouldUsePythonProtocolRunner({ runId: "r4", benchmark: "beam", provider: "mem0", preset: "beam100k" }, repoRoot)
    ).toBe(false)
    expect(
      shouldUsePythonProtocolRunner({ runId: "r5", benchmark: "locomo", provider: "supermemory", preset: "published" }, repoRoot)
    ).toBe(false)

    expect(
      resolvePythonConfigPath({ runId: "r1", benchmark: "beam", preset: "beam100k" }, repoRoot)
    ).toBe("src/benchmarks/beam/configs/beam100k.toml")
    expect(
      resolvePythonConfigPath({ runId: "r2", benchmark: "longmemeval", preset: "published" }, repoRoot)
    ).toBe("src/benchmarks/longmemeval/configs/lme.toml")
    expect(
      inferBeamTierPrefix(
        { runId: "r1", benchmark: "beam", preset: "beam100k" },
        "src/benchmarks/beam/configs/beam100k.toml",
        repoRoot
      )
    ).toBe("chats/100K/")
    expect(
      buildPythonRunCliArgs(
        {
          runId: "r1",
          benchmark: "beam",
          preset: "beam100k",
          limit: 5,
          answeringModel: "claude-sonnet-5-5",
          judge: "gpt-4.1-mini",
          benchmarkConfig: { tier: "100K" },
        },
        "/tmp/runs",
        repoRoot
      )
    ).toEqual([
      "-m",
      "protocol.cli",
      "run",
      "-c",
      "src/benchmarks/beam/configs/beam100k.toml",
      "-r",
      "r1",
      "--runs-dir",
      "/tmp/runs",
      "--limit",
      "5",
      "--benchmark-config",
      '{"tier":"100K"}',
      "--answering-model",
      "claude-sonnet-5-5",
      "--judge",
      "gpt-4.1-mini",
    ])
  })

  test("executes a Supermemory BEAM run via Python subprocess with tier-scoped fetch and R2 sync", async () => {
    const fakeRepo = makeTempDir("mb-py-repo-")
    const runsDir = join(fakeRepo, "data", "runs")
    const beamConfigRel = "src/benchmarks/beam/configs/beam100k.toml"
    mkdirSync(join(fakeRepo, "src", "benchmarks", "beam", "configs"), { recursive: true })
    writeFileSync(join(fakeRepo, beamConfigRel), 'benchmark = "beam"\n[benchmark]\ntier = "100K"\n', "utf8")

    // Fake Bun CLI only handles `protocol audit` for the Python run.
    writeFileSync(
      join(fakeRepo, "src", "index.ts"),
      `if (Bun.argv[2] === "protocol" && Bun.argv[3] === "audit") { console.log("audit ok"); process.exit(0) }\nprocess.exit(1)\n`,
      "utf8"
    )

    const recordedCallsPath = join(fakeRepo, "python-calls.jsonl")
    const fakePythonPath = join(fakeRepo, "fake-python.sh")
    writeFileSync(
      fakePythonPath,
      `#!/bin/sh
echo "$*" >> "${recordedCallsPath}"
sub="$3"
if [ "$sub" = "fetch" ]; then
  exit 0
fi
if [ "$sub" = "run" ]; then
  rundir="${runsDir}/py-beam-1"
  mkdir -p "$rundir"
  printf '{"schema_version":1}\\n' > "$rundir/manifest.json"
  printf '{"results":{"overall":0.75,"total":2}}\\n' > "$rundir/scores.json"
  exit 0
fi
if [ "$sub" = "verify" ]; then
  echo "verified"
  exit 0
fi
if [ "$sub" = "report" ]; then
  mkdir -p "$4/report"
  printf '<h1>Python Report</h1>' > "$4/report/index.html"
  exit 0
fi
exit 1
`,
      { mode: 0o755 }
    )

    const secret = "py-e2e-secret"
    const mock = createMockR2Fetch(secret)
    const app = createContainerApp({
      repoRoot: fakeRepo,
      runsDir,
      syncIntervalMs: 50,
      fetchImpl: mock.fetchImpl,
      pythonBin: fakePythonPath,
    })

    const startPayload: ContainerStartPayload = {
      request: {
        runId: "py-beam-1",
        benchmark: "beam",
        provider: "supermemory",
        preset: "beam100k",
        limit: 2,
      },
      callbackOrigin: "http://internal.test",
      internalSecret: secret,
      runtimeEnv: { SUPERMEMORY_API_KEY: "test-key" },
    }

    const startRes = await app.fetch(
      new Request("http://container/start", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-internal-secret": secret,
        },
        body: JSON.stringify(startPayload),
      })
    )
    expect(startRes.status).toBe(202)
    await app.waitForIdle()

    const statusRes = await app.fetch(
      new Request("http://container/status", {
        headers: { "x-internal-secret": secret },
      })
    )
    const status = (await statusRes.json()) as RunProgress
    expect(status.status).toBe("completed")
    expect(status.summary).toEqual({ overall: 0.75, total: 2 })
    expect(status.verification?.verifyOk).toBe(true)
    expect(status.verification?.auditOk).toBe(true)
    expect(status.verification?.reportGenerated).toBe(true)

    const pyCalls = readFileSync(recordedCallsPath, "utf8").trim().split("\n")
    expect(pyCalls[0]).toBe("-m protocol.cli fetch --source beam_code")
    expect(pyCalls[1]).toBe("-m protocol.cli fetch --source beam_chats --prefix chats/100K/")
    expect(pyCalls[2]).toContain("-m protocol.cli run -c src/benchmarks/beam/configs/beam100k.toml -r py-beam-1")
    expect(pyCalls[2]).toContain("--limit 2")
    expect(pyCalls[3]).toContain("-m protocol.cli verify")
    expect(pyCalls[4]).toContain("-m protocol.cli report")
    expect(mock.store.has("runs/py-beam-1/report/index.html")).toBe(true)
  })
})
