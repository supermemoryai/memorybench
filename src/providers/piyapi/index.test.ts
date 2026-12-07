import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import { RateLimitError } from "@piyapi/sdk"
import type { CreateMemoryInput } from "@piyapi/sdk"
import {
  PiyAPIProvider,
  sessionToMemories,
  splitText,
  spreadSample,
  toNamespace,
  type PiyAPIClientLike,
} from "./index"
import { buildPiyAPIAnswerPrompt, formatPiyAPIContext } from "./prompts"
import type { UnifiedSession } from "../../types/unified"
import { logger } from "../../utils/logger"

beforeAll(() => logger.setLevel("error"))

const session: UnifiedSession = {
  sessionId: "conv-26-session_1",
  messages: [
    { role: "user", content: "I went to a support group yesterday.", speaker: "Caroline" },
    { role: "assistant", content: "That's cool! What happened?", speaker: "Melanie" },
    { role: "user", content: "   ", speaker: "Caroline" },
    { role: "user", content: "It was powerful.", speaker: "Caroline" },
    { role: "assistant", content: "Glad to hear it." },
  ],
  metadata: { date: "2023-05-08T13:56:00.000Z", formattedDate: "1:56 pm on 8 May, 2023" },
}

describe("toNamespace", () => {
  test("prefixes and passes through safe characters", () => {
    expect(toNamespace("conv-26-run_abc.1")).toBe("memorybench_conv-26-run_abc.1")
  })

  test("replaces characters a namespace cannot hold", () => {
    expect(toNamespace("q 1/run#2")).toBe("memorybench_q_1_run_2")
  })

  test("keeps a long tag within 100 characters, distinct per tag", () => {
    const a = toNamespace("x".repeat(150) + "a")
    const b = toNamespace("x".repeat(150) + "b")
    expect(a.length).toBe(100)
    expect(b.length).toBe(100)
    expect(a).not.toBe(b)
    expect(toNamespace("x".repeat(150) + "a")).toBe(a)
  })
})

describe("sessionToMemories", () => {
  test("two turns per memory plus the turn before, labelled and dated", () => {
    const memories = sessionToMemories(session, "ns")
    expect(memories.map((m) => m.content)).toEqual([
      "[Session from 2023-05-08]\nCaroline: I went to a support group yesterday.\nMelanie: That's cool! What happened?",
      "[Session from 2023-05-08]\nMelanie: That's cool! What happened?\nCaroline: It was powerful.\nAssistant: Glad to hear it.",
    ])
    for (const m of memories) {
      expect(m.namespace).toBe("ns")
      expect(m.memory_type).toBe("conversation")
      expect(m.session_id).toBe("conv-26-session_1")
      expect(m.event_time).toBe("2023-05-08T13:56:00.000Z")
      expect(m.metadata).toEqual({
        sessionId: "conv-26-session_1",
        sessionDate: "1:56 pm on 8 May, 2023",
      })
    }
  })

  test("a session without a date gets no label and no event time", () => {
    const [memory] = sessionToMemories({ ...session, metadata: {} }, "ns")
    expect(memory.content.startsWith("Caroline:")).toBe(true)
    expect(memory.event_time).toBeUndefined()
  })

  test("a window longer than the memory limit is split, every part labelled", () => {
    const long: UnifiedSession = {
      ...session,
      messages: [{ role: "user", content: "word ".repeat(40), speaker: "Caroline" }],
    }
    const memories = sessionToMemories(long, "ns", 80)
    expect(memories.length).toBeGreaterThan(1)
    for (const m of memories) {
      expect(m.content.length).toBeLessThanOrEqual(80)
      expect(m.content.startsWith("[Session from 2023-05-08]\n")).toBe(true)
    }
    const words = memories.map((m) => m.content.split("\n")[1]).join(" ")
    expect(words.match(/word/g)?.length).toBe(40)
  })
})

describe("splitText", () => {
  test("returns short text as it is", () => {
    expect(splitText("a\nb", 10)).toEqual(["a\nb"])
  })

  test("splits at line ends", () => {
    expect(splitText("aaaa\nbbbb\ncccc", 9)).toEqual(["aaaa\nbbbb", "cccc"])
  })

  test("cuts a line longer than the limit", () => {
    const parts = splitText("x".repeat(25), 10)
    expect(parts).toEqual(["x".repeat(10), "x".repeat(10), "x".repeat(5)])
  })
})

describe("spreadSample", () => {
  test("takes every index of a short list", () => {
    expect(spreadSample(3, 5)).toEqual([0, 1, 2])
  })

  test("spreads over a long list, first and last included", () => {
    const picks = spreadSample(101, 5)
    expect(picks).toEqual([0, 25, 50, 75, 100])
  })
})

