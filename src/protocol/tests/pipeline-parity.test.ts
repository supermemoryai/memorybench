/**
 * The orchestrator against the Python runner it replaces, on every published settings chain.
 *
 * Each fixture in fixtures/pipeline/ was recorded by running the Python runner offline: the published settings,
 * pointed at in-process fakes, on a subset of units, with injected HTTP errors, a document that fails once and one
 * that sticks, and a virtual clock. The same chain runs here against the same fakes, and every ledger record (the
 * documents posted, every search, reader and judge request and response), every record the runs keep (manifest,
 * plan, ingest records, freeze, traces, scores, official exports, the HTML report) and the verification must match
 * it after normalization (see parity.ts). PARITY_DUMP=<dir> writes the normalized records of this side for a diff
 * against the generator's --dump output.
 */

import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join, resolve } from "path"
import { Orchestrator } from "../../orchestrator"
import { PROTOCOL_BENCHMARKS } from "../../orchestrator/settings"
import { logger } from "../../utils/logger"
import { runScore } from "../../orchestrator/score"
import { readJson } from "../files"
import { pyEqual, pyRepr } from "../pycompat"
import { protocolFactory } from "../registry"
import { buildReport } from "../report"
import { verifyRun } from "../verify"
import { fakeFetch } from "./fakes"
import { FIXTURES, normalize, ParitySupermemory, parityLLM, recordRun, VirtualTime } from "./parity"

logger.setLevel("silent")

const REPO = resolve(import.meta.dir, "../../..")

/** The error a run stops on: `Name('message')` of the first cause, as Python prints an exception */
function rootCause(exc: unknown): string {
  let cause = exc as Error
  while (cause.cause instanceof Error) cause = cause.cause
  return `${cause.name.replace(/^Py/, "")}(${pyRepr(cause.message)})`
}
const families = readdirSync(join(FIXTURES, "pipeline"))
  .filter((f) => f.endsWith(".json"))
  .map((f) => f.slice(0, -5))

for (const family of families) {
  const fixture = JSON.parse(readFileSync(join(FIXTURES, "pipeline", `${family}.json`), "utf8"))

  describe(`pipeline parity: ${family}`, () => {
    test("Bun.TOML reads every config as tomllib did", () => {
      for (const run of fixture.runs) {
        const parsed = Bun.TOML.parse(
          readFileSync(join(REPO, "src/benchmarks", run.config_file), "utf8")
        )
        expect(pyEqual(parsed, run.toml)).toBe(true)
      }
    })

    test(`${fixture.runs.length} chained runs match the Python runner`, async () => {
      const root = mkdtempSync(join(tmpdir(), `parity-${family}-`))
      const roots: [string, string][] = [
        [root, "<RUNS>"],
        [REPO, "<REPO>"],
      ]
      const vt = new VirtualTime(fixture.start)
      let sm: ParitySupermemory | null = null
      try {
        for (const expected of fixture.runs) {
          const cfg = structuredClone(expected.config)
          if (fixture.faults[expected.id]) {
            const f = fixture.faults[expected.id]
            sm = new ParitySupermemory({
              pollsUntilDone: f.polls_until_done,
              failPlan: f.fail_plan,
              failingDocs: f.failing_docs,
              stuckDocs: f.stuck_docs,
            })
          }
          const llm = parityLLM(family, expected.reader)
          const factory = protocolFactory(cfg.run.benchmark)
          let error: string | null = null
          try {
            await new Orchestrator(root).run({
              provider: "supermemory",
              benchmark: PROTOCOL_BENCHMARKS[cfg.run.benchmark],
              judgeModel: "official",
              runId: expected.id,
              settings: cfg,
              runtime: {
                env: expected.env,
                sleep: vt.sleep,
                clock: vt.time,
                log: () => {},
                fetch: fakeFetch(sm!, llm),
              },
            })
          } catch (exc) {
            error = rootCause(exc)
          }
          // The Python runner tried every question and reported how many failed; the orchestrator stops at the
          // first. The cause must be the same one.
          expect({ run: expected.id, failed: error !== null }).toEqual({
            run: expected.id,
            failed: expected.error !== null,
          })
          if (error !== null) expect(expected.error).toContain(error)
          let verification: unknown
          if (error === null) {
            const bench = factory(cfg.benchmark ?? {})
            const aggregate = bench.aggregate.bind(bench)
            const extras = bench.rowExtras?.bind(bench)
            verification = normalize(verifyRun(join(root, expected.id), aggregate, extras), roots)
            buildReport(join(root, expected.id), aggregate, extras)
          }
          const got = recordRun(join(root, expected.id), roots)
          if (process.env.PARITY_DUMP) {
            const dir = join(process.env.PARITY_DUMP, family)
            mkdirSync(dir, { recursive: true })
            writeFileSync(join(dir, `${expected.id}.json`), JSON.stringify(got.full, null, 1))
          }
          const id = expected.id
          expect({ id, clock: vt.t }).toEqual({ id, clock: expected.clock_after })
          expect({ id, files: Object.keys(got.files).sort() }).toEqual({
            id,
            files: Object.keys(expected.files).sort(),
          })
          expect({ id, ledger: got.ledger }).toEqual({ id, ledger: expected.ledger })
          expect({ id, files: got.files }).toEqual({ id, files: expected.files })
          expect({ id, scores: got.scores }).toEqual({ id, scores: expected.scores })
          expect({ id, ledgerOrder: got.ledger_order }).toEqual({
            id,
            ledgerOrder: expected.ledger_order,
          })
          expect({ id, filesOrder: got.files_order }).toEqual({
            id,
            filesOrder: expected.files_order,
          })
          if (error === null)
            expect({ id, verification }).toEqual({ id, verification: expected.verification })
          // The one number a run is shown by (report, run list, leaderboard) is the official headline
          if (expected.scores) {
            const headline = expected.scores.results[expected.scores.results.headline]
            const report = readJson(join(root, id, "report.json"))
            const checkpoint = JSON.parse(readFileSync(join(root, id, "checkpoint.json"), "utf8"))
            expect({ id, shown: report.summary.accuracy }).toEqual({ id, shown: headline })
            expect({ id, shown: runScore(checkpoint) }).toEqual({ id, shown: headline })
          }
        }
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }, 600_000)
  })
}
