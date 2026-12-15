import { describe, expect, mock, test } from "bun:test"

const stubCalls: { name: string; url: string; method: string; body?: string }[] = []

mock.module("@cloudflare/containers", () => {
  class FakeContainer {
    ctx: unknown
    env: unknown
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx
      this.env = env
    }
  }
  return {
    Container: FakeContainer,
    getContainer: (_ns: unknown, name: string) => ({
      fetch: async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        const method = init?.method ?? (input instanceof Request ? input.method : "GET")
        const body = typeof init?.body === "string" ? init.body : undefined
        stubCalls.push({ name, url, method, body })
        if (url.endsWith("/_do/start")) {
          return Response.json({ started: true, runId: name }, { status: 202 })
        }
        if (url.endsWith("/_do/status")) {
          return Response.json({ error: "run not found" }, { status: 404 })
        }
        if (url.endsWith("/_do/cancel")) {
          return Response.json({ status: "cancelled" }, { status: 200 })
        }
        return Response.json({ error: "not found" }, { status: 404 })
      },
    }),
  }
})

const { default: worker, toContainerCallbackOrigin } = await import("../src/worker.ts")

function createFakeR2() {
  const objects = new Map<string, { data: Uint8Array; contentType: string }>()
  return {
    objects,
    bucket: {
      async put(
        key: string,
        value: ReadableStream | ArrayBuffer | string | null,
        opts?: { httpMetadata?: { contentType?: string } }
      ) {
        let data: Uint8Array
        if (value === null) {
          data = new Uint8Array()
        } else if (typeof value === "string") {
          data = new TextEncoder().encode(value)
        } else if (value instanceof ArrayBuffer) {
          data = new Uint8Array(value)
        } else {
          data = new Uint8Array(await new Response(value).arrayBuffer())
        }
        objects.set(key, {
          data,
          contentType: opts?.httpMetadata?.contentType ?? "application/octet-stream",
        })
      },
      async get(key: string) {
        const hit = objects.get(key)
        if (!hit) return null
        return {
          json: async () => JSON.parse(new TextDecoder().decode(hit.data)),
          body: new ReadableStream({
            start(ctrl) {
              ctrl.enqueue(hit.data)
              ctrl.close()
            },
          }),
          writeHttpMetadata(headers: Headers) {
            headers.set("content-type", hit.contentType)
          },
        }
      },
      async list(opts?: { prefix?: string; delimiter?: string }) {
        const prefix = opts?.prefix ?? ""
        const matching = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort()
        if (opts?.delimiter) {
          const prefixes = new Set<string>()
          const direct: { key: string }[] = []
          for (const k of matching) {
            const rest = k.slice(prefix.length)
            const idx = rest.indexOf(opts.delimiter)
            if (idx >= 0) prefixes.add(prefix + rest.slice(0, idx + 1))
            else direct.push({ key: k })
          }
          return {
            objects: direct,
            delimitedPrefixes: [...prefixes].sort(),
            truncated: false,
          }
        }
        return {
          objects: matching.map((key) => ({ key })),
          delimitedPrefixes: [],
          truncated: false,
        }
      },
    },
  }
}

function makeEnv(r2: ReturnType<typeof createFakeR2>, overrides: Record<string, string> = {}) {
  return {
    RUNNER: {},
    RUNS_BUCKET: r2.bucket,
    INTERNAL_SECRET: "internal-secret-xyz",
    RUNNER_AUTH_TOKEN: "bearer-token-abc",
    PUBLIC_ORIGIN: "",
    PUBLIC_REPORTS: "false",
    ...overrides,
  } as unknown as Parameters<typeof worker.fetch>[1]
}

