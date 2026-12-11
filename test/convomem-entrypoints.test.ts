import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { handleRunsRoutes } from "../src/server/routes/runs"
import { handleCompareRoutes } from "../src/server/routes/compare"
import { wsManager } from "../src/server"

const preload = join(import.meta.dir, "fixtures", "convomem-fetch.ts")
const cli = join(import.meta.dir, "..", "src", "index.ts")
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "convomem-cli-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})
function run(snapshot: string, ...args: string[]) {
  const result = spawnSync(process.execPath, ["--preload", preload, cli, ...args], {
    cwd: dir,
    env: { ...process.env, OPENAI_API_KEY: "offline", CONVOMEM_FIXTURE: snapshot },
    timeout: 60000,
    encoding: "utf8",
  })
  if (result.error) throw result.error
  return result
}
const dataset = "data/benchmarks/convomem/convomem_data.json"

test("protocol setup failures discard a new run and preserve a forced restart", () => {
  const files = join(dir, "data/runs/protocol")
  const args = ["run", "-r", "protocol", "-p", "rag", "-b", "beam"]
  const invalidTier = ["--benchmark-config", JSON.stringify({ tier: "invalid" })]
  const first = run("healthy", ...args, ...invalidTier)
  expect(first.status).toBe(1)
  expect(first.stderr).toContain("tier must be one of")
  expect(existsSync(files)).toBe(false)

  mkdirSync(files, { recursive: true })
  const checkpoint = JSON.stringify({ provider: "rag", benchmark: "beam", status: "completed" })
  const manifest = JSON.stringify({ config: { benchmark: { tier: "100K" } } })
  writeFileSync(join(files, "checkpoint.json"), checkpoint)
  writeFileSync(join(files, "manifest.json"), manifest)
  const restart = run("healthy", ...args, "--force", ...invalidTier)
  expect(restart.status).toBe(1)
  expect(restart.stderr).toContain("tier must be one of")
  expect(readFileSync(join(files, "checkpoint.json"), "utf8")).toBe(checkpoint)
  expect(readFileSync(join(files, "manifest.json"), "utf8")).toBe(manifest)
}, 125000)

test("a successful forced restart applies the new selection after validating the dataset", () => {
  const { args } = savedRunWithBrokenCache()
  rmSync(join(dir, dataset))
  const files = join(dir, "data/runs", args.runId)
  writeFileSync(join(files, "old-result"), "superseded by force")
  const result = run("healthy", "run", "-r", args.runId, "--force", "-f", "report", "--limit", "1")
  expect(result.status).toBe(0)
  expect(existsSync(join(files, "old-result"))).toBe(false)
  expect(
    Object.keys(JSON.parse(readFileSync(join(files, "checkpoint.json"), "utf8")).questions)
  ).toEqual(["convomem-user_evidence-0"])
  expect(readFileSync(join(dir, "requests.log"), "utf8").trim().split("\n")).toHaveLength(6)
}, 65000)

function savedRunWithBrokenCache() {
  const runId = "saved"
  const files = join(dir, "data/runs", runId)
  const args = {
    runId,
    provider: "rag",
    benchmark: "convomem",
    judgeModel: "gpt-4o",
    fromPhase: "report",
  }
  const checkpoint = JSON.stringify({
    ...args,
    judge: args.judgeModel,
    dataSourceRunId: runId,
    status: "completed",
    questions: {},
  })
  const report = JSON.stringify({ runId, evaluations: [] })
  mkdirSync(files, { recursive: true })
  writeFileSync(join(files, "checkpoint.json"), checkpoint)
  writeFileSync(join(files, "report.json"), report)
  const comparison = join(dir, "data/compare/pair")
  mkdirSync(comparison, { recursive: true })
  writeFileSync(
    join(comparison, "manifest.json"),
    JSON.stringify({
      compareId: "pair",
      benchmark: args.benchmark,
      judge: args.judgeModel,
      targetQuestionIds: [],
      runs: [{ runId, provider: args.provider }],
    })
  )
  mkdirSync(join(dir, "data/benchmarks/convomem"), { recursive: true })
  writeFileSync(join(dir, dataset), "[]")
  function expectSavedRun() {
    expect(readFileSync(join(files, "checkpoint.json"), "utf8")).toBe(checkpoint)
    expect(readFileSync(join(files, "report.json"), "utf8")).toBe(report)
  }
  return { args, expectSavedRun }
}

