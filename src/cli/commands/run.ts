import type { ProviderName } from "../../types/provider"
import type { BenchmarkName } from "../../types/benchmark"
import type { PhaseId, SamplingConfig, SampleType } from "../../types/checkpoint"
import type { ConcurrencyConfig } from "../../types/concurrency"
import { PHASE_ORDER, getPhasesFromPhase } from "../../types/checkpoint"
import { orchestrator, CheckpointManager } from "../../orchestrator"
import { getAvailableProviders } from "../../providers"
import { getAvailableBenchmarks } from "../../benchmarks"
import { listAvailableModels, DEFAULT_ANSWERING_MODEL } from "../../utils/models"
import { logger } from "../../utils/logger"
import { existsSync, readFileSync } from "fs"
import { basename } from "path"
import { StageError, type Config } from "../../protocol/files"
import {
  PROTOCOL_BENCHMARKS,
  PUBLISHED_PRESETS,
  loadSettings,
  presetFiles,
} from "../../orchestrator/settings"
import { Orchestrator } from "../../orchestrator"

const DEFAULT_JUDGE_MODEL = "gpt-4o"

interface RunArgs {
  provider?: string
  benchmark?: string
  judgeModel?: string
  runId: string
  answeringModel?: string
  limit?: number
  sample?: number
  sampleType?: SampleType
  force?: boolean
  fromPhase?: PhaseId
  concurrency?: ConcurrencyConfig
  providerConfig?: Record<string, unknown>
  /** "published", or the name of one of the benchmark's settings files: the run follows those settings */
  preset?: string
  /** A run settings file; like --preset, for a file of your own */
  config?: string
  /** [benchmark] settings for a benchmark that exists only under its protocol (BEAM's tier) */
  benchmarkConfig?: Record<string, unknown>
  /** Where run directories go (default: data/runs) */
  runsDir?: string
  /** No -r was passed: `runId` is a generated one */
  runIdGenerated?: boolean
}

interface SettingsRun {
  runId: string
  benchmark: BenchmarkName
  settings: Config
  file: string
}

/**
 * The runs `--preset` or `--config` asks for. A run id defaults to the settings file's name, so repeating the
 * command continues the run; a preset of several files (BEAM's tiers) gets `<run id>-<file name>` for each.
 */
export function settingsRuns(parsed: {
  preset?: string
  config?: string
  benchmark?: string
  runId?: string
  runIdGenerated?: boolean
}): SettingsRun[] {
  const runId = parsed.runIdGenerated ? undefined : parsed.runId
  let files: string[]
  if (parsed.config) {
    if (!runId) throw new Error("--config needs a run id: pass -r/--run-id")
    files = [parsed.config]
  } else {
    if (!parsed.benchmark) throw new Error("--preset needs a benchmark: pass -b/--benchmark")
    files = presetFiles(parsed.benchmark as BenchmarkName, parsed.preset!)
  }
  return files.map((file) => {
    const name = basename(file, ".toml")
    const id = !runId ? name : files.length > 1 ? `${runId}-${name}` : runId
    const settings = loadSettings(file, id)
    const benchmark = PROTOCOL_BENCHMARKS[settings.run.benchmark]
    if (parsed.benchmark && parsed.benchmark !== benchmark) {
      throw new Error(
        `${file} is for benchmark '${settings.run.benchmark}' (${benchmark}), not '${parsed.benchmark}'`
      )
    }
    return { runId: id, benchmark, settings, file }
  })
}

/** Runs the orchestrator; a run that a protocol's rule stops ends with its reason and exit code 1 */
export async function runStopping(run: () => Promise<void>): Promise<void> {
  try {
    await run()
  } catch (exc) {
    let cause: unknown = exc
    for (let depth = 0; cause instanceof Error && depth < 5; depth++) {
      if (cause instanceof StageError) {
        console.error(`STOPPED: ${cause.message}`)
        process.exitCode = 1
        return
      }
      cause = cause.cause
    }
    throw exc
  }
}

