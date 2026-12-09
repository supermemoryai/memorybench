import type { ProviderName } from "../../types/provider"
import type { BenchmarkName } from "../../types/benchmark"
import { orchestrator, CheckpointManager } from "../../orchestrator"
import { getAvailableProviders } from "../../providers"
import { getAvailableBenchmarks } from "../../benchmarks"
import { logger } from "../../utils/logger"
import { Orchestrator } from "../../orchestrator"
import { existsSync, readFileSync } from "fs"
import { runStopping, settingsRuns } from "./run"

interface IngestArgs {
  provider?: string
  benchmark?: string
  runId: string
  force?: boolean
  /** As for `run`: named settings, under which the benchmark's documents are ingested as its protocol fixes them */
  preset?: string
  config?: string
  benchmarkConfig?: Record<string, unknown>
  runsDir?: string
  runIdGenerated?: boolean
}

function parseJsonArg(value: string): Record<string, unknown> | null {
  try {
    const raw = value.trim().startsWith("{")
      ? value
      : existsSync(value)
        ? readFileSync(value, "utf8")
        : ""
    const parsed = JSON.parse(raw)
    return typeof parsed === "object" && parsed !== null ? parsed : null
  } catch {
    return null
  }
}

function generateRunId(): string {
  const now = new Date()
  const date = now.toISOString().slice(0, 10).replace(/-/g, "")
  const time = now.toISOString().slice(11, 19).replace(/:/g, "")
  return `run-${date}-${time}`
}

export function parseIngestArgs(args: string[]): IngestArgs | null {
  const parsed: Partial<IngestArgs> = {}

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "-p" || arg === "--provider") {
      parsed.provider = args[++i]
    } else if (arg === "-b" || arg === "--benchmark") {
      parsed.benchmark = args[++i]
    } else if (arg === "-r" || arg === "--run-id") {
      parsed.runId = args[++i]
    } else if (arg === "--force") {
      parsed.force = true
    } else if (arg === "--preset") {
      parsed.preset = args[++i]
    } else if (arg === "-c" || arg === "--config") {
      parsed.config = args[++i]
    } else if (arg === "--runs-dir") {
      parsed.runsDir = args[++i]
    } else if (arg === "--benchmark-config") {
      const benchmarkConfig = parseJsonArg(args[++i])
      if (!benchmarkConfig) {
        logger.error("--benchmark-config must be a JSON object or a path to a JSON file")
        return null
      }
      parsed.benchmarkConfig = benchmarkConfig
    }
  }

  // Either runId alone (for continuation), preset/config, or provider+benchmark (for new run)
  if (
    !parsed.runId &&
    !parsed.config &&
    !(parsed.preset && parsed.benchmark) &&
    (!parsed.provider || !parsed.benchmark)
  ) {
    return null
  }

  if (!parsed.runId) {
    parsed.runId = generateRunId()
    parsed.runIdGenerated = true
  }

  return parsed as IngestArgs
}

export async function ingestCommand(args: string[]): Promise<void> {
  const parsed = parseIngestArgs(args)

  if (!parsed) {
    console.log("Usage:")
    console.log(
      "  New run:      bun run src/index.ts ingest -p <provider> -b <benchmark> [-r <runId>] [--force]"
    )
    console.log("  Continue run: bun run src/index.ts ingest -r <runId>")
    console.log("")
    console.log("Options:")
    console.log(`  -p, --provider   Provider: ${getAvailableProviders().join(", ")}`)
    console.log(`  -b, --benchmark  Benchmark: ${getAvailableBenchmarks().join(", ")}`)
    console.log("  -r, --run-id     Run identifier")
    console.log("  --force          Clear existing checkpoint and start fresh")
    console.log(
      "  --preset NAME    Ingest under the benchmark's protocol with a named settings file (see `run`)"
    )
    console.log("  -c, --config     Like --preset, for a settings file of your own")
    console.log("  --runs-dir DIR   Where run directories go (default: data/runs)")
    return
  }

  const checkpointManager = new CheckpointManager(parsed.runsDir)
  const runner = parsed.runsDir ? new Orchestrator(parsed.runsDir) : orchestrator

  if (parsed.preset || parsed.config) {
    let runs
    try {
      runs = settingsRuns(parsed)
    } catch (exc) {
      console.error((exc as Error).message)
      process.exitCode = 1
      return
    }
    const provider = parsed.provider ?? "supermemory"
    if (!getAvailableProviders().includes(provider as ProviderName)) {
      console.error(`Invalid provider: ${provider}`)
      process.exitCode = 1
      return
    }
    for (const run of runs) {
      logger.info(`Settings: ${run.file}, run id ${run.runId}`)
      await runStopping(() =>
        runner.ingest({
          provider: provider as ProviderName,
          benchmark: run.benchmark,
          runId: run.runId,
          settings: run.settings,
          force: parsed.force,
        })
      )
      if (process.exitCode) return
    }
    return
  }

  if (checkpointManager.exists(parsed.runId)) {
    const checkpoint = checkpointManager.load(parsed.runId)!

    if (parsed.provider && parsed.provider !== checkpoint.provider) {
      logger.error(
        `Run ${parsed.runId} exists with provider ${checkpoint.provider}, not ${parsed.provider}`
      )
      return
    }
    if (parsed.benchmark && parsed.benchmark !== checkpoint.benchmark) {
      logger.error(
        `Run ${parsed.runId} exists with benchmark ${checkpoint.benchmark}, not ${parsed.benchmark}`
      )
      return
    }

    parsed.provider = checkpoint.provider
    parsed.benchmark = checkpoint.benchmark
    logger.info(
      `Continuing ingest for ${parsed.runId} (${checkpoint.provider}/${checkpoint.benchmark})`
    )
  } else {
    if (!parsed.provider || !parsed.benchmark) {
      logger.error("New run requires -p/--provider and -b/--benchmark")
      return
    }

    if (!getAvailableProviders().includes(parsed.provider as ProviderName)) {
      console.error(`Invalid provider: ${parsed.provider}`)
      return
    }

    if (!getAvailableBenchmarks().includes(parsed.benchmark as BenchmarkName)) {
      console.error(`Invalid benchmark: ${parsed.benchmark}`)
      return
    }
  }

  await runStopping(() =>
    runner.ingest({
      provider: parsed.provider as ProviderName,
      benchmark: parsed.benchmark as BenchmarkName,
      runId: parsed.runId,
      force: parsed.force,
      benchmarkSettings: parsed.benchmarkConfig,
    })
  )
}