for (const [name, args] of [
  ["forced restart", ["run", "-r", "saved", "--force"]],
  ["comparison resume", ["compare", "--compare-id", "pair"]],
] as const) {
  test(`${name} reports an invalid cache and preserves the previous run`, () => {
    const { expectSavedRun } = savedRunWithBrokenCache()
    const result = run("outage", ...args)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("Cannot load ConvoMem cache")
    expectSavedRun()
  }, 65000)
}

for (const [path, handler] of [
  ["/api/runs/start", handleRunsRoutes],
  ["/api/compare/pair/resume", handleCompareRoutes],
] as const) {
  test(`${path} sends an error event and preserves the previous run`, async () => {
    const { args, expectSavedRun } = savedRunWithBrokenCache()
    const originalDir = process.cwd()
    const event = Promise.withResolvers<string>()
    const broadcast = spyOn(wsManager, "broadcast").mockImplementation((message) => {
      if (
        "type" in message &&
        typeof message.type === "string" &&
        ["error", "compare_complete", "run_complete"].includes(message.type)
      ) {
        event.resolve(message.type)
      }
    })
    try {
      process.chdir(dir)
      const url = new URL(path, "http://localhost")
      const accepted = await handler(
        new Request(url, { method: "POST", body: JSON.stringify(args) }),
        url
      )
      expect(accepted?.status).toBe(200)
      expect(await event.promise).toBe("error")
      expectSavedRun()
    } finally {
      process.chdir(originalDir)
      broadcast.mockRestore()
    }
  })
}

for (const [name, args] of [
  ["preview", ["list-questions", "-b", "convomem"]],
  ["comparison", ["compare", "-b", "convomem", "-p", "rag,filesystem"]],
] as const) {
  test(`${name} exits with an error on dataset failure`, () => {
    const result = run("outage", ...args)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("HTTP 503")
    expect(existsSync(join(dir, dataset))).toBe(false)
  }, 65000)
}

test("run fails before scoring, then reuses the original selection on a healthy retry", () => {
  const id = "example"
  const files = join(dir, "data/runs", id)
  const checkpoint = () => JSON.parse(readFileSync(join(files, "checkpoint.json"), "utf8"))
  const first = run("outage", "run", "-r", id, "-b", "convomem", "-p", "rag", "--limit", "2")
  expect(first.status).toBe(1)
  expect(first.stderr).toContain("HTTP 503")
  expect(checkpoint().status).toBe("failed")
  expect(checkpoint().questions).toEqual({})
  expect(existsSync(join(files, "report.json"))).toBe(false)
  expect(existsSync(join(dir, dataset))).toBe(false)
  expect(readFileSync(join(dir, "requests.log"), "utf8")).toBe("huggingface.co\n")

  // Report-only continuation initializes the selected questions without requiring a model call.
  const next = run("healthy", "run", "-r", id, "-f", "report")
  expect(next.status).toBe(0)
  const ids = ["convomem-user_evidence-0", "convomem-user_evidence-1"]
  expect(checkpoint().targetQuestionIds).toEqual(ids)
  expect(Object.keys(checkpoint().questions)).toEqual(ids)
  expect(checkpoint().status).toBe("completed")
  expect(readFileSync(join(dir, "requests.log"), "utf8").split("\n").filter(Boolean)).toEqual(
    Array(7).fill("huggingface.co")
  )
}, 125000)

test("an interrupted initialization retains explicitly selected question IDs", () => {
  const files = join(dir, "data/runs/interrupted")
  mkdirSync(files, { recursive: true })
  const selected = ["convomem-preference_evidence-2255"]
  const file = join(files, "checkpoint.json")
  writeFileSync(
    file,
    JSON.stringify({
      runId: "interrupted",
      dataSourceRunId: "interrupted",
      status: "initializing",
      provider: "rag",
      benchmark: "convomem",
      judge: "gpt-4o",
      answeringModel: "gpt-4o-mini",
      questions: {},
      targetQuestionIds: selected,
    })
  )
  expect(run("healthy", "run", "-r", "interrupted", "-f", "report").status).toBe(0)
  const saved = JSON.parse(readFileSync(file, "utf8"))
  expect(Object.keys(saved.questions)).toEqual(selected)
  expect(saved.status).toBe("completed")

  // A cache error during a later CLI resume must preserve the saved run and report.
  const reportFile = join(files, "report.json")
  const report = readFileSync(reportFile, "utf8")
  writeFileSync(join(dir, dataset), "[]")
  expect(run("outage", "run", "-r", "interrupted", "-f", "report").status).toBe(1)
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(saved)
  expect(readFileSync(reportFile, "utf8")).toBe(report)
}, 125000)
