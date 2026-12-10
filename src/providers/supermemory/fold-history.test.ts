import { describe, expect, test } from "bun:test"
import { foldHistory, normalizeEventDate, type FoldHistoryInputItem } from "./fold-history"
import { SupermemoryProvider } from "./index"
import { formatSupermemoryContext, SUPERMEMORY_PROMPTS } from "./prompts"

describe("foldHistory", () => {
  test("1. contradiction/reversal chain (Postgres -> Redis -> Postgres)", () => {
    const results: FoldHistoryInputItem[] = [
      {
        id: "mem-3",
        memory: "Rolled auth sessions back to Postgres due to eviction bugs",
        isLatest: true,
        version: 3,
        metadata: { sessionDate: "2025-05-18" },
        included: {
          related: {
            parents: [
              {
                id: "mem-1",
                relation: "updates",
                version: 1,
                isLatest: false,
                memory: "Team chose Postgres for auth sessions",
                metadata: { sessionDate: "2025-01-12" },
              },
              {
                id: "mem-2",
                relation: "updates",
                version: 2,
                isLatest: false,
                memory: "Switched auth sessions to Redis for speed",
                metadata: { sessionDate: "2025-03-04" },
              },
            ],
            children: [],
            siblings: [],
          },
        },
      },
    ]

    const out = foldHistory(results)
    expect(out.supersededCount).toBe(2)
    expect(out.hitResultCap).toBe(false)
    expect(out.truncated).toBe(false)
    expect(out.body).toBe(
      [
        "[2025-01-12 | SUPERSEDED] Team chose Postgres for auth sessions",
        "  -> [2025-03-04 | SUPERSEDED] Switched auth sessions to Redis for speed",
        "  -> [2025-05-18 | CURRENT] Rolled auth sessions back to Postgres due to eviction bugs",
      ].join("\n")
    )
    expect(out.footer).toBe("2 superseded version(s) shown")
    expect(out.text).toBe(`${out.body}\n\n${out.footer}`)
  })

  test("2. historical 'before' state (sneakers in closet -> garage)", () => {
    const results: FoldHistoryInputItem[] = [
      {
        id: "sneakers-new",
        memory: "Old sneakers are stored on the garage rack",
        isLatest: true,
        version: 2,
        metadata: { sessionDate: "2025-04-02" },
        included: {
          related: {
            parents: [
              {
                id: "sneakers-old",
                relation: "updates",
                version: 1,
                isLatest: false,
                memory: "Old sneakers are kept in the hallway closet",
                metadata: { sessionDate: "2024-11-10" },
              },
            ],
          },
        },
      },
    ]

    const out = foldHistory(results)
    expect(out.supersededCount).toBe(1)
    expect(out.body).toContain(
      "[2024-11-10 | SUPERSEDED] Old sneakers are kept in the hallway closet"
    )
    expect(out.body).toContain(
      "-> [2025-04-02 | CURRENT] Old sneakers are stored on the garage rack"
    )
  })

  test("3. multi-hop EXTENDS / DERIVES deduplication without repeating top-level hits", () => {
    const results: FoldHistoryInputItem[] = [
      {
        id: "anchor-1",
        memory: "User moved to Seattle in 2024",
        isLatest: true,
        metadata: { date: "2024-06-01" },
        included: {
          related: {
            children: [
              {
                id: "ext-1",
                relation: "extends",
                memory: "User works near Pike Place Market",
                metadata: { date: "2024-06-15" },
                included: {
                  related: {
                    children: [
                      {
                        id: "der-1",
                        relation: "derives",
                        memory: "User commutes in downtown Seattle",
                        metadata: { date: "2024-06-20" },
                      },
                      {
                        id: "top-2",
                        relation: "extends",
                        memory: "User drinks espresso every morning",
                        metadata: { date: "2024-07-01" },
                      },
                    ],
                  },
                },
              },
            ],
            siblings: [
              {
                id: "ext-1-dup",
                relation: "extends",
                memory: "  user works near pike place market  ",
                metadata: { date: "2024-06-15" },
              },
            ],
          },
        },
      },
      {
        id: "top-2",
        memory: "User drinks espresso every morning",
        isLatest: true,
        metadata: { date: "2024-07-01" },
      },
    ]

    const out = foldHistory(results)
    expect(out.body).toContain("[2024-06-01 | CURRENT] User moved to Seattle in 2024")
    expect(out.body).toContain("  + [2024-06-15 | EXTENDS] User works near Pike Place Market")
    expect(out.body).toContain("  + [2024-06-20 | DERIVES] User commutes in downtown Seattle")
    expect(out.body).toContain("[2024-07-01 | CURRENT] User drinks espresso every morning")

    const espressoMatches = out.body.match(/User drinks espresso every morning/g) ?? []
    expect(espressoMatches).toHaveLength(1)

    const pikeMatches = out.body.match(/Pike Place Market/gi) ?? []
    expect(pikeMatches).toHaveLength(1)
  })

  test("4. cyclic related references (flat mutual cycles + nested cycles terminate cleanly)", () => {
    const nodeB: NonNullable<NonNullable<FoldHistoryInputItem["included"]>["related"]>["parents"] =
      []

    const cycleChild: Record<string, unknown> = {
      id: "cycle-b",
      relation: "updates",
      isLatest: false,
      memory: "Earlier draft of architecture",
      metadata: { date: "2025-01-05" },
    }
    const cycleNested: Record<string, unknown> = {
      id: "cycle-c",
      relation: "extends",
      memory: "Architecture uses event sourcing",
      metadata: { date: "2025-01-06" },
    }
    cycleChild.included = {
      related: {
        parents: [
          {
            id: "cycle-a",
            relation: "updates",
            isLatest: true,
            memory: "Finalized architecture",
            metadata: { date: "2025-02-01" },
          },
        ],
        children: [cycleNested],
      },
    }
    cycleNested.included = {
      related: {
        parents: [cycleChild],
      },
    }
    nodeB.push(cycleChild as (typeof nodeB)[number])

    const results: FoldHistoryInputItem[] = [
      {
        id: "cycle-a",
        memory: "Finalized architecture",
        isLatest: true,
        metadata: { date: "2025-02-01" },
        included: {
          related: {
            parents: nodeB,
            siblings: [
              {
                id: "cycle-a",
                relation: "updates",
                memory: "Finalized architecture",
                metadata: { date: "2025-02-01" },
              },
            ],
          },
        },
      },
    ]

    const out = foldHistory(results)
    expect(out.supersededCount).toBe(1)
    expect(out.body.match(/Finalized architecture/g)?.length).toBe(1)
    expect(out.body.match(/Earlier draft of architecture/g)?.length).toBe(1)
    expect(out.body.match(/Architecture uses event sourcing/g)?.length).toBe(1)
  })

  test("5. event-date fallback prefers sessionDate over ingestion createdAt", () => {
    const results: FoldHistoryInputItem[] = [
      {
        id: "date-1",
        memory: "User adopted a golden retriever",
        isLatest: true,
        metadata: {
          temporalContext: { documentDate: "2025-08-01T00:00:00Z" },
        },
        system: {
          createdAt: "2026-01-15T12:00:00Z",
          updatedAt: "2026-01-15T12:00:00Z",
        },
        included: {
          document: {
            id: "doc-1",
            metadata: {
              sessionDate: "1:56 pm on 8 May, 2023",
              date: "2023-05-09T00:00:00Z",
            },
            system: {
              createdAt: "2026-01-15T12:00:00Z",
              updatedAt: "2026-01-15T12:00:00Z",
            },
          },
        },
      },
      {
        id: "date-2",
        memory: "User bought a leash",
        isLatest: true,
        metadata: {
          date: "2023-05-10",
        },
        system: {
          createdAt: "2026-01-15T12:00:00Z",
        },
      },
    ]

    const out = foldHistory(results)
    expect(out.body).toContain("[2023-05-08 | CURRENT] User adopted a golden retriever")
    expect(out.body).toContain("[2023-05-10 | CURRENT] User bought a leash")
    expect(out.body).not.toContain("2026-01-15")
    expect(normalizeEventDate("2025-03-04T23:59:00Z")).toBe("2025-03-04")
  })

  test("6. hard char-budget truncation keeps CURRENT intact first and respects maxChars", () => {
    const results: FoldHistoryInputItem[] = [
      {
        id: "cur-1",
        memory: "Current primary database is Postgres",
        isLatest: true,
        metadata: { sessionDate: "2025-05-18" },
        included: {
          related: {
            parents: [
              {
                id: "sup-1",
                relation: "updates",
                isLatest: false,
                memory:
                  "Very old superseded database choice that takes up quite a lot of characters in the output",
                metadata: { sessionDate: "2025-01-01" },
              },
              {
                id: "sup-2",
                relation: "updates",
                isLatest: false,
                memory: "Intermediate Redis migration that was later reverted",
                metadata: { sessionDate: "2025-03-01" },
              },
            ],
            children: [
              {
                id: "ext-1",
                relation: "extends",
                memory: "Extra detail about connection pooling settings in production",
                metadata: { sessionDate: "2025-05-19" },
              },
            ],
          },
        },
      },
    ]

    const out = foldHistory(results, { maxChars: 170 })
    expect(out.truncated).toBe(true)
    expect(out.text.length).toBeLessThanOrEqual(170)
    expect(out.body).toContain("Current primary database is Postgres")
    expect(out.body).not.toContain("Extra detail about connection pooling")
  })

  test("7. hitResultCap and compact footer formatting", () => {
    const results: FoldHistoryInputItem[] = [
      {
        id: "r1",
        memory: "Fact A",
        isLatest: true,
        metadata: { date: "2025-01-01" },
      },
      {
        id: "r2",
        memory: "Fact B",
        isLatest: true,
        metadata: { date: "2025-01-02" },
        included: {
          related: {
            parents: [
              {
                id: "r2-old",
                relation: "updates",
                isLatest: false,
                memory: "Old Fact B",
                metadata: { date: "2024-12-01" },
              },
            ],
          },
        },
      },
    ]

    const capped = foldHistory(results, { limit: 2 })
    expect(capped.hitResultCap).toBe(true)
    expect(capped.supersededCount).toBe(1)
    expect(capped.footer).toBe("1 superseded version(s) shown · result cap hit")

    const uncappedNoSuperseded = foldHistory(
      [{ id: "r1", memory: "Fact A", isLatest: true, metadata: { date: "2025-01-01" } }],
      { limit: 10 }
    )
    expect(uncappedNoSuperseded.hitResultCap).toBe(false)
    expect(uncappedNoSuperseded.footer).toBe("")
    expect(uncappedNoSuperseded.text).toBe("[2025-01-01 | CURRENT] Fact A")
  })

  test("8. SupermemoryProvider default (foldHistory off) vs foldHistory: true", async () => {
    const sampleResults: FoldHistoryInputItem[] = [
      {
        id: "m2",
        memory: "Uses Postgres",
        isLatest: true,
        metadata: { sessionDate: "2025-05-18" },
        included: {
          related: {
            parents: [
              {
                id: "m1",
                relation: "updates",
                isLatest: false,
                memory: "Used Redis",
                metadata: { sessionDate: "2025-03-04" },
              },
            ],
          },
        },
      },
    ]

    const defaultProvider = new SupermemoryProvider()
    await defaultProvider.initialize({ apiKey: "test-key" })
    expect(defaultProvider.prompts.formatContext).toBe(formatSupermemoryContext)
    const defaultFormatted = defaultProvider.prompts.formatContext!(sampleResults)
    expect(defaultFormatted).toContain("2025-05-18: Uses Postgres\n  related: Used Redis")
    expect(defaultFormatted).not.toContain("[SUPERSEDED]")

    const foldedProvider = new SupermemoryProvider()
    await foldedProvider.initialize({
      apiKey: "test-key",
      limit: 10,
      include: { related: true, forgotten: true },
      foldHistory: true,
    })
    expect(foldedProvider.prompts.formatContext).not.toBe(formatSupermemoryContext)
    const foldedFormatted = foldedProvider.prompts.formatContext!(sampleResults)
    expect(foldedFormatted).toContain("[2025-03-04 | SUPERSEDED] Used Redis")
    expect(foldedFormatted).toContain("-> [2025-05-18 | CURRENT] Uses Postgres")

    // Verify search() does not leak foldHistory into HTTP POST body
    let capturedBody: Record<string, unknown> | null = null
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      return new Response(JSON.stringify({ results: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }) as typeof fetch

    try {
      await foldedProvider.search("database", { containerTag: "ns-test" })
      expect(capturedBody).not.toBeNull()
      expect(capturedBody!).not.toHaveProperty("foldHistory")
      expect(capturedBody!.include).toEqual({ related: true, forgotten: true })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("9. SupermemoryProvider.prompts.answerPrompt uses foldHistory when enabled and baseline when off", async () => {
    const sampleResults: FoldHistoryInputItem[] = [
      {
        id: "m2",
        memory: "Uses Postgres",
        isLatest: true,
        metadata: { sessionDate: "2025-05-18" },
        included: {
          related: {
            parents: [
              {
                id: "m1",
                relation: "updates",
                isLatest: false,
                memory: "Used Redis",
                metadata: { sessionDate: "2025-03-04" },
              },
            ],
          },
        },
      },
    ]

    const defaultProvider = new SupermemoryProvider()
    await defaultProvider.initialize({ apiKey: "test-key" })
    expect(defaultProvider.prompts.answerPrompt).toBe(SUPERMEMORY_PROMPTS.answerPrompt)
    const defaultPrompt = (
      defaultProvider.prompts.answerPrompt as (q: string, c: unknown[], d?: string) => string
    )("What db?", sampleResults, "2025-06-01")
    expect(defaultPrompt).toContain("Uses Postgres")
    expect(defaultPrompt).not.toContain("[SUPERSEDED]")
    expect(defaultPrompt).not.toContain("Used Redis")

    const foldedProvider = new SupermemoryProvider()
    await foldedProvider.initialize({
      apiKey: "test-key",
      limit: 10,
      include: { related: true, forgotten: true },
      foldHistory: true,
    })
    expect(foldedProvider.prompts.answerPrompt).not.toBe(SUPERMEMORY_PROMPTS.answerPrompt)
    const foldedPrompt = (
      foldedProvider.prompts.answerPrompt as (q: string, c: unknown[], d?: string) => string
    )("What db?", sampleResults, "2025-06-01")
    expect(foldedPrompt).toContain("Question: What db?")
    expect(foldedPrompt).toContain("Question Date: 2025-06-01")
    expect(foldedPrompt).toContain("[2025-03-04 | SUPERSEDED] Used Redis")
    expect(foldedPrompt).toContain("-> [2025-05-18 | CURRENT] Uses Postgres")
  })
})
