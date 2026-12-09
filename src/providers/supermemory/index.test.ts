import { afterEach, beforeEach, expect, mock, spyOn, test, vi } from "bun:test"
import { SupermemoryProvider } from "./index"

const runtime: {
  fetch(input: URL | RequestInfo, options?: RequestInit): Promise<Response>
  setTimeout(callback: () => void, delay?: number): ReturnType<typeof setTimeout>
} = globalThis
const scheduleTimeout = runtime.setTimeout
const result = { documentIds: ["doc-1"] }
let provider: SupermemoryProvider

function shortenIndexingDeadline() {
  spyOn(runtime, "setTimeout").mockImplementation((callback, delay) =>
    scheduleTimeout(callback, delay === 600_000 ? 25 : delay)
  )
}

function bounded(indexing: Promise<void>): Promise<void> {
  const watchdog = new Promise<never>((_resolve, reject) => {
    scheduleTimeout(() => reject(new Error("Indexing did not settle")), 100)
  })
  return Promise.race([indexing, watchdog])
}

beforeEach(async () => {
  provider = new SupermemoryProvider()
  await provider.initialize({ apiKey: "test-key", baseUrl: "https://example.invalid" })
})

afterEach(() => {
  vi.restoreAllMocks()
})

test("reports the document ID when indexing stays pending past the deadline", async () => {
  shortenIndexingDeadline()
  spyOn(runtime, "fetch").mockImplementation(async () =>
    Response.json({ system: { status: "processing" } })
  )
  await expect(bounded(provider.awaitIndexing(result, "test"))).rejects.toThrow(/timed out.*doc-1/i)
})

test("aborts an in-flight status request at the deadline", async () => {
  shortenIndexingDeadline()
  spyOn(runtime, "fetch").mockImplementation(
    async (_input, options) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(options.signal?.reason))
      })
  )
  await expect(bounded(provider.awaitIndexing(result, "test"))).rejects.toThrow(/timed out.*doc-1/i)
})

test("surfaces authentication failures while checking memory extraction", async () => {
  spyOn(runtime, "fetch").mockImplementation(async (input) =>
    String(input).includes("/v3/documents/")
      ? new Response("Unauthorized", { status: 401 })
      : Response.json({ system: { status: "done" } })
  )

  await expect(bounded(provider.awaitIndexing(result, "test"))).rejects.toThrow(/doc-1.*401/)
})

test("expires while waiting to retry a rate-limited status request", async () => {
  shortenIndexingDeadline()
  spyOn(runtime, "fetch").mockImplementation(
    async () => new Response("Rate limited", { status: 429, headers: { "Retry-After": "900" } })
  )

  await expect(bounded(provider.awaitIndexing(result, "test"))).rejects.toThrow(/timed out.*doc-1/i)
})

test("reports terminal statuses after checking memory extraction", async () => {
  spyOn(runtime, "fetch").mockImplementation(async (input) => {
    const url = String(input)
    if (url.includes("/v3/documents/")) return Response.json({ dreamingStatus: "done" })
    return Response.json({ system: { status: url.endsWith("/doc-2") ? "failed" : "done" } })
  })
  const onProgress = mock()

  await provider.awaitIndexing({ documentIds: ["doc-1", "doc-2"] }, "test", onProgress)

  expect(onProgress).toHaveBeenLastCalledWith({
    completedIds: ["doc-1"],
    failedIds: ["doc-2"],
    total: 2,
  })
})