/** Accepts inline JSON or a path to a JSON file */
function parseProviderConfig(value: string): Record<string, unknown> | null {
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

export function parseRunArgs(args: string[]): RunArgs | null {
  const parsed: Partial<RunArgs> = {}
  const concurrency: Partial<ConcurrencyConfig> = {}

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "-p" || arg === "--provider") {
      parsed.provider = args[++i]
    } else if (arg === "-b" || arg === "--benchmark") {
      parsed.benchmark = args[++i]
    } else if (arg === "-j" || arg === "--judge") {
      parsed.judgeModel = args[++i]
    } else if (arg === "-r" || arg === "--run-id") {
      parsed.runId = args[++i]
    } else if (arg === "-m" || arg === "--answering-model") {
      parsed.answeringModel = args[++i]
    } else if (arg === "-l" || arg === "--limit") {
      parsed.limit = parseInt(args[++i], 10)
    } else if (arg === "-s" || arg === "--sample") {
      parsed.sample = parseInt(args[++i], 10)
    } else if (arg === "--sample-type") {
      const type = args[++i] as SampleType
      if (type === "consecutive" || type === "random") {
        parsed.sampleType = type
      } else {
        logger.error(`Invalid sample type: ${type}. Valid types: consecutive, random`)
        return null
      }
    } else if (arg === "-f" || arg === "--from-phase") {
      const phase = args[++i] as PhaseId
      if (PHASE_ORDER.includes(phase)) {
        parsed.fromPhase = phase
      } else {
        logger.error(`Invalid phase: ${phase}. Valid phases: ${PHASE_ORDER.join(", ")}`)
        return null
      }
    } else if (arg === "--concurrency") {
      concurrency.default = parseInt(args[++i], 10)
    } else if (arg === "--concurrency-ingest") {
      concurrency.ingest = parseInt(args[++i], 10)
    } else if (arg === "--concurrency-indexing") {
      concurrency.indexing = parseInt(args[++i], 10)
    } else if (arg === "--concurrency-search") {
      concurrency.search = parseInt(args[++i], 10)
    } else if (arg === "--concurrency-answer") {
      concurrency.answer = parseInt(args[++i], 10)
    } else if (arg === "--concurrency-evaluate") {
      concurrency.evaluate = parseInt(args[++i], 10)
    } else if (arg === "--force") {
      parsed.force = true
    } else if (arg === "--preset") {
      parsed.preset = args[++i]
    } else if (arg === "-c" || arg === "--config") {
      parsed.config = args[++i]
    } else if (arg === "--runs-dir") {
      parsed.runsDir = args[++i]
    } else if (arg === "--benchmark-config") {
      const benchmarkConfig = parseProviderConfig(args[++i])
      if (!benchmarkConfig) {
        logger.error("--benchmark-config must be a JSON object or a path to a JSON file")
        return null
      }
      parsed.benchmarkConfig = benchmarkConfig
    } else if (arg === "--provider-config") {
      const providerConfig = parseProviderConfig(args[++i])
      if (!providerConfig) {
        logger.error("--provider-config must be a JSON object or a path to a JSON file")
        return null
      }
      parsed.providerConfig = providerConfig
    }
  }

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

  if (Object.keys(concurrency).length > 0) {
    parsed.concurrency = concurrency as ConcurrencyConfig
  }

  return parsed as RunArgs
}

