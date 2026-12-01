import { existsSync, mkdirSync, cpSync, readFileSync, writeFileSync } from "fs"
import { join } from "path"
import { SupermemoryProvider, type SupermemorySettings } from "../src/providers/supermemory"
import type { FoldHistoryInputItem } from "../src/providers/supermemory/fold-history"
import { orchestrator, CheckpointManager } from "../src/orchestrator"
import { getModelConfig, DEFAULT_ANSWERING_MODEL } from "../src/utils/models"
import { countTokens } from "../src/utils/tokens"

export interface AblationConfigSpec {
  id: "A" | "B" | "C" | "D" | "E" | "F"
  label: string
  settings: SupermemorySettings
}

export const ABLATION_CONFIGS: AblationConfigSpec[] = [
  { id: "A", label: "Baseline", settings: {} },
  { id: "B", label: "Rerank aggregate", settings: { rerank: "aggregate" } },
  { id: "C", label: "Include related", settings: { include: { related: true } } },
  {
    id: "D",
    label: "Related + foldHistory",
    settings: { include: { related: true }, foldHistory: true },
  },
  {
    id: "E",
    label: "Related + forgotten + foldHistory",
    settings: { include: { related: true, forgotten: true }, foldHistory: true },
  },
  {
    id: "F",
    label: "Related + forgotten + foldHistory + threshold 0.3",
    settings: { include: { related: true, forgotten: true }, foldHistory: true, threshold: 0.3 },
  },
]

interface SyntheticFixture {
  questionId: string
  question: string
  expectedSubstrings: string[]
  requiresHistory: boolean
  requiresForgotten: boolean
  requiresLowThreshold: boolean
  rawResults: FoldHistoryInputItem[]
}

const SYNTHETIC_FIXTURES: SyntheticFixture[] = [
  {
    questionId: "syn-reversal-1",
    question: "Did we ever try Redis for auth sessions and why did we stop?",
    expectedSubstrings: ["Redis", "eviction", "Postgres", "SUPERSEDED", "CURRENT"],
    requiresHistory: true,
    requiresForgotten: true,
    requiresLowThreshold: false,
    rawResults: [
      {
        id: "auth-3",
        memory: "Rolled auth sessions back to Postgres due to eviction bugs",
        similarity: 0.88,
        isLatest: true,
        version: 3,
        metadata: { sessionDate: "2025-05-18" },
        included: {
          related: {
            parents: [
              {
                id: "auth-1",
                relation: "updates",
                version: 1,
                isLatest: false,
                memory: "Team chose Postgres for auth sessions",
                metadata: { sessionDate: "2025-01-12" },
              },
              {
                id: "auth-2",
                relation: "updates",
                version: 2,
                isLatest: false,
                memory: "Switched auth sessions to Redis for speed",
                metadata: { sessionDate: "2025-03-04" },
              },
            ],
          },
        },
      },
    ],
  },
  {
    questionId: "syn-before-2",
    question: "Where did I initially keep my old sneakers?",
    expectedSubstrings: ["hallway closet", "garage rack", "SUPERSEDED"],
    requiresHistory: true,
    requiresForgotten: true,
    requiresLowThreshold: false,
    rawResults: [
      {
        id: "sneakers-2",
        memory: "Old sneakers are stored on the garage rack",
        similarity: 0.79,
        isLatest: true,
        version: 2,
        metadata: { sessionDate: "2025-04-02" },
        included: {
          related: {
            parents: [
              {
                id: "sneakers-1",
                relation: "updates",
                version: 1,
                isLatest: false,
                memory: "Old sneakers are kept in the hallway closet",
                metadata: { sessionDate: "2024-11-10" },
              },
            ],
          },
        },
      },
    ],
  },
  {
    questionId: "syn-current-3",
    question: "What database do we currently use for auth sessions?",
    expectedSubstrings: ["Postgres"],
    requiresHistory: false,
    requiresForgotten: false,
    requiresLowThreshold: false,
    rawResults: [
      {
        id: "auth-3",
        memory: "Rolled auth sessions back to Postgres due to eviction bugs",
        similarity: 0.91,
        isLatest: true,
        version: 3,
        metadata: { sessionDate: "2025-05-18" },
        included: {
          related: {
            parents: [
              {
                id: "auth-2",
                relation: "updates",
                version: 2,
                isLatest: false,
                memory: "Switched auth sessions to Redis for speed",
                metadata: { sessionDate: "2025-03-04" },
              },
            ],
          },
        },
      },
    ],
  },
  {
    questionId: "syn-lowsim-4",
    question: "Which coffee shop did Alex recommend in Seattle?",
    expectedSubstrings: ["Victrola"],
    requiresHistory: false,
    requiresForgotten: false,
    requiresLowThreshold: true,
    rawResults: [
      {
        id: "coffee-1",
        memory: "Alex recommended Victrola Coffee Roasters on Pike Street",
        similarity: 0.36,
        isLatest: true,
        metadata: { sessionDate: "2024-09-14" },
      },
    ],
  },
]