describe("prompts", () => {
  const context = [
    {
      context:
        '<memory date="2023-05-08 (Mon), 4 years before the current date">\nCaroline: hi\n</memory>\n<memory date="2023-07-01 (Sat), 41 months before the current date">\nMelanie: hello\n</memory>',
    },
  ]

  test("formatContext keeps dates and removes ages counted from the server's clock", () => {
    expect(formatPiyAPIContext(context)).toBe(
      '<memory date="2023-05-08 (Mon)">\nCaroline: hi\n</memory>\n<memory date="2023-07-01 (Sat)">\nMelanie: hello\n</memory>'
    )
  })

  test("formatContext with nothing found", () => {
    expect(formatPiyAPIContext([])).toBe("No memories found.")
  })

  test("answer prompt carries the question, its date and the memories", () => {
    const prompt = buildPiyAPIAnswerPrompt(
      "Where did Caroline go?",
      context,
      "2023/05/20 (Sat) 10:00"
    )
    expect(prompt).toContain("Question: Where did Caroline go?")
    expect(prompt).toContain("Question Date: 2023/05/20 (Sat) 10:00")
    expect(prompt).toContain('<memory date="2023-05-08 (Mon)">')
    expect(prompt).not.toContain("before the current date")
  })
})

function fakeClient(
  options: {
    content?: string
    statuses?: Record<string, string[]>
    fail?: boolean
    searchError?: Error
    abstained?: boolean
  } = {}
) {
  const calls = {
    batches: [] as CreateMemoryInput[][],
    retrieve: [] as { query: string; options: Record<string, unknown> }[],
    ask: [] as { query: string; options: Record<string, unknown> }[],
    status: [] as string[],
  }
  let nextId = 0
  const client = {
    memories: {
      batchCreate: async (batch: CreateMemoryInput[]) => {
        calls.batches.push(batch)
        const results = batch.map((_, index) =>
          options.fail && index === 0
            ? { index, success: false, error: "content too long" }
            : { index, success: true, id: `m${nextId++}` }
        )
        const failed = results.filter((r) => !r.success)
        return {
          successful: [],
          failed: failed.map((r) => ({ index: r.index, error: r.error, data: batch[r.index] })),
          results,
          summary: {
            total: batch.length,
            successful: batch.length - failed.length,
            failed: failed.length,
          },
        }
      },
      getStatus: async (id: string) => {
        calls.status.push(id)
        const queue = options.statuses?.[id]
        const status = queue && queue.length > 0 ? queue.shift() : "ready"
        return { memoryId: id, status, searchable: "full", error: null, jobId: null }
      },
    },
    context: {
      retrieve: async (query: string, opts: Record<string, unknown>) => {
        calls.retrieve.push({ query, options: opts })
        if (options.searchError) throw options.searchError
        return {
          content: options.content ?? "",
          metadata: { tokensUsed: 152, memoriesReturned: 2, memoriesAvailable: 9 },
          abstain: false,
          abstain_reason: null,
        }
      },
    },
    ask: async (query: string, opts: Record<string, unknown>) => {
      calls.ask.push({ query, options: opts })
      if (options.searchError) throw options.searchError
      return {
        memoryBlock: options.content ?? "",
        userMessage: `${options.content ?? ""}\n\nCurrent date: 2026-12-07 (Mon)\nRequest: ${query}`,
        sources: [{ id: "m0" }, { id: "m1" }, { id: "m2" }],
        abstained: options.abstained ?? false,
        abstain: false,
        abstain_reason: null,
      }
    },
  }
  return { client: client as unknown as PiyAPIClientLike, calls }
}

async function providerWith(fake: ReturnType<typeof fakeClient>, settings = {}) {
  const provider = new PiyAPIProvider(() => fake.client)
  await provider.initialize({
    apiKey: "test-key",
    baseUrl: "https://api.example.test/api/v1/",
    ...settings,
  })
  return provider
}