export async function runCommand(args: string[]): Promise<void> {
  const parsed = parseRunArgs(args)

  if (!parsed) {
    console.log("Usage:")
    console.log(
      "  New run:        bun run src/index.ts run -p <provider> -b <benchmark> [-r <runId>] [-j <judge>] [-m <model>] [-s <n>] [-l <limit>] [--force]"
    )
    console.log("  Continue run:   bun run src/index.ts run -r <runId> [-j <judge>] [-m <model>]")
    console.log("  From phase:     bun run src/index.ts run -r <runId> -f <phase>")
    console.log(
      `  Published run:  bun run src/index.ts run -p supermemory -b <${Object.keys(PUBLISHED_PRESETS).join("|")}> --preset published [-r <runId>]`
    )
    console.log(
      "  Settings file:  bun run src/index.ts run -c <settings.toml> -r <runId> [-p <provider>]"
    )
    console.log("")
    console.log("Options:")
    console.log(`  -p, --provider         Memory provider: ${getAvailableProviders().join(", ")}`)
    console.log(`  -b, --benchmark        Benchmark: ${getAvailableBenchmarks().join(", ")}`)
    console.log(`  -j, --judge            Judge model (default: ${DEFAULT_JUDGE_MODEL})`)
    console.log(
      "  -r, --run-id           Run identifier (required for continuation, auto-generated for new runs)"
    )
    console.log(`  -m, --answering-model  Answering model (default: ${DEFAULT_ANSWERING_MODEL})`)
    console.log("  -s, --sample           Sample N questions per category")
    console.log("  --sample-type          Sample type: consecutive (default), random")
    console.log("  -l, --limit            Limit total number of questions to process")
    console.log(`  -f, --from-phase       Start from phase: ${PHASE_ORDER.join(", ")}`)
    console.log("  --concurrency N        Default concurrency for all phases")
    console.log("  --concurrency-ingest N    Concurrency for ingest phase")
    console.log("  --concurrency-indexing N  Concurrency for indexing phase")
    console.log("  --concurrency-search N    Concurrency for search phase")
    console.log("  --concurrency-answer N    Concurrency for answer phase")
    console.log("  --concurrency-evaluate N  Concurrency for evaluate phase")
    console.log("  --force                Clear existing checkpoint and start fresh")
    console.log(
      "  --provider-config X    Provider settings as JSON or a JSON file path (stored with the run)"
    )
    console.log(
      "  --preset NAME          Run the benchmark under its authors' protocol with a named settings file:\n" +
        "                         'published' (the settings behind the published number) or a file of\n" +
        "                         src/benchmarks/<benchmark>/configs/ without .toml. Never chosen for you."
    )
    console.log("  -c, --config FILE      Like --preset, for a settings file of your own")
    console.log(
      '  --benchmark-config X   beam, atmbench: the benchmark\'s own settings as JSON, e.g. \'{"tier":"500K"}\''
    )
    console.log("  --runs-dir DIR         Where run directories go (default: data/runs)")
    console.log("")
    console.log(`Available models: ${listAvailableModels().join(", ")}`)
    return
  }

  const checkpointManager = new CheckpointManager(parsed.runsDir)
  const runner = parsed.runsDir ? new Orchestrator(parsed.runsDir) : orchestrator
  const phases = parsed.fromPhase ? getPhasesFromPhase(parsed.fromPhase) : undefined

  if (parsed.preset || parsed.config) {
    // Named settings: the benchmark's protocol, with the models and provider settings the file fixes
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
    const ignoredFlags = [
      parsed.judgeModel ? "-j/--judge" : "",
      parsed.answeringModel ? "-m/--answering-model" : "",
      parsed.limit ? "-l/--limit" : "",
      parsed.sample ? "-s/--sample" : "",
      parsed.providerConfig ? "--provider-config" : "",
      parsed.benchmarkConfig ? "--benchmark-config" : "",
    ].filter(Boolean)
    if (ignoredFlags.length) {
      logger.warn(
        `Ignoring ${ignoredFlags.join(", ")}: --preset/--config uses the settings fixed in the TOML file`
      )
    }
    for (const run of runs) {
      logger.info(`Settings: ${run.file}, run id ${run.runId}`)
      await runStopping(() =>
        runner.run({
          provider: provider as ProviderName,
          benchmark: run.benchmark,
          judgeModel: DEFAULT_JUDGE_MODEL,
          runId: run.runId,
          settings: run.settings,
          concurrency: parsed.concurrency,
          force: parsed.force,
          phases,
        })
      )
      if (process.exitCode) return
    }
    return
  }

  // Check if run exists
  if (checkpointManager.exists(parsed.runId)) {
    const checkpoint = checkpointManager.load(parsed.runId)!

    // If provider/benchmark provided, validate they match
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

    // Use stored values
    parsed.provider = checkpoint.provider
    parsed.benchmark = checkpoint.benchmark
    parsed.judgeModel = parsed.judgeModel || checkpoint.judge
    parsed.answeringModel = parsed.answeringModel || checkpoint.answeringModel
    if (parsed.providerConfig) {
      logger.warn("Ignoring --provider-config: a continued run keeps the settings it started with")
    }

    logger.info(`Continuing run ${parsed.runId} (${checkpoint.provider}/${checkpoint.benchmark})`)
  } else {
    // New run - provider and benchmark required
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

    // Apply defaults for new run
    parsed.judgeModel = parsed.judgeModel || DEFAULT_JUDGE_MODEL
  }

  let sampling: SamplingConfig | undefined
  if (parsed.sample) {
    sampling = {
      mode: "sample",
      sampleType: parsed.sampleType || "consecutive",
      perCategory: parsed.sample,
    }
  } else if (parsed.limit) {
    sampling = {
      mode: "limit",
      limit: parsed.limit,
    }
  }

  await runStopping(() =>
    runner.run({
      provider: parsed.provider as ProviderName,
      benchmark: parsed.benchmark as BenchmarkName,
      judgeModel: parsed.judgeModel!,
      runId: parsed.runId,
      answeringModel: parsed.answeringModel,
      sampling,
      concurrency: parsed.concurrency,
      force: parsed.force,
      phases,
      providerConfig: parsed.providerConfig,
      benchmarkSettings: parsed.benchmarkConfig,
    })
  )
}
