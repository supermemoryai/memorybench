import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { LongMemEvalItem } from "../benchmarks/longmemeval/types"
import { CheckpointManager } from "./checkpoint"

test("restores missing LongMemEval dates when resuming an answer run", async () => {
  const cwd = mkdtempSync(join(process.cwd(), ".memorybench-test-"))
  try {
    const datasetDir = join(cwd, "data/benchmarks/longmemeval/datasets")
    mkdirSync(datasetDir, { recursive: true })
    const date = "2024/01/10 (Wed) 12:00"
    const storedDate = "2024/01/11 (Thu) 12:00"
    const question: LongMemEvalItem = {
      question_id: "missing",
      question: "What happened five days ago?",
      question_type: "temporal-reasoning",
      answer: "It snowed.",
      question_date: date,
      haystack_dates: [],
      haystack_sessions: [],
    }
    const dataset = [question, { ...question, question_id: "stored" }]
    writeFileSync(join(datasetDir, "longmemeval_s_cleaned.json"), JSON.stringify(dataset))

    const manager = new CheckpointManager(join(cwd, "data/runs"))
    const run = (runId: string, phases: ("answer" | "report")[]) => {
      const result = Bun.spawnSync({
        cmd: [
          process.execPath,
          "--eval",
          `import { Orchestrator } from ${JSON.stringify(import.meta.resolve("./index.ts"))}
          await new Orchestrator().run(${JSON.stringify({
            runId,
            phases,
            provider: "filesystem",
            benchmark: "longmemeval",
            judgeModel: "gpt-4o",
          })})`,
        ],
        cwd,
        env: { OPENAI_API_KEY: "test-key" },
      })
      expect(result.exitCode, result.stderr.toString()).toBe(0)
    }

    run("source", [])
    const source = manager.load("source")!
    expect(source.questions.missing.questionDate).toBe(date)
    delete source.questions.missing.questionDate
    source.questions.stored.questionDate = storedDate
    manager.save(source)
    await manager.flush("source")

    manager.copyCheckpoint("source", "copy", "answer")
    await manager.flush("copy")
    expect(manager.load("copy")?.questions.stored.questionDate).toBe(storedDate)

    run("copy", ["report"])
    expect(manager.load("copy")?.questions.missing.questionDate).toBeUndefined()

    run("copy", ["answer"])
    const resumed = manager.load("copy")
    expect(resumed?.questions.missing.questionDate).toBe(date)
    expect(resumed?.questions.stored.questionDate).toBe(storedDate)
    expect(manager.load("source")?.questions.missing.questionDate).toBeUndefined()
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