describe("PiyAPIProvider", () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  test("initialize needs an API key", async () => {
    await expect(
      new PiyAPIProvider(() => fakeClient().client).initialize({ apiKey: "" })
    ).rejects.toThrow("PIYAPI_API_KEY")
  })

  test("ingest writes batches of at most 100 to the container's namespace", async () => {
    const fake = fakeClient()
    const provider = await providerWith(fake)
    const messages = Array.from({ length: 250 }, (_, i) => ({
      role: (i % 2 ? "assistant" : "user") as "user" | "assistant",
      content: `turn ${i}`,
    }))
    const result = await provider.ingest([{ ...session, messages }], {
      containerTag: "conv-26-run1",
    })
    expect(fake.calls.batches.map((b) => b.length)).toEqual([100, 25])
    expect(result.documentIds).toHaveLength(125)
    expect(fake.calls.batches[0][0].namespace).toBe("memorybench_conv-26-run1")
  })

  test("ingest stops when the API refuses a memory", async () => {
    const provider = await providerWith(fakeClient({ fail: true }))
    await expect(provider.ingest([session], { containerTag: "c" })).rejects.toThrow(
      "content too long"
    )
  })

  test("search returns /ask's context-only memory block as one result", async () => {
    const fake = fakeClient({
      content: '<memory date="2023-05-08 (Mon)">\nCaroline: hi\n</memory>',
    })
    const provider = await providerWith(fake)
    const results = await provider.search("Where did Caroline go?", {
      containerTag: "conv-26-run1",
    })
    expect(fake.calls.ask).toEqual([
      {
        query: "Where did Caroline go?",
        options: {
          namespace: "memorybench_conv-26-run1",
          returnContextOnly: true,
          purpose: "agent",
          timezone: "UTC",
        },
      },
    ])
    expect(fake.calls.retrieve).toHaveLength(0)
    expect(results).toEqual([
      {
        context: '<memory date="2023-05-08 (Mon)">\nCaroline: hi\n</memory>',
        memories: 3,
        abstain: false,
        abstainReason: null,
      },
    ])
  })

  test("search asks for the benchmark's results per search, within /ask's 1-50", async () => {
    const fake = fakeClient({ content: "x" })
    const provider = await providerWith(fake)
    await provider.search("q", { containerTag: "c", limit: 30 })
    await provider.search("q", { containerTag: "c", limit: 80 })
    expect(fake.calls.ask.map((c) => c.options.topK)).toEqual([30, 50])
  })

  test("the topK setting wins over the benchmark's limit, with the token ceiling", async () => {
    const fake = fakeClient({ content: "x" })
    const provider = await providerWith(fake, { topK: 10, maxTokens: 20000 })
    await provider.search("q", { containerTag: "c", limit: 30 })
    expect(fake.calls.ask[0].options).toEqual({
      namespace: "memorybench_c",
      returnContextOnly: true,
      purpose: "agent",
      timezone: "UTC",
      topK: 10,
      maxContextTokens: 20000,
    })
  })

  test("search from /context/retrieve with its budget and retriever", async () => {
    const fake = fakeClient({ content: '<memory date="2023-05-08 (Mon)">\nhi\n</memory>' })
    const provider = await providerWith(fake, {
      source: "retrieve",
      maxTokens: 4000,
      mode: "standard",
    })
    const results = await provider.search("q", { containerTag: "c" })
    expect(fake.calls.retrieve[0].options).toEqual({
      namespace: "memorybench_c",
      format: "text",
      maxTokens: 4000,
      mode: "standard",
    })
    expect(fake.calls.ask).toHaveLength(0)
    expect(results).toEqual([
      {
        context: '<memory date="2023-05-08 (Mon)">\nhi\n</memory>',
        memories: 2,
        abstain: false,
        abstainReason: null,
      },
    ])
  })

  test("search returns nothing for an empty context", async () => {
    const provider = await providerWith(fakeClient({ content: "  " }))
    expect(await provider.search("q", { containerTag: "c" })).toEqual([])
    const retrieve = await providerWith(fakeClient({ content: "" }), { source: "retrieve" })
    expect(await retrieve.search("q", { containerTag: "c" })).toEqual([])
    const none = await providerWith(
      fakeClient({ content: "Memories (oldest first):\n\n(no matching memories)", abstained: true })
    )
    expect(await none.search("q", { containerTag: "c" })).toEqual([])
  })

  test("a rate limit longer than the provider waits out stops the phase", async () => {
    const provider = await providerWith(
      fakeClient({ searchError: new RateLimitError("daily request units used up", 3600) })
    )
    await expect(provider.search("q", { containerTag: "c" })).rejects.toThrow(
      "resume the run with -r"
    )
  })

  test("awaitIndexing reads a sample and stops when it is ready", async () => {
    const fake = fakeClient()
    const provider = await providerWith(fake)
    const ids = Array.from({ length: 40 }, (_, i) => `m${i}`)
    const progress: number[] = []
    await provider.awaitIndexing({ documentIds: ids }, "c", (p) =>
      progress.push(p.completedIds.length)
    )
    expect(fake.calls.status).toEqual(["m0", "m10", "m20", "m29", "m39"])
    expect(progress.at(-1)).toBe(40)
  })

  test("awaitIndexing polls every memory when the sample is not ready", async () => {
    const fake = fakeClient({
      statuses: { m1: ["processing", "processing"], m2: ["failed", "failed"] },
    })
    const provider = await providerWith(fake)
    let last = { completed: 0, failed: 0 }
    await provider.awaitIndexing({ documentIds: ["m0", "m1", "m2"] }, "c", (p) => {
      last = { completed: p.completedIds.length, failed: p.failedIds.length }
    })
    expect(last).toEqual({ completed: 2, failed: 1 })
    expect(fake.calls.status.filter((id) => id === "m1")).toHaveLength(3)
  })

  test("clear erases the container's namespace", async () => {
    const requests: { url: string; init?: RequestInit }[] = []
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      requests.push({ url, init })
      return new Response(JSON.stringify({ deletedCount: 3 }), { status: 200 })
    }) as unknown as typeof fetch
    const provider = await providerWith(fakeClient())
    await provider.clear("conv-26-run1")
    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe(
      "https://api.example.test/api/v1/memories/namespace/memorybench_conv-26-run1?hard=true"
    )
    expect(requests[0].init?.method).toBe("DELETE")
    expect((requests[0].init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer test-key"
    )
  })
})
