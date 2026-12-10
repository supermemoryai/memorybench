/**
 * A benchmark that exists only under its authors' protocol, run with a provider that has no document store: the
 * provider's own ingest and search, the benchmark's reader prompt, judge and scoring. Offline: the provider is an
 * in-memory stand-in for one that ingests conversations (it takes Mem0's name), and the model endpoints are the
 * fakes the parity tests use.
 */

import { afterAll, describe, expect, mock, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { parseIngestArgs } from "../../cli/commands/ingest"
import { parseRunArgs } from "../../cli/commands/run"
import * as providers from "../../providers"
import type {
  IngestOptions,
  IngestResult,
  Provider,
  ProviderName,
  SearchOptions,
} from "../../types/provider"
import type { UnifiedSession } from "../../types/unified"
import { logger } from "../../utils/logger"
import { openRun, readJson, StageError } from "../files"
import { auditRun } from "../audit"
import { readLedger } from "../ledger"
import { protocolFactory } from "../registry"
import { buildReport } from "../report"
import { verifyRun } from "../verify"
import { FAKE_ENV, LLM_HOST, json, tokens } from "./fakes"
import { parityLLM, VirtualTime } from "./parity"

logger.setLevel("silent")

class ConversationMemory implements Provider {
  name = "mem0"
  readonly ingested: { containerTag: string; sessionId: string; roles: string[] }[] = []
  readonly searches: { query: string; options: SearchOptions }[] = []
  private readonly stored = new Map<string, UnifiedSession[]>()

  async initialize(): Promise<void> {}

  async ingest(sessions: UnifiedSession[], options: IngestOptions): Promise<IngestResult> {
    const held = this.stored.get(options.containerTag) ?? []
    this.stored.set(options.containerTag, [...held, ...sessions])
    for (const s of sessions) {
      this.ingested.push({
        containerTag: options.containerTag,
        sessionId: s.sessionId,
        roles: s.messages.map((m) => m.role),
      })
    }
    return { documentIds: sessions.map((s) => `event-${s.sessionId}`) }
  }

  async awaitIndexing(): Promise<void> {}

  async search(query: string, options: SearchOptions): Promise<unknown[]> {
    this.searches.push({ query, options })
    const wanted = tokens(query)
    return (this.stored.get(options.containerTag) ?? [])
      .map((s) => {
        const text = s.messages.map((m) => m.content).join("\n")
        let overlap = 0
        for (const t of tokens(text)) if (wanted.has(t)) overlap++
        return { memory: text.slice(0, 200), score: overlap, sessionId: s.sessionId }
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, options.limit ?? 10)
  }

  async clear(): Promise<void> {}
}

const memory = new ConversationMemory()
const realCreate = providers.createProvider
mock.module("../../providers", () => ({
  ...providers,
  createProvider: (name: ProviderName) => (name === "mem0" ? memory : realCreate(name)),
}))
afterAll(() => mock.restore())

describe("a protocol benchmark with a provider's own ingest and search", () => {
  test("BEAM: the provider ingests and searches; BEAM's prompt, judge and scoring do the rest", async () => {
    const { Orchestrator } = await import("../../orchestrator")
    const root = mkdtempSync(join(tmpdir(), "provider-run-"))
    const vt = new VirtualTime(1_800_000_000)
    const llm = parityLLM("beam", "gpt-4o")
    const hosts = new Set<string>()
    try {
      await new Orchestrator(root).run({
        provider: "mem0",
        benchmark: "beam",
        judgeModel: "gpt-4o",
        answeringModel: "gpt-4o",
        runId: "mem0-beam",
        limit: 4,
        concurrency: { default: 1 },
        runtime: {
          env: { OPENAI_API_KEY: "sk-fake-key-for-offline-tests" },
          sleep: vt.sleep,
          clock: vt.time,
          log: () => {},
          fetch: async (url, init) => {
            const u = new URL(url)
            hosts.add(u.host)
            const body = typeof init.body === "string" ? JSON.parse(init.body) : {}
            return u.host === "api.openai.com"
              ? llm.handle({ method: init.method ?? "GET", url: u, body })
              : json(599, { error: `offline test: unexpected host ${u.host}` })
          },
        },
      })

      const dir = join(root, "mem0-beam")
      const run = openRun(dir)
      const manifest = run.manifest()
      const plan = run.plan()
      const checkpoint = JSON.parse(await Bun.file(join(dir, "checkpoint.json")).text())

      // One container, ingested through the provider document by document, in the plan's order
      expect(plan.n_questions).toBe(4)
      expect(plan.units.length).toBe(1)
      const tag = "100K-01-mem0-beam"
      expect(plan.units[0].namespace).toBe(tag)
      expect(memory.ingested.map((i) => i.sessionId)).toEqual(
        plan.units[0].docs.map((d: any) => d.id)
      )
      expect(new Set(memory.ingested.map((i) => i.containerTag))).toEqual(new Set([tag]))
      // A session arrives as the conversation's own turns, not as one block of text
      expect(memory.ingested.every((i) => i.roles.length > 1)).toBe(true)
      expect(new Set(memory.ingested.flatMap((i) => i.roles))).toEqual(
        new Set(["user", "assistant"])
      )

      // One search per question, with the benchmark's query, through the provider
      const bench = protocolFactory("beam")({ tier: "100K" })
      const questions = bench.load().questions.slice(0, 4)
      expect(memory.searches.map((s) => s.query)).toEqual(
        questions.map((q) => bench.searchQuery(q))
      )
      expect(memory.searches.every((s) => s.options.containerTag === tag)).toBe(true)

      // The ledger holds the model calls and nothing else: BEAM's reader request, then BEAM's judge
      const ledger = [...readLedger(run.ledgerPath)] as any[]
      expect([...hosts]).toEqual(["api.openai.com"])
      expect(new Set(ledger.map((r) => r.kind))).toEqual(new Set(["llm"]))
      expect(ledger.filter((r) => r.purpose === "answer").length).toBe(4)
      for (const q of questions) {
        const trace = run.trace(q.qid)!
        expect(trace.status).toBe("judged")
        const expected = bench.answerRequest(q, trace.context, null)
        expect(trace.answer.request.model).toBe("gpt-4o")
        expect(trace.answer.request.messages).toEqual(expected.messages)
        expect(trace.context).toBe(JSON.stringify(trace.search.response.results, null, 2))
        expect(trace.judge.calls.length).toBeGreaterThan(0)
      }

      // One run format: the orchestrator's checkpoint and report, with the official scores in the report
      expect(checkpoint.provider).toBe("mem0")
      expect(checkpoint.judge).toBe("official")
      for (const q of Object.values<any>(checkpoint.questions)) {
        for (const phase of ["ingest", "indexing", "search", "answer", "evaluate"])
          expect(q.phases[phase].status).toBe("completed")
      }
      const report = readJson(join(dir, "report.json"))
      expect(report.summary.totalQuestions).toBe(4)
      expect(report.official.n_questions).toBe(4)
      expect(report.official.is_subset).toBe(true)
      expect(manifest.memory_provider).toBe("mem0")
      expect("supermemory_api" in manifest).toBe(false)

      const verification = verifyRun(dir, bench.aggregate.bind(bench), bench.rowExtras?.bind(bench))
      expect(verification.checks.filter((c) => !c.ok)).toEqual([])

      // Static HTML report renders non-document-store runs without crashing
      const htmlIndex = buildReport(dir, bench.aggregate.bind(bench), bench.rowExtras?.bind(bench))
      expect(existsSync(htmlIndex)).toBe(true)
      expect(readFileSync(htmlIndex, "utf8")).toContain("Provider mem0.")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 120_000)

  test("BEAM with benchmarkSettings loads the requested tier and resumes cleanly", async () => {
    const { Orchestrator } = await import("../../orchestrator")
    const root = mkdtempSync(join(tmpdir(), "provider-run-"))
    const vt = new VirtualTime(1_800_000_000)
    const llm = parityLLM("beam", "gpt-4o")
    const runtime = {
      env: { OPENAI_API_KEY: "sk-fake-key-for-offline-tests" },
      sleep: vt.sleep,
      clock: vt.time,
      log: () => {},
      fetch: async (url: string, init: RequestInit) => {
        const u = new URL(url)
        const body = typeof init.body === "string" ? JSON.parse(init.body) : {}
        return u.host === "api.openai.com"
          ? llm.handle({ method: init.method ?? "GET", url: u, body })
          : json(599, { error: `offline test: unexpected host ${u.host}` })
      },
    }
    try {
      await new Orchestrator(root).run({
        provider: "mem0",
        benchmark: "beam",
        judgeModel: "gpt-4o",
        answeringModel: "gpt-4o",
        runId: "mem0-beam-500k",
        limit: 2,
        benchmarkSettings: { tier: "500K" },
        phases: ["ingest", "indexing"],
        concurrency: { default: 1 },
        runtime,
      })
      const dir = join(root, "mem0-beam-500k")
      const plan = openRun(dir).plan()
      expect(plan.units[0].key).toBe("500K-01")
      expect(openRun(dir).manifest().config.benchmark).toEqual({ tier: "500K" })

      // Resuming without passing benchmarkSettings again reads the recorded tier from manifest.json
      await new Orchestrator(root).run({
        provider: "mem0",
        benchmark: "beam",
        judgeModel: "gpt-4o",
        answeringModel: "gpt-4o",
        runId: "mem0-beam-500k",
        concurrency: { default: 1 },
        runtime,
      })
      const bench = protocolFactory("beam")({ tier: "500K" })
      const verification = verifyRun(dir, bench.aggregate.bind(bench), bench.rowExtras?.bind(bench))
      expect(verification.checks.filter((c) => !c.ok)).toEqual([])
      const htmlIndex = buildReport(dir, bench.aggregate.bind(bench), bench.rowExtras?.bind(bench))
      expect(existsSync(htmlIndex)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 120_000)

  test("CLI accepts --preset with -b and no -p (defaults provider to supermemory)", () => {
    const runParsed = parseRunArgs(["-b", "locomo", "--preset", "published"])
    expect(runParsed).not.toBeNull()
    expect(runParsed?.benchmark).toBe("locomo")
    expect(runParsed?.preset).toBe("published")

    const ingestParsed = parseIngestArgs(["-b", "locomo", "--preset", "published"])
    expect(ingestParsed).not.toBeNull()
    expect(ingestParsed?.benchmark).toBe("locomo")
    expect(ingestParsed?.preset).toBe("published")
  })

  test("ATM-Bench from a settings file: one archive for every question, each item one message", async () => {
    const { Orchestrator } = await import("../../orchestrator")
    const root = mkdtempSync(join(tmpdir(), "provider-run-"))
    const vt = new VirtualTime(1_800_000_000)
    const llm = parityLLM("atm", "fake-reader")
    const before = memory.ingested.length
    // Settings with no table for the provider: its own ingest and search, on part of the archive
    const settings = {
      run: {
        id: "mem0-atm",
        benchmark: "atm_bench",
        subset: { max_docs_per_unit: 150, max_questions_per_unit: 3 },
      },
      providers: { fake: { base_url: `https://${LLM_HOST}/v1`, api_key_env: "FAKE_LLM_KEY" } },
      reader: { provider: "fake", model: "fake-reader", rationale: "offline test double" },
      judge: { provider: "fake" },
    }
    try {
      await new Orchestrator(root).run({
        provider: "mem0",
        benchmark: "atmbench",
        judgeModel: "official",
        runId: "mem0-atm",
        settings,
        concurrency: { default: 1 },
        runtime: {
          env: FAKE_ENV,
          sleep: vt.sleep,
          clock: vt.time,
          log: () => {},
          fetch: async (url, init) =>
            llm.handle({
              method: init.method ?? "GET",
              url: new URL(url),
              body: typeof init.body === "string" ? JSON.parse(init.body) : {},
            }),
        },
      })
      const dir = join(root, "mem0-atm")
      const plan = openRun(dir).plan()
      const ingested = memory.ingested.slice(before)
      expect(plan.units.length).toBe(1)
      expect(ingested.map((i) => i.sessionId)).toEqual(plan.units[0].docs.map((d: any) => d.id))
      expect(ingested.every((i) => i.roles.length === 1)).toBe(true)
      // The checkpoint stays small: the archive's record is the container's own file, not copied per question
      const checkpoint = await Bun.file(join(dir, "checkpoint.json")).text()
      expect(checkpoint.length).toBeLessThan(20_000)
      const report = readJson(join(dir, "report.json"))
      expect(report.official.n_questions).toBe(3)
      expect(report.official.is_subset).toBe(true)
      const bench = protocolFactory("atm_bench")({})
      const verification = verifyRun(dir, bench.aggregate.bind(bench), bench.rowExtras?.bind(bench))
      expect(verification.checks.filter((c) => !c.ok)).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 120_000)

  test("OpenAI fallback records direct api.openai.com in manifest, omits false router deviation, and blocks mid-run endpoint switch", async () => {
    const { Orchestrator } = await import("../../orchestrator")
    const root = mkdtempSync(join(tmpdir(), "provider-fallback-"))
    const vt = new VirtualTime(1_800_000_000)
    const llm = parityLLM("beam", "gpt-4o")
    const openRouterSettings = () => ({
      run: {
        id: "beam-direct-fallback",
        benchmark: "beam",
        subset: { max_units: 1, max_questions_per_unit: 2 },
      },
      benchmark: { tier: "100K" },
      providers: {
        openai: {
          type: "openai_compatible",
          base_url: "https://openrouter.ai/api/v1",
          api_key_env: "OPENROUTER_API_KEY",
          model_prefix: "openai/",
          rpm: 60,
        },
      },
      reader: { provider: "openai", model: "gpt-4o", rationale: "offline fallback test" },
      judge: { provider: "openai" },
    })

    const directHosts = new Set<string>()
    const directModels: string[] = []
    const directFetch = async (url: string, init: RequestInit) => {
      const u = new URL(url)
      directHosts.add(u.host)
      const body = typeof init.body === "string" ? JSON.parse(init.body) : {}
      if (body.model) directModels.push(body.model)
      return u.host === "api.openai.com"
        ? llm.handle({ method: init.method ?? "GET", url: u, body })
        : json(599, { error: `unexpected host ${u.host}` })
    }

    try {
      await new Orchestrator(root).run({
        provider: "mem0",
        benchmark: "beam",
        judgeModel: "official",
        runId: "beam-direct-fallback",
        settings: openRouterSettings(),
        concurrency: { default: 1 },
        runtime: {
          env: { OPENAI_API_KEY: "sk-fake-direct-key" },
          sleep: vt.sleep,
          clock: vt.time,
          log: () => {},
          fetch: directFetch,
        },
      })

      const dir = join(root, "beam-direct-fallback")
      const manifest = openRun(dir).manifest()
      expect([...directHosts]).toEqual(["api.openai.com"])
      expect(directModels.every((m) => !m.startsWith("openai/"))).toBe(true)
      expect(manifest.config.providers.openai).toEqual({
        type: "openai_compatible",
        base_url: "https://api.openai.com/v1",
        api_key_env: "OPENAI_API_KEY",
        rpm: 60,
      })
      expect(
        manifest.deviations_from_official_protocol.some(
          (d: string) => d.includes("openrouter.ai") || d.includes("through a router")
        )
      ).toBe(false)

      const report = readJson(join(dir, "report.json"))
      expect(
        report.official.deviations_from_official_protocol.some(
          (d: string) => d.includes("openrouter.ai") || d.includes("through a router")
        )
      ).toBe(false)

      const bench = protocolFactory("beam")({ tier: "100K" })
      const verification = verifyRun(dir, bench.aggregate.bind(bench), bench.rowExtras?.bind(bench))
      expect(verification.checks.filter((c) => !c.ok)).toEqual([])
      expect(auditRun(dir).filter((c) => !c.ok)).toEqual([])

      const html = readFileSync(
        buildReport(dir, bench.aggregate.bind(bench), bench.rowExtras?.bind(bench)),
        "utf8"
      )
      expect(html).not.toContain("openrouter.ai")
      expect(html).not.toContain("through a router")

      // Resuming with the same direct-OpenAI environment matches config_sha256.
      await new Orchestrator(root).run({
        provider: "mem0",
        benchmark: "beam",
        judgeModel: "official",
        runId: "beam-direct-fallback",
        settings: openRouterSettings(),
        concurrency: { default: 1 },
        runtime: {
          env: { OPENAI_API_KEY: "sk-fake-direct-key" },
          sleep: vt.sleep,
          clock: vt.time,
          log: () => {},
          fetch: directFetch,
        },
      })

      // Resuming with OPENROUTER_API_KEY now set refuses a silent mid-run provider switch.
      const switched = await new Orchestrator(root)
        .run({
          provider: "mem0",
          benchmark: "beam",
          judgeModel: "official",
          runId: "beam-direct-fallback",
          settings: openRouterSettings(),
          concurrency: { default: 1 },
          runtime: {
            env: { OPENROUTER_API_KEY: "sk-fake-or-key", OPENAI_API_KEY: "sk-fake-direct-key" },
            sleep: vt.sleep,
            clock: vt.time,
            log: () => {},
            fetch: directFetch,
          },
        })
        .then(
          () => null,
          (exc) => exc as Error
        )
      expect(switched).toBeInstanceOf(StageError)
      expect(switched?.message).toContain("configuration differs")

      // When OPENROUTER_API_KEY is present, OpenRouter is used and the router deviation is recorded.
      const routerHosts = new Set<string>()
      const routerModels: string[] = []
      const routerCfg = openRouterSettings()
      routerCfg.run.id = "beam-via-openrouter"
      await new Orchestrator(root).run({
        provider: "mem0",
        benchmark: "beam",
        judgeModel: "official",
        runId: "beam-via-openrouter",
        settings: routerCfg,
        concurrency: { default: 1 },
        runtime: {
          env: { OPENROUTER_API_KEY: "sk-fake-or-key", OPENAI_API_KEY: "sk-fake-direct-key" },
          sleep: vt.sleep,
          clock: vt.time,
          log: () => {},
          fetch: async (url, init) => {
            const u = new URL(url)
            routerHosts.add(u.host)
            const body = typeof init.body === "string" ? JSON.parse(init.body) : {}
            if (body.model) routerModels.push(body.model)
            return u.host === "openrouter.ai"
              ? llm.handle({ method: init.method ?? "GET", url: u, body })
              : json(599, { error: `unexpected host ${u.host}` })
          },
        },
      })

      const routerDir = join(root, "beam-via-openrouter")
      const routerManifest = openRun(routerDir).manifest()
      expect([...routerHosts]).toEqual(["openrouter.ai"])
      expect(routerModels.every((m) => m.startsWith("openai/"))).toBe(true)
      expect(routerManifest.config.providers.openai.base_url).toBe("https://openrouter.ai/api/v1")
      expect(routerManifest.config.providers.openai.model_prefix).toBe("openai/")
      expect(
        routerManifest.deviations_from_official_protocol.some((d: string) =>
          d.includes("reached through a router at https://openrouter.ai/api/v1")
        )
      ).toBe(true)
      const routerVerify = verifyRun(
        routerDir,
        bench.aggregate.bind(bench),
        bench.rowExtras?.bind(bench)
      )
      expect(routerVerify.checks.filter((c) => !c.ok)).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 120_000)
})
