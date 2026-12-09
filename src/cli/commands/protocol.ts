/**
 * Checks on runs made under a benchmark's protocol (`run --preset` or `run --config`; see src/protocol/README.md):
 * `protocol fetch | verify | report | audit | compare` download the pinned files, re-check a finished run from
 * its recorded files, write its HTML report, check it for answer leakage and compare two runs. A run is named by
 * its id (under data/runs) or by its directory; runs recorded by the earlier Python runner are read as they are.
 */

import { existsSync } from "fs"
import { basename, join, resolve } from "path"
import { auditRun } from "../../protocol/audit"
import { compareRuns } from "../../protocol/compare"
import { openRun } from "../../protocol/files"
import { fetchAll } from "../../protocol/official"
import { protocolFactory } from "../../protocol/registry"
import { buildReport } from "../../protocol/report"
import { verifyRun } from "../../protocol/verify"

const RUNS_DIR = "./data/runs"

/** A run id under data/runs, or a run directory */
function runDirOf(run: string): string {
  return resolve(existsSync(run) ? run : join(RUNS_DIR, run))
}

/** The protocol hooks a finished run was made with, rebuilt from the run's own manifest */
function protocolOf(runDir: string) {
  const manifest = openRun(runDir).manifest()
  if (!manifest) throw new Error(`${runDir} is not a run under a benchmark's protocol`)
  const bench = protocolFactory(manifest.benchmark)(manifest.config.benchmark ?? {})
  return { aggregate: bench.aggregate.bind(bench), rowExtras: bench.rowExtras?.bind(bench) }
}

const USAGE = `Usage:
  bun run src/index.ts protocol fetch [--source <name>]   download the pinned datasets and official files (sha256-checked)
  bun run src/index.ts protocol verify <run>              re-check a finished run from its recorded files
  bun run src/index.ts protocol report <run>              write an HTML report (an index and one page per question)
  bun run src/index.ts protocol audit <run> [...]         check finished runs for answer leakage and judge-prompt changes
  bun run src/index.ts protocol compare <run a> <run b> [--show <n>]   two finished runs, question by question

<run> is a run id under data/runs or a run directory. Start such a run with
  bun run src/index.ts run -p supermemory -b <benchmark> --preset published
  bun run src/index.ts run -c <settings.toml> -r <run id>`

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
    const lines = compareRuns(
      runDirOf(rest[0]),
      runDirOf(rest[1]),
      i >= 0 ? Number(rest[i + 1]) : 8
    )
    console.log(lines ? lines.join("\n") : "no questions in common")
    process.exit(lines ? 0 : 1)
  }
  if (command === "audit" && rest.length) {
    let failed = 0
    for (const runDir of rest.map(runDirOf)) {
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
    const runDir = runDirOf(rest[0])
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
