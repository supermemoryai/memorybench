/**
 * Run settings: the TOML file a run under a benchmark's protocol is started from (`--preset`, `--config`), and the
 * settings such a run gets when it is started from the command line alone.
 *
 * The tables: [run] (id, benchmark, namespace_prefix, ingest_from, answers_from, subset), [benchmark] (the
 * protocol's own options), [reader] and [judge] with [providers.<name>] for the model endpoints, [search],
 * [ingest], [context], [answer], [transport], and one table named after the memory provider when its document
 * API is to be used with exactly these settings.
 */

import { existsSync, readFileSync, readdirSync } from "fs"
import { basename, join } from "path"
import type { BenchmarkName } from "../types/benchmark"
import type { ProtocolSelection } from "../types/protocol"
import type { Config } from "../protocol/files"
import { SRC } from "../protocol/official"
import { DEFAULT_ANSWERING_MODEL, getModelConfig } from "../utils/models"

/** The name a settings file gives each benchmark in [run].benchmark */
export const PROTOCOL_BENCHMARKS: Record<string, BenchmarkName> = {
  longmemeval_s: "longmemeval",
  locomo: "locomo",
  beam: "beam",
  atm_bench: "atmbench",
}

/**
 * The settings behind each headline published number, relative to src/benchmarks: one self-contained run (ingest,
 * the primary reader, the official judge). `--preset published` runs these; BEAM has one per tier.
 */
export const PUBLISHED_PRESETS: Partial<Record<BenchmarkName, string[]>> = {
  longmemeval: ["longmemeval/configs/lme.toml"],
  locomo: ["locomo/configs/locomo.toml"],
  beam: ["beam/configs/beam100k.toml", "beam/configs/beam500k.toml", "beam/configs/beam1m.toml"],
  atmbench: ["atmbench/configs/atm.toml"],
}

/** The benchmark's settings files by name (the file name without .toml) */
export function presetNames(benchmark: BenchmarkName): string[] {
  const dir = join(SRC, "benchmarks", benchmark, "configs")
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith(".toml"))
    .map((f) => basename(f, ".toml"))
    .sort()
}

/** The settings files a preset names: "published", or one file of the benchmark's configs folder */
export function presetFiles(benchmark: BenchmarkName, preset: string): string[] {
  if (preset === "published") {
    const files = PUBLISHED_PRESETS[benchmark]
    if (!files) throw new Error(`${benchmark} has no published settings`)
    return files.map((f) => join(SRC, "benchmarks", f))
  }
  if (!presetNames(benchmark).includes(preset)) {
    throw new Error(
      `${benchmark} has no preset '${preset}'; presets: published, ${presetNames(benchmark).join(", ")}`
    )
  }
  return [join(SRC, "benchmarks", benchmark, "configs", `${preset}.toml`)]
}

export function loadSettings(path: string, runId?: string): Config {
  if (!existsSync(path)) throw new Error(`settings file not found: ${path}`)
  const cfg = Bun.TOML.parse(readFileSync(path, "utf8")) as Config
  cfg.run ??= {}
  if (runId) cfg.run.id = runId
  if (!cfg.run.id) throw new Error("a run id is required: set [run].id or pass -r/--run-id")
  if (!(cfg.run.benchmark in PROTOCOL_BENCHMARKS)) {
    const known = Object.keys(PROTOCOL_BENCHMARKS).sort()
    throw new Error(
      `unknown benchmark '${cfg.run.benchmark}'; known: [${known.map((k) => `'${k}'`).join(", ")}]`
    )
  }
  return cfg
}

/** What `Benchmark.load` needs of a run's settings */
export function selectionOf(cfg: Config): ProtocolSelection {
  return {
    settings: cfg.benchmark ?? {},
    subset: cfg.run?.subset,
    omitSupportingContext: Boolean(cfg.ingest?.omit_supporting_context),
  }
}

const MODEL_ENDPOINTS: Config = {
  openai: {
    type: "openai_compatible",
    base_url: "https://api.openai.com/v1",
    api_key_env: "OPENAI_API_KEY",
  },
  anthropic: { type: "anthropic", api_key_env: "ANTHROPIC_API_KEY" },
  google: {
    type: "openai_compatible",
    base_url: "https://generativelanguage.googleapis.com/v1beta/openai",
    api_key_env: "GOOGLE_API_KEY",
  },
}

/**
 * Settings for a benchmark that exists only under its protocol, run from the command line: the provider's own
 * ingest and search, the answering model of `-m`, and the benchmark's official judge at OpenAI.
 */
export function commandLineSettings(
  runId: string,
  protocolName: string,
  answeringModel = DEFAULT_ANSWERING_MODEL,
  benchmarkSettings: Record<string, unknown> = {}
): Config {
  const model = getModelConfig(answeringModel)
  // The request parameters a benchmark's reader prompt comes with, where this model takes them under another name
  const reader: Config = {
    provider: model.provider,
    model: model.id,
    rationale: "Answering model chosen on the command line.",
  }
  const drop: string[] = []
  if (!model.supportsTemperature || model.provider === "anthropic") drop.push("temperature")
  if (model.maxTokensParam === "max_completion_tokens") {
    drop.push("max_tokens")
    reader.params = { max_completion_tokens: model.defaultMaxTokens }
  }
  if (drop.length) reader.drop_params = drop
  return {
    run: { id: runId, benchmark: protocolName },
    benchmark: { ...benchmarkSettings },
    providers: MODEL_ENDPOINTS,
    reader,
    judge: { provider: "openai" },
  }
}
