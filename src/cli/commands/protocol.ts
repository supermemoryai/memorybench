/**
 * Runs under a benchmark's published protocol (src/protocol/README.md). `run --config <toml>` starts or resumes
 * one; `protocol fetch | verify | report | audit | compare` download the pinned files, re-check a finished run
 * directory, write its HTML report, check it for answer leakage and compare two runs.
 */

import { existsSync, readFileSync } from "fs"
import { basename, join, resolve } from "path"
import { createProvider, getAvailableProviders } from "../../providers"
import { auditRun } from "../../protocol/audit"
import { compareRuns } from "../../protocol/compare"
import { fetchAll, RUNS, SRC } from "../../protocol/official"
import {
  type Config,
  ProtocolRun,
  readJson,
  STAGES,
  type Stage,
  StageError,
} from "../../protocol/pipeline"
import { PROTOCOL_BENCHMARKS, PUBLISHED_CONFIGS, protocolFactory } from "../../protocol/registry"
import { buildReport } from "../../protocol/report"
import { verifyRun } from "../../protocol/verify"
import type { BenchmarkName } from "../../types/benchmark"
import type { ProviderName } from "../../types/provider"

export interface ProtocolRunArgs {
  config: string
  runId?: string
  provider?: string
  benchmark?: string
  /** "all" or a comma list of stages */
  stage?: string
  runsDir?: string
}

function loadConfig(path: string, runId?: string): Config {
  if (!existsSync(path)) throw new Error(`config not found: ${path}`)
  const cfg = Bun.TOML.parse(readFileSync(path, "utf8")) as Config
  cfg.run ??= {}
  if (runId) cfg.run.id = runId
  if (!cfg.run.id) throw new Error("a run id is required: set [run].id or pass -r/--run-id")
  return cfg
}

function parseStages(value = "all"): Stage[] {
  if (value === "all") return [...STAGES]
  const stages = value.split(",")
  const unknown = stages.filter((s) => !(STAGES as readonly string[]).includes(s))
  if (unknown.length)
    throw new Error(`unknown stage(s) ${unknown.join(", ")}; stages: ${STAGES.join(", ")}`)
  return stages as Stage[]
}

/** Runs the config's stages; returns the exit code. */
export async function runProtocol(args: ProtocolRunArgs): Promise<number> {
  let cfg: Config
  let stages: Stage[]
  try {
    cfg = loadConfig(args.config, args.runId)
    stages = parseStages(args.stage)
  } catch (exc) {
    console.error((exc as Error).message)
    return 1
  }
  const benchmark = PROTOCOL_BENCHMARKS[cfg.run.benchmark]
  if (args.benchmark && args.benchmark !== benchmark) {
    console.error(
      `${args.config} runs benchmark '${cfg.run.benchmark}' (${benchmark}), not '${args.benchmark}'`
    )
    return 1
  }
  const providerName = args.provider ?? "supermemory"
  if (!getAvailableProviders().includes(providerName as ProviderName)) {
    console.error(`Invalid provider: ${providerName}`)
    return 1
  }
  const runDir = join(resolve(args.runsDir ?? RUNS), cfg.run.id)
  try {
    const run = new ProtocolRun(runDir, cfg, {
      benchmark: protocolFactory(cfg.run.benchmark),
      provider: createProvider(providerName as ProviderName),
    })
    await run.run(stages)
  } catch (exc) {
    if (!(exc instanceof StageError)) throw exc
    console.error(`STOPPED: ${exc.message}`)
    return 1
  }
  const scores = join(runDir, "scores.json")
  if (stages.includes("score") && existsSync(scores))
    console.log(JSON.stringify(readJson(scores).results, null, 1))
  return 0
}

/**
 * Runs a benchmark's published configs in order, stopping at the first that fails. A run id defaults to the
 * config's name, so repeating the command resumes the run; BEAM's tiers get `<run id>-<config name>`.
 */
