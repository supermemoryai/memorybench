import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { ConvoMemBenchmark } from "../src/benchmarks/convomem"
import { handleBenchmarksRoutes } from "../src/server/routes/benchmarks"

import { categories, item, rows, validShard } from "./fixtures/convomem"

let dir: string
let file: string
let request: (url: string) => Response | Promise<Response>
let urls: string[]
const originalFetch = globalThis.fetch

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "convomem-"))
  file = join(dir, "convomem_data.json")
  urls = []
  request = validShard
  globalThis.fetch = Object.assign(
    async (url: RequestInfo | URL) => {
      urls.push(String(url))
      return request(String(url))
    },
    { preconnect: originalFetch.preconnect }
  )
})
afterEach(() => {
  globalThis.fetch = originalFetch
  rmSync(dir, { recursive: true, force: true })
})
function load(benchmark = new ConvoMemBenchmark()) {
  return benchmark.load({ dataPath: relative(process.cwd(), dir) })
}

describe("ConvoMem cache", () => {
  test("preview API distinguishes a missing benchmark from a failed dataset download", async () => {
    const previousDir = process.cwd()
    process.chdir(dir)
    try {
      const preview = (name: string) => {
        const url = new URL(`http://localhost/api/benchmarks/${name}/questions`)
        return handleBenchmarksRoutes(new Request(url), url)
      }
      expect((await preview("unknown"))?.status).toBe(404)
      expect(urls).toEqual([])
      request = () => new Response(null, { status: 503 })
      const failed = await preview("convomem")
      expect(failed?.status).toBe(500)
      expect((await failed!.json()).error).toContain("convomem")
      expect(existsSync(join(dir, "data/benchmarks/convomem/convomem_data.json"))).toBe(false)
      request = validShard
      const healthy = await preview("convomem")
      expect(healthy?.status).toBe(200)
      expect((await healthy!.json()).pagination.total).toBe(2843)
    } finally {
      process.chdir(previousDir)
    }
  })
  test("keeps all evidence items in order, preserves IDs and serves the next load offline", async () => {
    const b = new ConvoMemBenchmark()
    await load(b)
    expect(urls).toHaveLength(6)
    expect(urls[2]).toContain("/changing_evidence/2_evidence/batched_000.json")
    const saved = JSON.parse(readFileSync(file, "utf8"))
    expect(saved[1].item).toEqual(item("user_evidence 1"))
    const questions = b.getQuestions()
    expect(questions).toHaveLength(2843)
    expect(questions[413].questionId).toBe("convomem-assistant_facts_evidence-413")
    expect(b.getHaystackSessions(questions[1].questionId)[0]).toEqual({
      sessionId: "convomem-user_evidence-1-session-0",
      messages: [{ role: "user", content: "Blue" }],
    })
    await load(b)
    expect(b.getQuestions()).toEqual(questions)
    expect(urls).toHaveLength(6)
  })

  test("a late failed writer cannot replace the complete cache", async () => {
    let release!: () => void
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    let started!: () => void
    const paused = new Promise<void>((resolve) => {
      started = resolve
    })
    request = async () => {
      request = validShard
      started()
      await wait
      return new Response(null, { status: 503 })
    }
    const late = load()
    await paused
    try {
      await load()
    } finally {
      release()
    }
    await expect(late).rejects.toThrow(/user_evidence.*503/)
    const b = new ConvoMemBenchmark()
    await load(b)
    expect(b.getQuestions()).toHaveLength(2843)
    expect(readdirSync(dir)).toEqual(["convomem_data.json"])
  })

  test("a racing successful writer reads the winner instead of replacing its snapshot", async () => {
    request = (url) => {
      if (!existsSync(file)) writeFileSync(file, JSON.stringify(rows))
      return validShard(url)
    }
    const b = new ConvoMemBenchmark()
    await load(b)
    expect(b.getQuestions()[0].question).toBe("user_evidence")
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(rows)
    expect(readdirSync(dir)).toEqual(["convomem_data.json"])
  })

  for (const [name, fail] of Object.entries({
    "HTTP failure": () => new Response(null, { status: 503 }),
    "network failure": () => {
      throw new Error("offline")
    },
    "invalid JSON": () => new Response("["),
    "null body": () => Response.json(null),
    "zero cases": () => Response.json([]),
    "valid but short shard": () => Response.json([{ evidenceItems: [item()] }]),
    "missing evidence": () => Response.json([{}]),
    "empty evidence after a valid case": () =>
      Response.json([{ evidenceItems: [item()] }, { evidenceItems: [] }]),
    "blank question": () => Response.json([{ evidenceItems: [item(" ")] }]),
    "missing answer": () => Response.json([{ evidenceItems: [{ ...item(), answer: null }] }]),
    "invalid speaker": () =>
      Response.json([
        { evidenceItems: [{ ...item(), conversations: [{ messages: [{ text: "x" }] }] }] },
      ]),
  })) {
    test(`${name} rejects the download and a healthy retry loads every category`, async () => {
      request = (url) => (url.includes("/changing_evidence/") ? fail() : validShard(url))
      const b = new ConvoMemBenchmark()
      await expect(load(b)).rejects.toThrow(/changing_evidence/)
      expect(readdirSync(dir)).toEqual([])
      expect(b.getQuestions()).toEqual([])
      request = validShard
      await load(b)
      expect([...new Set(b.getQuestions().map((q) => q.questionType))]).toEqual(categories)
    })
  }

  for (const [name, data] of Object.entries({
    truncated: "[",
    empty: "[]",
    extra: JSON.stringify([...rows, rows[0]]),
    reordered: JSON.stringify([...rows].reverse()),
    missing: JSON.stringify(rows.slice(1)),
    malformed: JSON.stringify([...rows.slice(0, 2), { ...rows[2], item: null }, ...rows.slice(3)]),
  })) {
    test(`rejects a ${name} cache without changing disk or the previous in-memory snapshot`, async () => {
      writeFileSync(file, JSON.stringify(rows))
      const b = new ConvoMemBenchmark()
      await load(b)
      const previous = b.getQuestions()
      const sessions = b.getHaystackSessions(previous[0].questionId)
      writeFileSync(file, data)
      await expect(load(b)).rejects.toThrow(/convomem_data.json/)
      expect(b.getQuestions()).toEqual(previous)
      expect(b.getHaystackSessions(previous[0].questionId)).toEqual(sessions)
      expect(readFileSync(file, "utf8")).toBe(data)
      expect(urls).toEqual([])
    })
  }
})