interface AblationRow {
  config: string
  settings: string
  accuracy: string
  p50Ms: number
  p95Ms: number
  avgContextTokens: number
  apiOpsPerQ: number
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Math.round(sorted[idx])
}

function formatMarkdownTable(rows: AblationRow[]): string {
  const header =
    "| Config | Settings | Accuracy | p50 Latency (ms) | p95 Latency (ms) | Avg Context Tokens | API Ops/Q |"
  const sep = "| --- | --- | --- | ---: | ---: | ---: | ---: |"
  const lines = rows.map(
    (r) =>
      `| ${r.config} | \`${r.settings}\` | ${r.accuracy} | ${r.p50Ms} | ${r.p95Ms} | ${r.avgContextTokens} | ${r.apiOpsPerQ} |`
  )
  return [header, sep, ...lines].join("\n")
}

function filterFixtureResults(
  fixture: SyntheticFixture,
  settings: SupermemorySettings
): FoldHistoryInputItem[] {
  const threshold = settings.threshold ?? 0.6
  return fixture.rawResults
    .filter((item) => (item.similarity ?? 1) >= threshold)
    .map((item) => {
      if (!settings.include?.related) {
        const { included: _ignored, ...rest } = item
        return rest
      }
      if (!settings.include?.forgotten && item.included?.related) {
        return {
          ...item,
          included: {
            ...item.included,
            related: {
              parents: item.included.related.parents?.filter((p) => p.isLatest !== false),
              children: item.included.related.children?.filter((c) => c.isLatest !== false),
              siblings: item.included.related.siblings?.filter((s) => s.isLatest !== false),
            },
          },
        }
      }
      return item
    })
}

async function runDryRun(): Promise<void> {
  const modelConfig = getModelConfig(DEFAULT_ANSWERING_MODEL)
  const rows: AblationRow[] = []

  for (const cfg of ABLATION_CONFIGS) {
    const provider = new SupermemoryProvider()
    await provider.initialize({ apiKey: "dry-run-key", ...cfg.settings })

    let correct = 0
    const latencies: number[] = []
    let totalTokens = 0

    for (const fixture of SYNTHETIC_FIXTURES) {
      const start = performance.now()
      const filtered = filterFixtureResults(fixture, cfg.settings)
      const contextStr = provider.prompts.formatContext!(filtered)
      const duration = Math.max(1, performance.now() - start)
      latencies.push(duration)

      totalTokens += countTokens(contextStr, modelConfig)
      const hasAll = fixture.expectedSubstrings.every((sub) => contextStr.includes(sub))
      if (hasAll) correct++
    }

    latencies.sort((a, b) => a - b)
    const pct = ((correct / SYNTHETIC_FIXTURES.length) * 100).toFixed(1)
    rows.push({
      config: `${cfg.id} (${cfg.label})`,
      settings: JSON.stringify(cfg.settings),
      accuracy: `${pct}% (${correct}/${SYNTHETIC_FIXTURES.length})`,
      p50Ms: percentile(latencies, 50),
      p95Ms: percentile(latencies, 95),
      avgContextTokens: Math.round(totalTokens / SYNTHETIC_FIXTURES.length),
      apiOpsPerQ: 1,
    })
  }

  console.log("# Phase 0 Ablation (Dry-Run Synthetic Fixtures)\n")
  console.log(formatMarkdownTable(rows))
}

interface LiveArgs {
  benchmark: "longmemeval" | "locomo"
  baseRunId: string
  sample: number
  answeringModel: string
  judgeModel: string
}

