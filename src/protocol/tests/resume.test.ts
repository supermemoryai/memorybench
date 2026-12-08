/**
 * A run under a protocol is continued from the orchestrator's checkpoint, and the protocol's rules hold across
 * the interruption: nothing is ingested twice or after the freeze, a completed search is never repeated, a
 * question that was started again says so, and settings that differ from the recorded ones are refused.
 * Offline, against the in-process fakes.
 */

import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { Orchestrator } from "../../orchestrator"
import { logger } from "../../utils/logger"
import { auditRun } from "../audit"
import { compareRuns } from "../compare"
import { openRun, readJson, StageError } from "../files"
import { readLedger } from "../ledger"
import { protocolFactory } from "../registry"
import { verifyRun } from "../verify"
import { FAKE_ENV, FakeLLM, FakeSupermemory, fakeConfig, fakeFetch, json } from "./fakes"
import { VirtualTime } from "./parity"

logger.setLevel("silent")

const UNITS = ["e47becba", "0a995998", "8a2466db"]

/** A reader that is down for one question until `recover` is called; every other call is answered */
class FlakyLLM extends FakeLLM {
  down = true
  constructor(private readonly marker: string) {
    super((body) => (body.model === "fake-reader" ? "The answer is 42." : "yes"))
  }
  override handle(request: Parameters<FakeLLM["handle"]>[0]): Response {
    const text = JSON.stringify(request.body)
    if (this.down && request.body.model === "fake-reader" && text.includes(this.marker))
      return json(503, { error: "reader unavailable" })
    return super.handle(request)
  }
}

function rootCause(exc: unknown): Error {
  let cause = exc as Error
  while (cause.cause instanceof Error) cause = cause.cause
  return cause
}

describe("continuing a run under a protocol", () => {
  test("a reader outage stops the run; continuing it answers what is left, once", async () => {
    const root = mkdtempSync(join(tmpdir(), "resume-"))
    const vt = new VirtualTime(1_800_000_000)
    const refused: [string, number][] = [0, 1, 2].map(() => [`${UNITS[1]}/document$`, 500])
    const sm = new FakeSupermemory({ failPlan: refused })
    const bench = protocolFactory("longmemeval_s")({})
    const questions = bench.load().questions.filter((q) => UNITS.includes(q.unit))
    const llm = new FlakyLLM(questions[1].text)
    const settings = () => {
      const cfg = fakeConfig("longmemeval_s", "resumed", { subset: { unit_keys: UNITS } })
      for (const part of ["ingest", "answer", "judge"])
        cfg[part] = { ...(cfg[part] ?? {}), concurrency: 1 }
      return cfg
    }
    const run = (cfg = settings(), phases?: ("ingest" | "indexing")[]) =>
      new Orchestrator(root).run({
        provider: "supermemory",
        benchmark: "longmemeval",
        judgeModel: "official",
        runId: "resumed",
        settings: cfg,
        phases,
        runtime: {
          env: FAKE_ENV,
          sleep: vt.sleep,
          clock: vt.time,
          log: () => {},
          fetch: fakeFetch(sm, llm),
        },
      })
    const dir = join(root, "resumed")
    const ledger = () => [...readLedger(join(dir, "ledger.jsonl"))] as any[]
    const posts = () => ledger().filter((r) => r.purpose === "ingest.add").length
    const posted = () =>
      ledger().filter((r) => r.purpose === "ingest.add" && r.response.status === 200).length
    try {
      // The store alone. Supermemory refuses the second container's first document until the transport gives
      // up, so the run stops with one container ingested and the third not started
      const outage = await run(settings(), ["ingest", "indexing"]).then(
        () => null,
        (exc) => rootCause(exc)
      )
      expect(outage?.message).toContain("supermemory/ingest.add failed after 3 attempt(s)")
      const planned = openRun(dir).plan()
      const documents = planned.units.reduce((n: number, u: any) => n + u.docs.length, 0)
      expect(posted()).toBe(planned.units[0].docs.length)
      expect(openRun(dir).freeze()).toBeNull()

      // Continued: every planned container is ingested, each document once, then processed and frozen
      await run(settings(), ["ingest", "indexing"])
      expect(posted()).toBe(documents)
      expect(posts()).toBe(documents + 3)
      expect(openRun(dir).freeze()).not.toBeNull()
      expect(ledger().some((r) => r.purpose === "search")).toBe(false)

      // The questions: the reader is down for the second one, and the run stops there
      const stopped = await run().then(
        () => null,
        (exc) => rootCause(exc)
      )
      expect(stopped?.message).toContain("llm/answer failed after 3 attempt(s)")
      expect(posted()).toBe(documents)
      const checkpoint = JSON.parse(await Bun.file(join(dir, "checkpoint.json")).text())
      expect(checkpoint.questions[questions[0].qid].phases.answer.status).toBe("completed")
      expect(checkpoint.questions[questions[1].qid].phases.answer.status).toBe("failed")
      expect(checkpoint.questions[questions[2].qid].phases.answer.status).toBe("pending")
      expect(openRun(dir).trace(questions[1].qid)!.answer_error).toBeDefined()
      expect(existsSync(join(dir, "report.json"))).toBe(false)

      // Other settings are refused; the recorded ones continue the run
      const changed = settings()
      changed.search.limit = 9
      const refused = await run(changed).then(
        () => null,
        (exc) => rootCause(exc)
      )
      expect(refused).toBeInstanceOf(StageError)
      expect(refused?.message).toContain("configuration differs")

      llm.down = false
      await run()
      expect(posted()).toBe(documents)
      const searches = ledger().filter((r) => r.purpose === "search" && r.response.status === 200)
      expect(searches.map((r) => r.tags.qid).sort()).toEqual(questions.map((q) => q.qid).sort())
      const traces = questions.map((q) => openRun(dir).trace(q.qid)!)
      expect(traces.map((t) => t.status)).toEqual(["judged", "judged", "judged"])
      expect(traces.map((t) => t.restarts)).toEqual([0, 1, 0])
      expect("answer_error" in traces[1]).toBe(false)
      const official = readJson(join(dir, "report.json")).official
      expect(official.n_questions).toBe(3)
      expect(official.n_questions_restarted).toBe(1)
      const verification = verifyRun(dir, bench.aggregate.bind(bench))
      expect(verification.checks.filter((c) => !c.ok)).toEqual([])
      // The other checks on a finished run read the orchestrator's run directory as well
      expect(auditRun(dir).filter((c) => !c.ok)).toEqual([])
      expect(compareRuns(dir, dir)?.length).toBeGreaterThan(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 120_000)
})