describe("Cloudflare Worker routes", () => {
  test("GET /health is public while /runs requires bearer auth", async () => {
    const r2 = createFakeR2()
    const env = makeEnv(r2)

    const health = await worker.fetch(new Request("https://runner.example.com/health"), env)
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ ok: true, service: "memorybench-runner" })

    const unauth = await worker.fetch(new Request("https://runner.example.com/runs"), env)
    expect(unauth.status).toBe(401)

    const badToken = await worker.fetch(
      new Request("https://runner.example.com/runs", {
        headers: { authorization: "Bearer wrong" },
      }),
      env
    )
    expect(badToken.status).toBe(401)
  })

  test("POST /runs validates runId and rejects multi-tier BEAM published preset", async () => {
    const r2 = createFakeR2()
    const env = makeEnv(r2)
    const headers = {
      authorization: "Bearer bearer-token-abc",
      "content-type": "application/json",
    }

    const badId = await worker.fetch(
      new Request("https://runner.example.com/runs", {
        method: "POST",
        headers,
        body: JSON.stringify({ runId: "../escape", benchmark: "locomo" }),
      }),
      env
    )
    expect(badId.status).toBe(400)

    const beamPublished = await worker.fetch(
      new Request("https://runner.example.com/runs", {
        method: "POST",
        headers,
        body: JSON.stringify({ runId: "beam-all", benchmark: "beam", preset: "published" }),
      }),
      env
    )
    expect(beamPublished.status).toBe(400)
    const errBody = (await beamPublished.json()) as { error: string }
    expect(errBody.error).toContain("beam100k")

    stubCalls.length = 0
    const valid = await worker.fetch(
      new Request("https://runner.example.com/runs", {
        method: "POST",
        headers,
        body: JSON.stringify({
          runId: "locomo-1",
          benchmark: "locomo",
          provider: "supermemory",
          preset: "published",
        }),
      }),
      env
    )
    expect(valid.status).toBe(202)
    expect(stubCalls.length).toBe(1)
    expect(stubCalls[0].name).toBe("locomo-1")
    expect(JSON.parse(stubCalls[0].body!).callbackOrigin).toBe("https://runner.example.com")
  })

  test("the report and log URLs follow the current generation only", async () => {
    const r2 = createFakeR2()
    const env = makeEnv(r2)
    const headers = { authorization: "Bearer bearer-token-abc" }
    await r2.bucket.put("runs/run-1/record.json", JSON.stringify({ generation: "fresh" }))
    await r2.bucket.put("runs/run-1/scores.json", "old")
    for (const file of ["scores.json", "runner.log"]) {
      const upload = new Request("https://runner.example.com/internal/runs/run-1/files/" + file, {
        method: "PUT",
        body: "new",
        headers: { "x-internal-secret": "internal-secret-xyz", "x-run-generation": "fresh" },
      })
      expect((await worker.fetch(upload, env)).status).toBe(200)
    }
    const record = await worker.fetch(
      new Request("https://runner.example.com/reports/run-1/record.json", { headers }),
      env
    )
    expect(await record.json()).toEqual({ generation: "fresh" })
    for (const url of ["/reports/run-1/scores.json", "/runs/run-1/logs"]) {
      const result = await worker.fetch(
        new Request("https://runner.example.com" + url, { headers }),
        env
      )
      expect(await result.text()).toBe("new")
    }
  })

  test("internal R2 proxy enforces secret, blocks path traversal, and serves reports", async () => {
    const r2 = createFakeR2()
    const env = makeEnv(r2)

    const noSecret = await worker.fetch(
      new Request("https://runner.example.com/internal/runs/run-1/list"),
      env
    )
    expect(noSecret.status).toBe(401)

    const traversal = await worker.fetch(
      new Request("https://runner.example.com/internal/runs/run-1/files/..%2Fother%2Fsecret.txt", {
        method: "PUT",
        headers: { "x-internal-secret": "internal-secret-xyz" },
        body: "nope",
      }),
      env
    )
    expect(traversal.status).toBe(400)

    const put = await worker.fetch(
      new Request("https://runner.example.com/internal/runs/run-1/files/report/index.html", {
        method: "PUT",
        headers: {
          "x-internal-secret": "internal-secret-xyz",
          "content-type": "text/html; charset=utf-8",
        },
        body: "<h1>OK</h1>",
      }),
      env
    )
    expect(put.status).toBe(200)

    const listed = await worker.fetch(
      new Request("https://runner.example.com/internal/runs/run-1/list", {
        headers: { "x-internal-secret": "internal-secret-xyz" },
      }),
      env
    )
    expect(await listed.json()).toEqual({ files: ["report/index.html"] })

    // Report requires bearer auth when PUBLIC_REPORTS is false.
    const reportUnauth = await worker.fetch(
      new Request("https://runner.example.com/reports/run-1/report/index.html"),
      env
    )
    expect(reportUnauth.status).toBe(401)

    const reportAuth = await worker.fetch(
      new Request("https://runner.example.com/reports/run-1/report/index.html", {
        headers: { authorization: "Bearer bearer-token-abc" },
      }),
      env
    )
    expect(reportAuth.status).toBe(200)
    expect(await reportAuth.text()).toBe("<h1>OK</h1>")

    // GET /runs lists runs from R2 prefixes.
    const runsRes = await worker.fetch(
      new Request("https://runner.example.com/runs", {
        headers: { authorization: "Bearer bearer-token-abc" },
      }),
      env
    )
    expect(await runsRes.json()).toEqual({ runs: ["run-1"] })
  })

  test("toContainerCallbackOrigin rewrites loopback origins for local Docker dev", () => {
    expect(toContainerCallbackOrigin("http://localhost:1337")).toBe(
      "http://host.docker.internal:1337"
    )
    expect(toContainerCallbackOrigin("http://127.0.0.1:8787")).toBe(
      "http://host.docker.internal:8787"
    )
    expect(toContainerCallbackOrigin("https://runner.example.com")).toBe(
      "https://runner.example.com"
    )
  })
})