function parseLiveArgs(argv: string[]): LiveArgs {
  const getArg = (flag: string, fallback: string): string => {
    const idx = argv.indexOf(flag)
    return idx !== -1 && argv[idx + 1] ? argv[idx + 1] : fallback
  }
  const benchmark = getArg("-b", "longmemeval") as "longmemeval" | "locomo"
  const sample = parseInt(getArg("-s", "5"), 10)
  const baseRunId = getArg("-r", `phase0-${benchmark}-base`)
  const answeringModel = getArg("-m", DEFAULT_ANSWERING_MODEL)
  const judgeModel = getArg("-j", "gpt-4o")
  return { benchmark, baseRunId, sample, answeringModel, judgeModel }
}

async function runLive(argv: string[]): Promise<void> {
  if (!process.env.SUPERMEMORY_API_KEY) {
    throw new Error("SUPERMEMORY_API_KEY is required for live mode")
  }

  const { benchmark, baseRunId, sample, answeringModel, judgeModel } = parseLiveArgs(argv)
  const checkpointManager = new CheckpointManager()
  const modelConfig = getModelConfig(answeringModel)

  // Step 1: Ensure base run has ingested & indexed once (Config A)
  if (!checkpointManager.exists(baseRunId)) {
    console.log(`Creating base run ${baseRunId} (ingest + indexing + Config A)...`)
    await orchestrator.run({
      provider: "supermemory",
      benchmark,
      runId: baseRunId,
      answeringModel,
      judgeModel,
      sampling: { mode: "sample", sampleType: "consecutive", perCategory: sample },
      providerConfig: ABLATION_CONFIGS[0].settings as Record<string, unknown>,
    })
  }

  const baseDir = join(process.cwd(), "data", "runs", baseRunId)
  const rows: AblationRow[] = []

  // Step 2: Clone ingested checkpoint per config and re-run from search phase (-f search)
  for (const cfg of ABLATION_CONFIGS) {
    const cfgRunId = cfg.id === "A" ? baseRunId : `${baseRunId}-${cfg.id}`
    const cfgDir = join(process.cwd(), "data", "runs", cfgRunId)

    if (cfg.id !== "A") {
      if (!existsSync(cfgDir)) {
        mkdirSync(cfgDir, { recursive: true })
        cpSync(baseDir, cfgDir, { recursive: true })
      }
      const cpPath = join(cfgDir, "checkpoint.json")
      const cp = JSON.parse(readFileSync(cpPath, "utf8"))
      cp.runId = cfgRunId
      cp.providerConfig = cfg.settings
      for (const q of Object.values(cp.questions) as Array<{
        phases: Record<string, { status: string }>
      }>) {
        q.phases.search = { status: "pending" }
        q.phases.answer = { status: "pending" }
        q.phases.evaluate = { status: "pending" }
      }
      writeFileSync(cpPath, JSON.stringify(cp, null, 2))

      await orchestrator.run({
        provider: "supermemory",
        benchmark,
        runId: cfgRunId,
        answeringModel,
        judgeModel,
        phases: ["search", "answer", "evaluate", "report"],
        providerConfig: cfg.settings as Record<string, unknown>,
      })
    }

    const reportPath = join(cfgDir, "report.json")
    const cp = checkpointManager.load(cfgRunId)!
    const latencies: number[] = []
    let totalTokens = 0
    let qCount = 0

    for (const q of Object.values(cp.questions)) {
      if (q.phases.search.durationMs) latencies.push(q.phases.search.durationMs)
      if (q.phases.answer.contextTokens) totalTokens += q.phases.answer.contextTokens
      qCount++
    }
    latencies.sort((a, b) => a - b)

    let accuracyStr = "N/A"
    if (existsSync(reportPath)) {
      const report = JSON.parse(readFileSync(reportPath, "utf8"))
      const acc = (report.summary.accuracy * 100).toFixed(1)
      accuracyStr = `${acc}% (${report.summary.correctCount}/${report.summary.totalQuestions})`
    }

    rows.push({
      config: `${cfg.id} (${cfg.label})`,
      settings: JSON.stringify(cfg.settings),
      accuracy: accuracyStr,
      p50Ms: percentile(latencies, 50),
      p95Ms: percentile(latencies, 95),
      avgContextTokens: qCount > 0 ? Math.round(totalTokens / qCount) : 0,
      apiOpsPerQ: 1,
    })
  }

  console.log(`\n# Phase 0 Ablation (${benchmark}, sample=${sample}, model=${modelConfig.id})\n`)
  console.log(formatMarkdownTable(rows))
}

const args = process.argv.slice(2)
if (args.includes("--dry-run")) {
  await runDryRun()
} else {
  await runLive(args)
}