export async function runPublished(
  benchmark: BenchmarkName,
  args: Omit<ProtocolRunArgs, "config" | "benchmark">
): Promise<number> {
  const configs = PUBLISHED_CONFIGS[benchmark] ?? []
  for (const file of configs) {
    const name = basename(file, ".toml")
    const runId = !args.runId ? name : configs.length > 1 ? `${args.runId}-${name}` : args.runId
    console.log(`Published protocol: src/benchmarks/${file}, run id ${runId}`)
    const code = await runProtocol({
      ...args,
      config: join(SRC, "benchmarks", file),
      benchmark,
      runId,
    })
    if (code !== 0) return code
  }
  return 0
}

/** The protocol hooks a finished run was made with, rebuilt from the run's own manifest */
function protocolOf(runDir: string) {
  const manifest = readJson(join(runDir, "manifest.json"))
  const bench = protocolFactory(manifest.benchmark)(manifest.config.benchmark ?? {})
  return { aggregate: bench.aggregate.bind(bench), rowExtras: bench.rowExtras?.bind(bench) }
}

const USAGE = `Usage:
  bun run src/index.ts run -p supermemory -b <benchmark>  the run behind the benchmark's published number
  bun run src/index.ts run -c <config.toml> -r <run id> [--stage <stages>] [--runs-dir <dir>]
  bun run src/index.ts protocol fetch [--source <name>]   download the pinned datasets and official files (sha256-checked)
  bun run src/index.ts protocol verify <run dir>          re-check a finished run from its recorded files
  bun run src/index.ts protocol report <run dir>          write an HTML report (an index and one page per question)
  bun run src/index.ts protocol audit <run dir> [...]     check finished runs for answer leakage and judge-prompt changes
  bun run src/index.ts protocol compare <run dir a> <run dir b> [--show <n>]   two finished runs, question by question

Stages: all, or a comma list of ${STAGES.join(", ")}. Runs go to data/protocol/runs/<run id> by default.`

export async function protocolCommand(args: string[]): Promise<void> {
  const [command, ...rest] = args
  if (command === "fetch") {
    const i = rest.indexOf("--source")
    for (const [source, path, local] of await fetchAll(i >= 0 ? rest[i + 1] : undefined)) {
      console.log(`ok  ${source}:${path}  ->  ${local}`)
    }
    return
  }
  if (command === "compare" && rest.length >= 2) {
    const i = rest.indexOf("--show")
    const lines = compareRuns(resolve(rest[0]), resolve(rest[1]), i >= 0 ? Number(rest[i + 1]) : 8)
    console.log(lines ? lines.join("\n") : "no questions in common")
    process.exit(lines ? 0 : 1)
  }
  if (command === "audit" && rest.length) {
    let failed = 0
    for (const runDir of rest.map((p) => resolve(p))) {
      const checks = auditRun(runDir)
      const bad = checks.filter((c) => !c.ok)
      failed += bad.length
      console.log(`\n${basename(runDir)}: ${bad.length ? "PROBLEMS" : "OK"}`)
      for (const c of checks) {
        console.log(
          `  ${c.ok ? "PASS" : "FAIL"}  ${c.check}` + (!c.ok && c.detail ? `  [${c.detail}]` : "")
        )
      }
    }
    console.log(
      `\n${failed ? `${failed} CHECK(S) FAILED` : "ALL CHECKS PASSED"} across ${rest.length} run(s)`
    )
    process.exit(failed ? 1 : 0)
  }
  if ((command === "verify" || command === "report") && rest.length === 1) {
    const runDir = resolve(rest[0])
    const { aggregate, rowExtras } = protocolOf(runDir)
    if (command === "report") {
      console.log(buildReport(runDir, aggregate, rowExtras))
      return
    }
    const report = verifyRun(runDir, aggregate, rowExtras)
    for (const c of report.checks) {
      console.log(
        (c.ok ? "PASS  " : "FAIL  ") + c.check + (c.detail && !c.ok ? `  [${c.detail}]` : "")
      )
    }
    console.log(
      `\n${report.ok ? "VERIFIED" : "NOT VERIFIED"}: ${report.n_questions} questions, ${report.ledger_records} ledger records`
    )
    process.exit(report.ok ? 0 : 1)
  }
  console.log(USAGE)
  process.exit(command === "help" || command === undefined ? 0 : 1)
}
