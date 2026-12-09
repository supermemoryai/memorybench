import * as Alchemy from "alchemy"
import { AlchemyContext } from "alchemy/AlchemyContext"
import * as Cloudflare from "alchemy/Cloudflare"
import { retain } from "alchemy/RemovalPolicy"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import type { MemoryBenchContainer } from "./src/worker.ts"

const isDev = AlchemyContext.pipe(Effect.map(({ dev }) => dev))

const optionalSecret = (name: string) =>
  Config.Redacted(name).pipe(Config.withDefault(Redacted.make("")))

const optionalString = (name: string, fallback = "") =>
  Config.String(name).pipe(
    Config.withDefault(fallback),
    Effect.map((v) => (v.trim() === "" ? fallback : v.trim()))
  )

const InternalSecret = Effect.gen(function* () {
  if (yield* isDev) return yield* optionalSecret("INTERNAL_SECRET")
  return (yield* Alchemy.Random("InternalSecret", { bytes: 32 })).text
})

export const RunsBucket = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack
  const bucketName = yield* optionalString(
    "MEMORYBENCH_R2_BUCKET",
    stage === "prod" ? "memorybench-runs" : `memorybench-runs-${stage}`
  )
  return yield* Cloudflare.R2.Bucket("RunsBucket", { name: bucketName }).pipe(retain())
})

export const App = Cloudflare.Worker(
  "App",
  Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack
    const customDomain = yield* optionalString("MEMORYBENCH_DOMAIN")
    const instanceType = yield* optionalString(
      "MEMORYBENCH_CONTAINER_INSTANCE_TYPE",
      stage === "prod" ? "standard-2" : "standard-1"
    )
    const maxInstancesRaw = yield* optionalString("MEMORYBENCH_MAX_INSTANCES", "10")
    const maxInstances = Math.max(1, Number(maxInstancesRaw) || 10)
    const publicReports = yield* optionalString("PUBLIC_REPORTS", "false")
    const publicOrigin = yield* optionalString(
      "PUBLIC_ORIGIN",
      customDomain ? `https://${customDomain}` : ""
    )
    const gitSha = yield* optionalString(
      "MEMORYBENCH_GIT_SHA",
      yield* optionalString("GITHUB_SHA", "dev")
    )

    return {
      name: stage === "prod" ? "memorybench-runner" : `memorybench-runner-${stage}`,
      main: "./src/worker.ts",
      compatibility: {
        date: "2026-05-01",
        flags: ["nodejs_compat"],
      },
      workersDev: true,
      ...(customDomain ? { domain: customDomain } : {}),
      observability: {
        enabled: true,
        logs: { enabled: true, invocationLogs: false },
      },
      env: {
        RUNNER: Cloudflare.Container<MemoryBenchContainer>("MemoryBenchContainer", {
          className: "MemoryBenchContainer",
          context: "..",
          dockerfile: "../Dockerfile",
          instanceType,
          maxInstances,
          publish: { repository: "memorybench-runner" },
          env: { MEMORYBENCH_GIT_SHA: gitSha },
          observability: { logs: { enabled: true } },
        }),
        RUNS_BUCKET: RunsBucket,
        INTERNAL_SECRET: InternalSecret,
        RUNNER_AUTH_TOKEN: Config.Redacted("RUNNER_AUTH_TOKEN"),
        PUBLIC_ORIGIN: publicOrigin,
        PUBLIC_REPORTS: publicReports,
        SUPERMEMORY_API_KEY: optionalSecret("SUPERMEMORY_API_KEY"),
        OPENAI_API_KEY: optionalSecret("OPENAI_API_KEY"),
        ANTHROPIC_API_KEY: optionalSecret("ANTHROPIC_API_KEY"),
        GOOGLE_API_KEY: optionalSecret("GOOGLE_API_KEY"),
        MEM0_API_KEY: optionalSecret("MEM0_API_KEY"),
        ZEP_API_KEY: optionalSecret("ZEP_API_KEY"),
        OPENROUTER_API_KEY: optionalSecret("OPENROUTER_API_KEY"),
      },
    }
  })
)

export default Alchemy.Stack(
  "memorybench",
  {
    providers: Cloudflare.providers(),
    state: Layer.unwrap(
      isDev.pipe(Effect.map((dev) => (dev ? Alchemy.localState() : Cloudflare.state())))
    ),
  },
  Effect.gen(function* () {
    const app = yield* App
    const bucket = yield* RunsBucket
    return {
      url: app.url,
      bucket: bucket.bucketName,
    }
  })
)
