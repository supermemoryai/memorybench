import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join, resolve } from "path"
import { R2RunSyncClient } from "../container/r2-sync.ts"
import {
  buildLongMemEvalV2CliArgs,
  buildPythonRunCliArgs,
  createContainerApp,
  inferBeamTierPrefix,
  inferBenchmarkFromConfig,
  isLongMemEvalV2Request,
  resolvePythonConfigPath,
  shouldUsePythonProtocolRunner,
  sourcesForBenchmark,
} from "../container/server.ts"
import { artifactPrefix, nextGeneration, recoveryExhausted } from "../src/run-state.ts"
import type { ContainerStartPayload, RunProgress, StoredRunRecord } from "../src/types.ts"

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
    const prefix = artifactPrefix(runId, req.headers.get("x-run-generation") ?? undefined)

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

describe("cloud runner Python routing and argument construction", () => {
  test("maps each protocol benchmark to its pinned dataset sources", () => {
    expect(sourcesForBenchmark("locomo")).toEqual([
      "locomo",
      "locomo_driver",
      "mem0_locomo_judge",
      "mem0_locomo_support",
    ])
    expect(sourcesForBenchmark("longmemeval")).toEqual(["longmemeval_code", "longmemeval_data"])
    expect(sourcesForBenchmark("beam")).toEqual(["beam_code", "beam_chats"])
    expect(sourcesForBenchmark("atmbench")).toEqual(["atm_code", "atm_data"])
    expect(sourcesForBenchmark("longmemeval-v2")).toEqual([])
  })

  test("infers benchmark name from TOML config when benchmark field is omitted", () => {
    const repoRoot = resolve(import.meta.dir, "..", "..")
    expect(inferBenchmarkFromConfig("src/benchmarks/locomo/configs/locomo.toml", repoRoot)).toBe(
      "locomo"
    )
    expect(inferBenchmarkFromConfig("src/benchmarks/beam/configs/beam100k.toml", repoRoot)).toBe(
      "beam"
    )
    expect(inferBenchmarkFromConfig("src/benchmarks/atmbench/configs/atm.toml", repoRoot)).toBe(
      "atmbench"
    )
    expect(inferBenchmarkFromConfig("nonexistent/longmemeval/custom.toml", repoRoot)).toBe(
      "longmemeval"
    )
  })

  test("routes all Supermemory protocol benchmarks to Python and resolves configs", () => {
    const repoRoot = resolve(import.meta.dir, "..", "..")

    for (const benchmark of ["beam", "longmemeval", "locomo", "atmbench"]) {
      expect(
        shouldUsePythonProtocolRunner({ runId: "r", benchmark, provider: "supermemory" }, repoRoot)
      ).toBe(true)
    }
    expect(
      shouldUsePythonProtocolRunner(
        { runId: "r3", benchmark: "", config: "src/benchmarks/longmemeval/configs/lme.toml" },
        repoRoot
      )
    ).toBe(true)
    const local = { runId: "local", benchmark: "longmemeval", provider: "lexical" }
    expect(shouldUsePythonProtocolRunner(local, repoRoot)).toBe(true)
    expect(buildPythonRunCliArgs(local, "/tmp", repoRoot).slice(-2)).toEqual(["--provider", "lexical"])
    expect(
      shouldUsePythonProtocolRunner(
        { runId: "r4", benchmark: "beam", provider: "mem0", preset: "beam100k" },
        repoRoot
      )
    ).toBe(false)

    expect(
      resolvePythonConfigPath({ runId: "r1", benchmark: "beam", preset: "beam100k" }, repoRoot)
    ).toBe("src/benchmarks/beam/configs/beam100k.toml")
    expect(
      resolvePythonConfigPath(
        { runId: "r2", benchmark: "longmemeval", preset: "published" },
        repoRoot
      )
    ).toBe("src/benchmarks/longmemeval/configs/lme.toml")
    expect(
      resolvePythonConfigPath({ runId: "r3", benchmark: "locomo", preset: "published" }, repoRoot)
    ).toBe("src/benchmarks/locomo/configs/locomo.toml")
    expect(
      resolvePythonConfigPath({ runId: "r4", benchmark: "atmbench", preset: "published" }, repoRoot)
    ).toBe("src/benchmarks/atmbench/configs/atm.toml")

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

  test("routes LongMemEval-V2 requests and builds CLI flags", () => {
    const repoRoot = resolve(import.meta.dir, "..", "..")
    expect(isLongMemEvalV2Request({ runId: "v2", benchmark: "longmemeval-v2" }, repoRoot)).toBe(
      true
    )
    expect(isLongMemEvalV2Request({ runId: "v2", benchmark: "lme_v2" }, repoRoot)).toBe(true)

    expect(
      buildLongMemEvalV2CliArgs(
        {
          runId: "v2-smoke",
          benchmark: "longmemeval-v2",
          preset: "smoke",
          answeringModel: "gpt-4.1",
          judge: "gpt-5.2",
          benchmarkConfig: {
            domain: "web",
            tier: "small",
            searchLimit: 12,
            includeRelated: true,
            pollInterval: 6,
          },
        },
        "/tmp/runs/v2-smoke"
      )
    ).toEqual([
      "src/benchmarks/longmemeval-v2/run.py",
      "--domain",
      "web",
      "--tier",
      "small",
      "--output",
      "/tmp/runs/v2-smoke",
      "--allow-existing",
      "--smoke",
      "--answering-model",
      "gpt-4.1",
      "--judge",
      "gpt-5.2",
      "--search-limit",
      "12",
      "--include-related",
      "--poll-interval",
      "6",
    ])
  })
})

describe("benchmark-run.yml workflow trigger script", () => {
  function extractTriggerScript(): string {
    const workflowPath = resolve(
      import.meta.dir,
      "..",
      "..",
      ".github",
      "workflows",
      "benchmark-run.yml"
    )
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

  test("retries the failed read only, including disconnects during the response body", async () => {
    const calls: string[] = []
    const parts = ["ledger.jsonl.chunks/000001.part", "ledger.jsonl.chunks/000002.part"]
    const sync = new R2RunSyncClient({
      runId: "resume",
      callbackOrigin: "https://runner.example.com",
      internalSecret: "secret",
      fetchImpl: (async (input) => {
        const name = String(input).split("/").pop()!
        calls.push(name)
        const count = calls.filter((v) => v === name).length
        if (name === "list") {
          if (count === 1) throw new TypeError("connection reset")
          return Response.json({ files: parts })
        }
        if (name === "000002.part" && count === 1) {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error("disconnected"))
              },
            })
          )
        }
        return new Response(name === "000001.part" ? "head" : "tail")
      }) as typeof fetch,
    })
    const dir = makeTempDir("retry-")
    await sync.restoreRunDir(dir)
    expect(calls).toEqual(["list", "list", "000001.part", "000002.part", "000002.part"])
    expect(readFileSync(join(dir, "ledger.jsonl"), "utf8")).toBe("headtail")
  })

  test.each([401, 404, 429, 503])("bounds retries on restore status %i", async (status) => {
    let calls = 0
    const sync = new R2RunSyncClient({
      runId: "resume",
      callbackOrigin: "https://runner.example.com",
      internalSecret: "secret",
      fetchImpl: (async (_input) => {
        calls++
        return new Response(null, { status, headers: { "Retry-After": "0" } })
      }) as typeof fetch,
    })
    await expect(sync.restoreRunDir(makeTempDir("retry-"))).rejects.toThrow(String(status))
    expect(calls).toBe(status === 429 || status === 503 ? 4 : 1)
  })

  test("a legacy ledger survives two restores and a shorter forced restart uses fresh storage", async () => {
    const secret = "test-secret"
    const mock = createMockR2Fetch(secret)
    const cfg = {
      runId: "same-id",
      callbackOrigin: "https://runner.example.com",
      internalSecret: secret,
      fetchImpl: mock.fetchImpl,
      chunkMaxBytes: 3,
    }
    mock.store.set("runs/same-id/ledger.jsonl", {
      body: new TextEncoder().encode("OLD"),
      contentType: "application/x-ndjson",
    })
    const first = new R2RunSyncClient(cfg)
    const local = makeTempDir("legacy-")
    await first.restoreRunDir(local)
    expect(readFileSync(join(local, "ledger.jsonl"), "utf8")).toBe("OLD")
    writeFileSync(join(local, "ledger.jsonl"), "OLD123456")
    writeFileSync(join(local, "old.json"), "{}")
    await first.syncRunDir(local)
    const restored = makeTempDir("restored-")
    await new R2RunSyncClient(cfg).restoreRunDir(restored)
    expect(readFileSync(join(restored, "ledger.jsonl"), "utf8")).toBe("OLD123456")

    const generation = nextGeneration(true)
    const fresh = makeTempDir("fresh-")
    writeFileSync(join(fresh, "ledger.jsonl"), "XYZ")
    await new R2RunSyncClient({ ...cfg, generation }).syncRunDir(fresh)
    const resume = nextGeneration(false, { generation } as StoredRunRecord)
    const after = makeTempDir("resumed-")
    await new R2RunSyncClient({ ...cfg, generation: resume }).restoreRunDir(after)
    expect(readFileSync(join(after, "ledger.jsonl"), "utf8")).toBe("XYZ")
    expect(existsSync(join(after, "old.json"))).toBe(false)
    mock.store.delete("runs/same-id/ledger.jsonl.chunks/000001.part")
    await expect(new R2RunSyncClient(cfg).restoreRunDir(local)).rejects.toThrow("Missing")
  })

  test("restarting the same question and polling the same docs do not count as progress", async () => {
    const mock = createMockR2Fetch("secret")
    const cfg = {
      runId: "progress",
      callbackOrigin: "https://runner.example.com",
      internalSecret: "secret",
      fetchImpl: mock.fetchImpl,
    }
    const dir = makeTempDir("progress-")
    mkdirSync(join(dir, "questions"))
    mkdirSync(join(dir, "ingest"))
    const question = join(dir, "questions", "q.json")
    const ingest = join(dir, "ingest", "unit.json")
    writeFileSync(question, JSON.stringify({ status: "started" }))
    writeFileSync(ingest, JSON.stringify({ docs: [{ id: 1 }] }))
    const initial = new R2RunSyncClient(cfg)
    await initial.syncRunDir(dir)
    expect(initial.checkpointAdvanced).toBe(true)
    const resumed = new R2RunSyncClient(cfg)
    await resumed.restoreRunDir(dir)
    writeFileSync(question, JSON.stringify({ status: "started", restarts: 2 }))
    writeFileSync(ingest, JSON.stringify({ docs: [{ id: 1 }], polls: 3 }))
    await resumed.syncRunDir(dir)
    expect(resumed.checkpointAdvanced).toBe(false)
    writeFileSync(question, JSON.stringify({ status: "answered" }))
    await resumed.syncRunDir(dir)
    expect(resumed.checkpointAdvanced).toBe(true)
  })

  test("restores only published V2 checkpoints and counts new work after a cold start", async () => {
    const mock = createMockR2Fetch("secret")
    const cfg = {
      runId: "v2",
      callbackOrigin: "https://runner.example.com",
      internalSecret: "secret",
      fetchImpl: mock.fetchImpl,
    }
    const source = makeTempDir("v2-")
    mkdirSync(join(source, "v2_state"))
    writeFileSync(join(source, "v2_state/history-shared.json"), '{"ready":1}')
    writeFileSync(join(source, "v2_state/prompt-0.json"), '{"question_id":"q1"}')
    writeFileSync(join(source, "v2_state/answer-0.json.tmp"), "{")
    const first = new R2RunSyncClient(cfg)
    expect(await first.syncRunDir(source)).toBe(2)
    expect(first.checkpointAdvanced).toBe(true)
    const dest = makeTempDir("v2-resumed-")
    const resume = new R2RunSyncClient(cfg)
    expect(await resume.restoreRunDir(dest)).toBe(2)
    expect(existsSync(join(dest, "v2_state/answer-0.json.tmp"))).toBe(false)
    expect(await resume.syncRunDir(dest)).toBe(0)
    expect(resume.checkpointAdvanced).toBe(false)
    writeFileSync(join(dest, "v2_state/answer-0.json"), '{"response_raw":"A"}')
    await resume.syncRunDir(dest)
    expect(resume.checkpointAdvanced).toBe(true)
  })

  test("five stalled launches stop recovery and progress never extends the total cap", () => {
    const run = { attempts: 5, maxRetries: 50 } as StoredRunRecord
    expect(recoveryExhausted(run)).toBe(true)
    expect(recoveryExhausted({ ...run, lastProgressAttempt: 3 })).toBe(false)
    expect(recoveryExhausted({ ...run, attempts: 50, lastProgressAttempt: 49 })).toBe(true)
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
  test("a missing listed file stops restore without uploading a partial checkpoint", async () => {
    const requests: string[] = []
    const app = createContainerApp({
      runsDir: makeTempDir("incomplete-"),
      fetchImpl: (async (input, init) => {
        const req = new Request(input, init)
        const name = new URL(req.url).pathname.split("/").pop()
        requests.push(req.method + " " + name)
        if (name === "list") return Response.json({ files: ["scope.json", "run_args.json"] })
        if (name === "scope.json") return Response.json({ questions: 2 })
        return new Response("missing", { status: 404 })
      }) as typeof fetch,
    })
    await app.fetch(
      new Request("http://container/start", {
        method: "POST",
        body: JSON.stringify({
          request: { runId: "partial", benchmark: "longmemeval-v2" },
          callbackOrigin: "https://runner.example.com",
          internalSecret: "secret",
        }),
      })
    )
    await app.waitForIdle()
    await app.flushSync()
    expect(app.getProgress()?.status).toBe("failed")
    expect(app.getProgress()?.error).toContain("run_args.json (404)")
    expect(requests).toEqual(["GET list", "GET scope.json", "GET run_args.json"])
  })

  test.each(["none", "verify", "audit", "report"])(
    "restores and checks a Python BEAM run with failure in %s",
    async (failure) => {
      const fakeRepo = makeTempDir("mb-py-repo-")
      const runsDir = join(fakeRepo, "data", "runs")
      const beamConfigRel = "src/benchmarks/beam/configs/beam100k.toml"
      mkdirSync(join(fakeRepo, "src", "benchmarks", "beam", "configs"), { recursive: true })
      writeFileSync(
        join(fakeRepo, beamConfigRel),
        'benchmark = "beam"\n[benchmark]\ntier = "100K"\n',
        "utf8"
      )

      const recordedCallsPath = join(fakeRepo, "python-calls.jsonl")
      const fakePythonPath = join(fakeRepo, "fake-python.sh")
      writeFileSync(
        fakePythonPath,
        `#!/bin/sh
echo "$*" >> "${recordedCallsPath}"
sub="$3"
if [ "$sub" = "${failure}" ]; then exit 1; fi
if [ "$sub" = "fetch" ]; then
  exit 0
fi
if [ "$sub" = "run" ]; then
  rundir="${runsDir}/py-beam-1"
  grep -q '"resumedFrom":"r2"' "$rundir/checkpoint.json" || exit 2
  printf '{"schema_version":1}\\n' > "$rundir/manifest.json"
  printf '{"results":{"overall":0.75,"total":2}}\\n' > "$rundir/scores.json"
  exit 0
fi
if [ "$sub" = "verify" ]; then
  echo "verified"
  exit 0
fi
if [ "$sub" = "audit" ]; then
  echo "audit ok"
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
      mock.store.set("runs/py-beam-1/checkpoint.json", {
        body: new TextEncoder().encode(JSON.stringify({ resumedFrom: "r2" })),
        contentType: "application/json",
      })

      let checkpointReads = 0
      const app = createContainerApp({
        repoRoot: fakeRepo,
        runsDir,
        syncIntervalMs: 50,
        gitSha: "abc1234",
        fetchImpl: (async (input, init) => {
          if (
            failure === "none" &&
            String(input).endsWith("/checkpoint.json") &&
            !init?.method &&
            ++checkpointReads === 1
          ) {
            return new Response("temporarily unavailable", { status: 503 })
          }
          return mock.fetchImpl(input, init)
        }) as typeof fetch,
        pythonBin: fakePythonPath,
      })

      const health = await app.fetch(new Request("http://container/health"))
      expect(health.status).toBe(200)
      expect(await health.json()).toEqual({
        ok: true,
        gitSha: "abc1234",
        status: "idle",
        runId: null,
      })

      const startPayload: ContainerStartPayload = {
        request: {
          runId: "py-beam-1",
          benchmark: "beam",
          provider: "supermemory",
          preset: "beam100k",
          limit: 2,
          gitSha: "deadbeef",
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

      // Unauthorized status check must fail once secret is bound.
      const unauth = await app.fetch(new Request("http://container/status"))
      expect(unauth.status).toBe(401)

      const statusRes = await app.fetch(
        new Request("http://container/status", {
          headers: { "x-internal-secret": secret },
        })
      )
      const status = (await statusRes.json()) as RunProgress
      expect(status.status).toBe(failure === "none" ? "completed" : "failed")
      expect(status.gitSha).toBe("deadbeef")
      expect(status.summary).toEqual({ overall: 0.75, total: 2 })
      expect(status.verification?.verifyOk).toBe(failure !== "verify")
      expect(status.verification?.auditOk).toBe(failure !== "audit")
      expect(status.verification?.reportGenerated).toBe(failure !== "report")

      if (failure === "none") expect(checkpointReads).toBe(2)
      const pyCalls = readFileSync(recordedCallsPath, "utf8").trim().split("\n")
      expect(pyCalls[0]).toBe("-m protocol.cli fetch --source beam_code")
      expect(pyCalls[1]).toBe("-m protocol.cli fetch --source beam_chats --prefix chats/100K/")
      expect(pyCalls[2]).toContain(
        "-m protocol.cli run -c src/benchmarks/beam/configs/beam100k.toml -r py-beam-1"
      )
      expect(pyCalls[2]).toContain("--limit 2")
      expect(pyCalls[3]).toContain("-m protocol.cli verify")
      expect(pyCalls[4]).toContain("-m protocol.cli audit")
      expect(pyCalls[5]).toContain("-m protocol.cli report")
      expect(mock.store.has("runs/py-beam-1/report/index.html")).toBe(failure !== "report")
      expect(mock.store.has("runs/py-beam-1/verification.json")).toBe(true)
      expect(existsSync(resolve(runsDir, "py-beam-1", "verification.json"))).toBe(true)
    }
  )
})
