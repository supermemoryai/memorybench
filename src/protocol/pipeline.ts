/**
 * The protocol run pipeline: plan -> ingest -> await -> freeze -> answer -> judge -> score.
 *
 * Rules the code enforces rather than merely promises:
 *
 * - The set of questions is fixed in plan.json before anything is ingested, and the final score is always
 *   over that full set. A question whose search call fails is scored 0; it does not leave the denominator.
 * - No question is searched or answered until every document in every namespace reports status "done" and
 *   dreamingStatus "done", and that state is recorded in freeze.json. After the freeze nothing more can be
 *   ingested.
 * - Each question gets one search and one reader call. If a process dies mid-call and the run is resumed,
 *   the trace records a restart and the report counts it.
 * - The run's configuration is hashed into manifest.json at plan time; resuming with a different
 *   configuration is refused.
 */

import { execFileSync } from "child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "fs"
import { arch, platform, release } from "os"
import { dirname, join, relative } from "path"
import { createHash } from "crypto"
import type { DocumentStore, Provider } from "../types/provider"
import type {
  BenchmarkProtocol,
  JudgeChat,
  ProtocolDoc,
  ProtocolQuestion,
  ProtocolUnit,
  ScoreRow,
  Trace,
} from "../types/protocol"
import { formatContext, formatProfile, type ContextOptions } from "./context"
import { Ledger, canonical, sha256Text } from "./ledger"
import { AnthropicClient, OpenAICompatibleClient, type ModelClient } from "./llm"
import { REPO, SRC } from "./official"
import { pyDict, pyEqual, pyJsonDumps, pyJsonLoads, pyLen, pyRepr } from "./pycompat"
import { truthy } from "./context"
import { CallFailed, Transport, realSleep, type Fetch, type Sleep } from "./transport"

export const STAGES = ["plan", "ingest", "await", "freeze", "answer", "judge", "score"] as const
export type Stage = (typeof STAGES)[number]
const SEARCH_BODY_FIELDS = new Set([
  "searchMode",
  "limit",
  "threshold",
  "rerank",
  "rewriteQuery",
  "filter",
  "include",
])
const INGEST_BODY_FIELDS = new Set(["dreaming", "taskType"])

export class StageError extends Error {
  override name = "StageError"
}

export type Config = Record<string, any>

/** Written as Python's json.dumps(obj, ensure_ascii=False, indent=1), atomically. */
export function writeJson(path: string, obj: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, pyJsonDumps(obj, { ensureAscii: false, indent: 1 }), "utf8")
  renameSync(tmp, path)
}

export function readJson(path: string): any {
  return pyJsonLoads(readFileSync(path, "utf8"))
}

/** A unit key or question id as a file name. The one definition used for writing, verifying and reporting. */
export function safeName(name: string): string {
  let out = ""
  for (const c of name) out += /^[\p{L}\p{N}]$/u.test(c) || "-_.".includes(c) ? c : "_"
  return out
}

function gitState(root: string): Record<string, unknown> {
  const git = (...args: string[]): string => {
    try {
      return execFileSync("git", args, {
        cwd: root,
        encoding: "utf8",
        timeout: 20000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim()
    } catch {
      return ""
    }
  }
  return {
    commit: git("rev-parse", "HEAD") || null,
    dirty: Boolean(git("status", "--porcelain")),
    source_sha256: sourceSha256(),
  }
}

/**
 * One hash over the runner's source files and the benchmarks' protocol modules, so a run names the exact
 * code that produced it even where there is no git checkout.
 */
function sourceSha256(): string {
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== "tests") walk(p)
      } else if (entry.name.endsWith(".ts")) files.push(p)
    }
  }
  walk(join(SRC, "protocol"))
  for (const name of readdirSync(join(SRC, "benchmarks"))) {
    const p = join(SRC, "benchmarks", name, "protocol.ts")
    if (existsSync(p)) files.push(p)
  }
  const digest = createHash("sha256")
  for (const p of files.sort()) {
    digest.update(relative(SRC, p).split("\\").join("/") + "\0")
    digest.update(readFileSync(p))
    digest.update("\0")
  }
  return digest.digest("hex")
}

/** The per-question record handed to a benchmark's `aggregate`. Built the same way when scoring and verifying. */
export function traceToRow(
  trace: Trace,
  rowExtras?: (t: Trace) => Record<string, unknown>
): ScoreRow {
  const judge = trace.judge
  const row: ScoreRow = {
    qid: trace.qid,
    unit: trace.unit,
    qtype: trace.qtype,
    score: judge.score,
    label: judge.label,
    detail: judge.detail ?? {},
    meta: trace.meta ?? {},
    status: judge.label === "failed_search" ? "failed_search" : "ok",
    restarts: trace.restarts ?? 0,
  }
  if (rowExtras) Object.assign(row, rowExtras(trace))
  return row
}

/** Runs `fn` over `items` with at most `workers` in flight; every task runs even if some fail. */
async function pool<T>(
  items: T[],
  fn: (item: T) => Promise<void>,
  workers: number,
  label: string,
  log: (m: string) => void
): Promise<void> {
  const errors: unknown[] = []
  let next = 0
  let done = 0
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++]
      try {
        await fn(item)
      } catch (err) {
        errors.push(err)
      }
      done += 1
      if (done % 50 === 0 || done === items.length) log(`  ${label}: ${done}/${items.length}`)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(workers, items.length)) }, worker))
  if (errors.length) {
    const first = errors[0] as Error
    throw new StageError(
      `${label}: ${errors.length} task(s) failed; first: ${first?.name ?? "Error"}(${pyRepr(String(first?.message ?? first))})`
    )
  }
}

export interface RunOptions {
  /** Builds the benchmark's protocol hooks from the config's [benchmark] table */
  benchmark: (settings: Record<string, unknown>) => BenchmarkProtocol
  /** The memory provider; it must implement `openDocumentStore` */
  provider: Provider
  env?: Record<string, string | undefined>
  sleep?: Sleep
  log?: (message: string) => void
  /** Tests only: replaces the network */
  fetch?: Fetch
  /** Tests only: the clock, in seconds, for both wall-clock and monotonic time */
  clock?: () => number
}

export class ProtocolRun {
  readonly dir: string
  readonly cfg: Config
  readonly cfgSha: string
  readonly bench: BenchmarkProtocol
  readonly store: DocumentStore
  readonly ledger: Ledger
  readonly transport: Transport
  readonly storeDir: string
  readonly answersDir: string | null
  readonly referenceDateMode: string | null
  private ingestFrom: string | null
  private readonly answersFrom: string | null
  private answersSrcManifest: Record<string, any> | null = null
  private loaded: { units: ProtocolUnit[]; questions: ProtocolQuestion[] } | null = null
  private unitsByKey: Map<string, ProtocolUnit> | null = null
  private readonly clients = new Map<string, ModelClient>()
  private readonly env: Record<string, string | undefined>
  private readonly sleep: Sleep
  private readonly log: (message: string) => void
  private readonly clock: () => number
  /** As Python's time.monotonic(): latencies and the ingest deadline */
  private readonly monotonic: () => number

  /** UTC to the second, from the same clock that schedules status polls (as Python's time.gmtime()) */
  private now(): string {
    return new Date(Math.floor(this.clock()) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")
  }

  constructor(runDir: string, cfg: Config, opts: RunOptions) {
    this.dir = runDir
    this.cfg = cfg
    this.env = opts.env ?? process.env
    this.log = opts.log ?? ((m) => console.log(m))
    this.sleep = opts.sleep ?? realSleep
    this.clock = opts.clock ?? (() => Date.now() / 1000)
    this.monotonic = opts.clock ?? (() => performance.now() / 1000)
    mkdirSync(this.dir, { recursive: true })
    this.cfgSha = sha256Text(canonical(cfg))
    // A run can ask its questions against the store another run ingested and froze ([run].ingest_from),
    // so several readers or protocols are compared on exactly the same memories.
    this.ingestFrom = cfg.run.ingest_from ?? null
    // A run can also re-judge the answers another run recorded ([run].answers_from): same retrieved
    // context, same answers, a different judge. Nothing is searched or answered again.
    this.answersFrom = cfg.run.answers_from ?? null
    this.answersDir = this.answersFrom ? join(dirname(this.dir), this.answersFrom) : null
    if (this.answersFrom) {
      const srcManifestPath = join(this.answersDir!, "manifest.json")
      if (!existsSync(srcManifestPath))
        throw new StageError(`answers_from run '${this.answersFrom}' not found`)
      const srcManifest = readJson(srcManifestPath)
      if (srcManifest.answers?.answers_from)
        throw new StageError("answers_from must name the run that produced the answers")
      if (this.ingestFrom) throw new StageError("set either ingest_from or answers_from, not both")
      this.ingestFrom = srcManifest.store?.ingest_from || this.answersFrom
      // The answers belong to the source run's reader; this run records that, not a reader of its own.
      if (!("reader" in cfg)) cfg.reader = { ...srcManifest.config.reader }
      this.answersSrcManifest = srcManifest
    }
    this.storeDir = this.ingestFrom ? join(dirname(this.dir), this.ingestFrom) : this.dir
    this.ledger = new Ledger(join(this.dir, "ledger.jsonl"))
    const tcfg = cfg.transport ?? {}
    this.transport = new Transport(this.ledger, {
      maxAttempts: tcfg.max_attempts ?? 8,
      backoffBase: tcfg.backoff_base ?? 1,
      sleep: this.sleep,
      fetch: opts.fetch,
      monotonic: this.monotonic,
    })
    this.bench = opts.benchmark(cfg.benchmark ?? {})
    if (!opts.provider.openDocumentStore) {
      throw new StageError(
        `provider '${opts.provider.name}' does not support protocol runs (no document store)`
      )
    }
    const smc = cfg.supermemory
    this.store = opts.provider.openDocumentStore(this.transport, {
      baseUrl: smc.base_url ?? "https://api.supermemory.ai",
      apiKey: this.secret(smc.api_key_env ?? "SUPERMEMORY_API_KEY"),
      rpm: smc.rpm ?? null,
    })
    // Model choices are never implicit: each one carries a written reason that is published with the run.
    if (!String(cfg.reader?.rationale ?? "").trim()) {
      throw new StageError(
        "[reader].rationale is required: state why this answering model was chosen"
      )
    }
    if (
      cfg.benchmark?.judge_model_override &&
      !String(cfg.judge?.override_rationale ?? "").trim()
    ) {
      throw new StageError(
        "[judge].override_rationale is required when the official judge model is replaced"
      )
    }
    // Optional and always a recorded deviation: tell search which date is "now" for each question.
    this.referenceDateMode = smc.reference_date ?? null
    if (this.referenceDateMode !== null && this.referenceDateMode !== "question") {
      throw new StageError('[supermemory].reference_date must be absent or "question"')
    }
    if (this.referenceDateMode && !String(smc.reference_date_rationale ?? "").trim()) {
      throw new StageError(
        "[supermemory].reference_date_rationale is required when reference_date is set"
      )
    }
    let unknown = Object.keys(cfg.search ?? {}).filter((k) => !SEARCH_BODY_FIELDS.has(k))
    if (unknown.length)
      throw new StageError(
        `[search] has fields outside the documented search body: ${pyRepr(unknown.sort())}`
      )
    unknown = Object.keys(cfg.ingest?.body ?? {}).filter((k) => !INGEST_BODY_FIELDS.has(k))
    if (unknown.length)
      throw new StageError(
        `[ingest.body] has fields outside the documented add body: ${pyRepr(unknown.sort())}`
      )
  }

  // ------------------------------------------------------------------------------------------ setup

  private secret(envName: string): string {
    const value = this.env[envName]
    if (!value) throw new StageError(`environment variable ${envName} is not set`)
    return value
  }

  private client(provider: string): ModelClient {
    let client = this.clients.get(provider)
    if (!client) {
      const pcfg = this.cfg.providers[provider]
      const kind = pcfg.type ?? "openai_compatible"
      if (kind === "anthropic") {
        client = new AnthropicClient(this.transport, {
          name: provider,
          apiKey: this.secret(pcfg.api_key_env),
          baseUrl: pcfg.base_url ?? null,
          rpm: pcfg.rpm ?? null,
        })
      } else if (kind === "openai_compatible") {
        client = new OpenAICompatibleClient(this.transport, {
          name: provider,
          baseUrl: pcfg.base_url,
          apiKey: this.secret(pcfg.api_key_env),
          rpm: pcfg.rpm ?? null,
          modelPrefix: pcfg.model_prefix ?? "",
        })
      } else {
        throw new StageError(`unknown provider type '${kind}'`)
      }
      this.clients.set(provider, client)
    }
    return client
  }

  namespace(unitKey: string): string {
    const r = this.cfg.run
    return this.store.namespaceName(
      r.namespace_prefix ?? "memorybench",
      this.bench.name,
      this.ingestFrom ?? r.id,
      unitKey
    )
  }

  // ------------------------------------------------------------------------------------------- plan

  private load(): { units: ProtocolUnit[]; questions: ProtocolQuestion[] } {
    if (!this.loaded) this.loaded = this.loadUncached()
    return this.loaded
  }

  private unit(key: string): ProtocolUnit {
    if (!this.unitsByKey) this.unitsByKey = new Map(this.load().units.map((u) => [u.key, u]))
    return this.unitsByKey.get(key)!
  }

  private loadUncached(): { units: ProtocolUnit[]; questions: ProtocolQuestion[] } {
    let { units, questions } = this.bench.load()
    if (this.cfg.ingest?.omit_supporting_context) {
      // Sends documents with no namespace description at all, to measure what the description contributes.
      for (const u of units) u.supportingContext = null
    }
    const subset = this.cfg.run.subset ?? {}
    if (Object.keys(subset).length) {
      let keys: string[] | null = subset.unit_keys ?? null
      if (keys === null && subset.max_units)
        keys = units.slice(0, subset.max_units).map((u) => u.key)
      if (keys !== null) {
        const keep = new Set(keys)
        units = units.filter((u) => keep.has(u.key))
        questions = questions.filter((q) => keep.has(q.unit))
      }
      if (subset.max_questions_per_unit) {
        const cap = subset.max_questions_per_unit
        const seen = new Map<string, number>()
        questions = questions.filter((q) => {
          seen.set(q.unit, (seen.get(q.unit) ?? 0) + 1)
          return seen.get(q.unit)! <= cap
        })
      }
      if (subset.max_docs_per_unit) {
        // Smoke tests of very large stores; the oldest documents are kept
        for (const u of units) u.docs = u.docs.slice(0, subset.max_docs_per_unit)
      }
      if (subset.only_questions_with_evidence_in_kept_docs) {
        // Development checks only: keeps the questions whose evidence items were all ingested. The selection
        // reads the dataset's evidence labels, so such a run can never be a reported result.
        const kept = new Map(
          units.map((u) => [u.key, new Set(u.docs.map((d) => d.metadata.itemId))])
        )
        questions = questions.filter((q) => {
          const ids: unknown[] = q.meta.evidence_ids ?? []
          const have = kept.get(q.unit) ?? new Set()
          return ids.length > 0 && ids.every((id) => have.has(id))
        })
      }
      if (subset.question_ids?.length) {
        const wanted = new Set<string>(subset.question_ids)
        questions = questions.filter((q) => wanted.has(q.qid))
        if (questions.length !== wanted.size) {
          throw new StageError(
            "[run.subset].question_ids names questions that are not in the selected units"
          )
        }
      }
    }
    const qids = questions.map((q) => q.qid)
    if (new Set(qids).size !== qids.length)
      throw new StageError("duplicate question ids in benchmark load")
    return { units, questions }
  }

  async plan(): Promise<void> {
    const { units, questions } = this.load()
    const plan = {
      benchmark: this.bench.name,
      n_units: units.length,
      n_questions: questions.length,
      units: units.map((u) => ({
        key: u.key,
        namespace: this.namespace(u.key),
        supporting_context: u.supportingContext,
        docs: u.docs.map((d) => ({
          id: d.id,
          date: d.date,
          chars: pyLen(d.content),
          sha256: sha256Text(d.content),
          metadata: d.metadata,
        })),
      })),
      questions: questions.map((q) => ({ qid: q.qid, unit: q.unit, qtype: q.qtype })),
    }
    const planSha = sha256Text(canonical(plan))
    const manifestPath = join(this.dir, "manifest.json")
    if (existsSync(manifestPath)) {
      const manifest = readJson(manifestPath)
      if (manifest.config_sha256 !== this.cfgSha) {
        throw new StageError(
          "configuration differs from the one this run was planned with; start a new run id"
        )
      }
      if (manifest.plan_sha256 !== planSha)
        throw new StageError(
          "benchmark data or plan differs from the one this run was planned with"
        )
      return
    }
    const store = this.ingestFrom ? this.checkStore(plan) : null
    const answers = this.answersFrom ? this.checkAnswers(plan) : null
    const subset = Boolean(this.cfg.run.subset && Object.keys(this.cfg.run.subset).length)
    const deviations = [...this.bench.deviations()]
    if (subset) {
      deviations.push(
        "PARTIAL RUN: a subset of the benchmark was selected in [run.subset]; the score is not a benchmark result."
      )
    }
    const header = this.store.referenceDateHeader
    if (this.referenceDateMode) {
      deviations.push(
        `Search requests carry the header ${header}, which is not part of Supermemory's ` +
          "documented API. It tells search which date to treat as 'now' when a question contains a date " +
          "phrase. Its value is the question's own date where the dataset gives one, otherwise the date of " +
          "the latest document in that namespace; it never depends on the reference answer. Reason: " +
          this.cfg.supermemory.reference_date_rationale
      )
    }
    const used = [...new Set([this.cfg.reader.provider, this.cfg.judge.provider])].sort()
    for (const name of used) {
      const pcfg = this.cfg.providers[name] ?? {}
      if (pcfg.model_prefix) {
        deviations.push(
          `Models of provider '${name}' were reached through a router at ${pcfg.base_url ?? "None"}, not the ` +
            `lab's own API; model ids are sent with the prefix '${pcfg.model_prefix}'. The provider-reported ` +
            "served model is recorded with every call."
        )
      }
    }
    const manifest = {
      run_id: this.cfg.run.id,
      created_at: this.now(),
      benchmark: this.bench.name,
      config: this.cfg,
      config_sha256: this.cfgSha,
      plan_sha256: planSha,
      is_subset: subset,
      deviations_from_official_protocol: deviations,
      store,
      answers,
      model_choices: {
        reader: {
          provider: this.cfg.reader.provider,
          model: this.cfg.reader.model,
          params: this.cfg.reader.params ?? {},
          rationale: this.cfg.reader.rationale,
        },
        judge: {
          provider: this.cfg.judge.provider,
          model_override: this.cfg.benchmark?.judge_model_override ?? null,
          override_rationale: this.cfg.judge.override_rationale ?? null,
        },
      },
      provenance: this.bench.provenance(),
      code: gitState(REPO),
      runtime: `bun ${Bun.version}`,
      platform: `${platform()}-${release()}-${arch()}`,
      supermemory_api: {
        base_url: this.store.baseUrl,
        surface: this.referenceDateMode
          ? "public v5 REST endpoints; one undocumented header on search calls: " + header
          : "public v5 REST endpoints only; no undocumented headers or parameters",
        undocumented_search_headers: this.referenceDateMode ? [header] : [],
      },
    }
    writeJson(join(this.dir, "plan.json"), plan)
    writeJson(manifestPath, manifest)
    this.log(`planned ${units.length} namespaces, ${questions.length} questions`)
  }

  /** The reused store must hold exactly these documents, ingested with the same settings, and be frozen. */
  private checkStore(plan: Record<string, any>): Record<string, unknown> {
    const src = this.storeDir
    for (const name of ["manifest.json", "plan.json", "freeze.json"]) {
      if (!existsSync(join(src, name))) {
        throw new StageError(
          `ingest_from run '${this.ingestFrom}' has no ${name}; it must be ingested and frozen first`
        )
      }
    }
    const [srcManifest, srcPlan, freeze] = ["manifest.json", "plan.json", "freeze.json"].map((n) =>
      readJson(join(src, n))
    )
    if (srcManifest.store)
      throw new StageError(
        "ingest_from must name the run that performed the ingestion, not another reusing run"
      )
    const srcUnits = new Map<string, unknown>(srcPlan.units.map((u: any) => [u.key, u]))
    for (const unit of plan.units) {
      if (!pyEqual(srcUnits.get(unit.key) ?? null, unit)) {
        throw new StageError(
          `unit '${unit.key}' differs from what run '${this.ingestFrom}' ingested`
        )
      }
    }
    const ours = this.cfg
    const theirs = srcManifest.config
    const same =
      ours.supermemory.base_url === theirs.supermemory.base_url &&
      ours.run.namespace_prefix === theirs.run.namespace_prefix
    if (!same)
      throw new StageError(
        "ingest_from run used a different Supermemory base URL or namespace prefix"
      )
    return {
      ingest_from: this.ingestFrom,
      frozen_at: freeze.frozen_at,
      ledger_seq: freeze.ledger_seq,
      ledger_head: freeze.ledger_head,
      ingest_config: theirs.ingest ?? {},
      note: "Documents were ingested and frozen by the named run; its ledger holds the ingestion evidence.",
    }
  }

  /** Re-judging is only meaningful if everything except the judge is identical to the source run. */
  private checkAnswers(plan: Record<string, any>): Record<string, unknown> {
    const src = this.answersSrcManifest!
    const judgeOnly = new Set(["judge_model_override", "judge_params_override", "judge_runs"])
    const strip = (b: Record<string, unknown> | undefined) =>
      Object.fromEntries(Object.entries(b ?? {}).filter(([k]) => !judgeOnly.has(k)))
    if (
      src.benchmark !== this.bench.name ||
      !pyEqual(strip(src.config.benchmark), strip(this.cfg.benchmark))
    ) {
      throw new StageError("answers_from run used a different benchmark or protocol setting")
    }
    if (!pyEqual(this.cfg.reader, src.config.reader)) {
      throw new StageError(
        "a re-judging run cannot change the reader; omit [reader] or copy it unchanged"
      )
    }
    const srcQ = new Map<string, unknown>(
      readJson(join(this.answersDir!, "plan.json")).questions.map((q: any) => [q.qid, q])
    )
    const missing = plan.questions
      .filter((q: any) => !pyEqual(srcQ.get(q.qid) ?? null, q))
      .map((q: any) => q.qid)
    if (missing.length) {
      throw new StageError(
        `${missing.length} planned question(s) are not in run '${this.answersFrom}': ${pyRepr(missing.slice(0, 3))}`
      )
    }
    const srcLedger = new Ledger(join(this.answersDir!, "ledger.jsonl"))
    return {
      answers_from: this.answersFrom,
      ledger_seq: srcLedger.seq,
      ledger_head: srcLedger.head,
      note:
        "Search results and answers were produced by the named run and are judged here unchanged; " +
        "its ledger holds the search and reader calls.",
    }
  }

  private reusesStore(stage: string): boolean {
    if (this.ingestFrom) {
      this.log(`  ${stage}: skipped, using the frozen store of run '${this.ingestFrom}'`)
      return true
    }
    return false
  }

  private readPlan(): Record<string, any> {
    const path = join(this.dir, "plan.json")
    if (!existsSync(path)) throw new StageError("run `plan` first")
    return readJson(path)
  }

  // ----------------------------------------------------------------------------------------- ingest

  /** The request body for one document. The same function builds a first post and a re-post. */
  private docBody(unit: ProtocolUnit, doc: ProtocolDoc): Record<string, unknown> {
    const body: Record<string, unknown> = { id: doc.id, content: doc.content }
    if (doc.date) body.date = doc.date
    if (Object.keys(doc.metadata).length) body.metadata = doc.metadata
    if (unit.supportingContext) body.supportingContext = unit.supportingContext
    Object.assign(body, this.cfg.ingest?.body ?? {})
    return body
  }

  private ingestPath(key: string): string {
    return join(this.dir, "ingest", `${safeName(key)}.json`)
  }

  async ingest(): Promise<void> {
    if (this.reusesStore("ingest")) return
    if (existsSync(join(this.dir, "freeze.json"))) {
      // Ingestion is closed for good once a run is frozen. A resumed run passes through here without
      // sending anything, so `--stage all` can be repeated safely.
      this.log("  ingest: skipped, this run is frozen and ingestion is closed")
      return
    }
    const plan = this.readPlan()
    const byKey = new Map(this.load().units.map((u) => [u.key, u]))
    const icfg = this.cfg.ingest ?? {}
    // [ingest] max_in_flight: how many consecutive documents of one namespace may be in processing at once.
    // Unset: no limit (documents are posted back to back). wait_for_each = true is the same as 1.
    const maxInFlight = Math.trunc(Number(icfg.max_in_flight || (icfg.wait_for_each ? 1 : 0)))

    const work = async (pu: Record<string, any>) => {
      const unit = byKey.get(pu.key)!
      const path = this.ingestPath(unit.key)
      const rec = existsSync(path)
        ? readJson(path)
        : {
            unit: unit.key,
            namespace: pu.namespace,
            supporting_context: unit.supportingContext,
            docs: [],
          }
      const done = new Set(rec.docs.map((d: any) => d.id))
      const planned = new Map<string, any>(pu.docs.map((d: any) => [d.id, d]))
      // document id -> [time of next status request, current interval]
      const polls = new Map<string, [number, number]>()
      for (const doc of unit.docs) {
        // Strictly in order: oldest first, one request at a time per namespace
        if (done.has(doc.id)) continue
        if (maxInFlight) {
          // In order of time. With max_in_flight = 1 the previous document is fully processed before the next
          // is sent, as in an application, where sessions arrive hours or days apart. A larger value lets that
          // many documents be in processing at once.
          await this.makeRoom(pu, unit, rec, path, polls, maxInFlight)
        }
        if (sha256Text(doc.content) !== planned.get(doc.id).sha256)
          throw new StageError(`content of ${doc.id} changed since plan`)
        const res = await this.store.addDocument(pu.namespace, this.docBody(unit, doc), {
          unit: unit.key,
          doc: doc.id,
        })
        rec.docs.push({
          id: doc.id,
          server_id: res.body?.id ?? null,
          initial_status: res.body?.status ?? null,
          content_sha256: planned.get(doc.id).sha256,
          posted_at: this.now(),
          ledger_seq: res.seq,
          attempt_seqs: res.seqs,
        })
        writeJson(path, rec)
      }
      // Until nothing is in processing
      if (maxInFlight) await this.makeRoom(pu, unit, rec, path, polls, 1)
    }

    await pool(plan.units, work, icfg.concurrency ?? 8, "ingest", this.log)
  }

  private epoch(stamp: unknown): number {
    const t = Date.parse(String(stamp))
    return Number.isNaN(t) ? this.clock() : t / 1000
  }

  /** Block until fewer than `limit` posted documents of this namespace are still in processing. */
  private async makeRoom(
    pu: Record<string, any>,
    unit: ProtocolUnit,
    rec: Record<string, any>,
    path: string,
    polls: Map<string, [number, number]>,
    limit: number
  ): Promise<void> {
    const icfg = this.cfg.ingest ?? {}
    const first = icfg.wait_first_poll_seconds ?? 0
    const interval = icfg.wait_poll_seconds ?? 10
    const timeout = (icfg.wait_timeout_minutes ?? 60) * 60
    for (;;) {
      const pending = rec.docs.filter((e: any) => !e.ready_at)
      if (pending.length < limit) return
      const nowT = this.clock()
      let asked = false
      let roomOpened = false
      for (const entry of pending) {
        // Oldest first
        const since = this.epoch(entry.reposted_at || entry.posted_at)
        const [due, step] = polls.get(entry.id) ?? [since + first, interval]
        if (due > nowT) continue
        asked = true
        if (await this.checkDocument(pu, unit, rec, path, entry)) {
          polls.delete(entry.id)
          roomOpened = true
          break // room may have opened; count again
        }
        if (nowT - this.epoch(entry.reposted_at || entry.posted_at) > timeout) {
          throw new StageError(
            `${unit.key}: document ${entry.id} was not processed within the wait timeout`
          )
        }
        // A document that is slow is asked about less and less often, so one stuck document does not use up
        // the request budget.
        polls.set(entry.id, [this.clock() + step, Math.min(step * 1.5, 120)])
      }
      if (!roomOpened && !asked) {
        const soonest = Math.min(
          ...pending.map(
            (e: any) =>
              (polls.get(e.id) ?? [this.epoch(e.reposted_at || e.posted_at) + first, 0])[0]
          )
        )
        await this.sleep(Math.max(0.5, Math.min(soonest - this.clock(), 30)))
      }
    }
  }

  /**
   * One status request for a posted document. True once it is fully processed.
   *
   * Two faults of the service are handled here, both logged in the ledger and in this namespace's ingest
   * record, and both limited to `max_reposts` per document:
   *   - the document is reported `failed`: the identical document is posted again (Supermemory reprocesses a
   *     failed document that is posted again);
   *   - processing has not started `stuck_minutes` after the post (the status is still one of the stages
   *     before `done`): the document is deleted and the identical document is posted again. Posting it again
   *     without deleting would be ignored, because an unchanged document that has not failed is treated as a
   *     duplicate.
   * A document that reached `done` and is still forming memories is never deleted; it is waited for.
   */
  private async checkDocument(
    pu: Record<string, any>,
    unit: ProtocolUnit,
    rec: Record<string, any>,
    path: string,
    entry: Record<string, any>
  ): Promise<boolean> {
    const icfg = this.cfg.ingest ?? {}
    const docId: string = entry.server_id || entry.id
    const memoryStage = (icfg.body?.taskType ?? "memory") === "memory"
    let missing = false
    let seq: number | null
    let system: Record<string, any>
    try {
      const res = await this.store.getDocument(pu.namespace, docId, {
        unit: unit.key,
        doc: entry.id,
      })
      seq = res.seq
      system = res.body?.system || {}
    } catch (exc) {
      if (!(exc instanceof CallFailed) || exc.status !== 404) throw exc
      // Not there: a stuck document was deleted and the run stopped before it was posted again.
      missing = true
      seq = exc.seqs.length ? exc.seqs[exc.seqs.length - 1] : null
      system = {}
    }
    const status = system.status ?? null
    const dreaming = system.dreamingStatus ?? null
    if (status === "done" && (dreaming === "done" || !memoryStage)) {
      entry.ready_at = this.now()
      entry.ready_seq = seq
      writeJson(path, rec)
      return true
    }
    rec.reposts ??= []
    const tries = rec.reposts.filter((r: any) => r.id === docId)
    const since = this.epoch(entry.reposted_at || entry.posted_at)
    const stuck =
      !missing &&
      status !== "done" &&
      status !== "failed" &&
      this.clock() - since >= (icfg.stuck_minutes ?? 15) * 60
    if (missing || status === "failed" || dreaming === "failed" || stuck) {
      const reason = missing ? "missing" : stuck ? `stuck in ${status ?? "None"}` : "failed"
      if (tries.length >= (icfg.max_reposts ?? 3)) {
        throw new StageError(
          `${unit.key}: document ${docId} is ${reason} after ${tries.length} re-post(s) (ledger seq ${seq ?? "None"})`
        )
      }
      const doc = unit.docs.find((d) => d.id === entry.id)!
      const note: Record<string, unknown> = {
        id: docId,
        n: tries.length + 1,
        at: this.now(),
        reason,
        reported_seq: seq,
      }
      if (stuck) {
        const gone = await this.store.deleteDocuments(pu.namespace, [docId], {
          unit: unit.key,
          doc: doc.id,
        })
        note.delete_seq = gone.seq
        const errors = gone.body?.errors
        if (truthy(errors)) {
          throw new StageError(
            `${unit.key}: could not delete stuck document ${docId}: ${pyRepr(errors)}`
          )
        }
      }
      const again = await this.store.addDocument(pu.namespace, this.docBody(unit, doc), {
        unit: unit.key,
        doc: doc.id,
        repost: tries.length + 1,
      })
      Object.assign(note, { ledger_seq: again.seq, attempt_seqs: again.seqs })
      rec.reposts.push(note)
      entry.reposted_at = this.now()
      writeJson(path, rec)
    }
    return false
  }

  // ------------------------------------------------------------------------------------------ await

  async awaitReady(): Promise<void> {
    if (this.reusesStore("await")) return
    const plan = this.readPlan()
    const icfg = this.cfg.ingest ?? {}
    const interval = icfg.poll_seconds ?? 30
    const deadline = this.monotonic() + (icfg.timeout_minutes ?? 24 * 60) * 60
    const memoryStage = (icfg.body?.taskType ?? "memory") === "memory"
    const maxReposts = icfg.max_reposts ?? 3

    const work = async (pu: Record<string, any>) => {
      const path = this.ingestPath(pu.key)
      if (!existsSync(path)) throw new StageError(`${pu.key} has not been ingested`)
      const rec = readJson(path)
      if (rec.docs.length !== pu.docs.length)
        throw new StageError(`${pu.key}: ${rec.docs.length}/${pu.docs.length} documents ingested`)
      if (rec.ready) return
      // Poll with the documented list endpoint (100 documents per page) so that a namespace holding thousands
      // of documents is checked in a few calls. A document absent from the listing is checked directly with
      // GET /ns/{namespace}/document/{id}.
      const wanted = new Set<string>(rec.docs.map((d: any) => d.server_id || d.id))
      const byServer = new Map<string, string>(
        rec.docs.map((d: any) => [d.server_id || d.id, d.id])
      )
      const state: Record<string, unknown> = {}
      for (;;) {
        const seen = new Map<string, [Record<string, any>, number]>()
        let cursor: string | null = null
        for (;;) {
          const res = await this.store.listDocuments(pu.namespace, {
            limit: 100,
            cursor,
            tags: { unit: pu.key },
          })
          for (const item of res.body?.documents || [])
            seen.set(item.id ?? null, [item.system || {}, res.seq])
          const page = res.body?.pagination || {}
          cursor = page.nextCursor ?? null
          if (!cursor || !truthy("hasMore" in page ? page.hasMore : true)) break
        }
        for (const docId of wanted) {
          if (seen.has(docId)) continue
          const res = await this.store.getDocument(pu.namespace, docId, {
            unit: pu.key,
            doc: docId,
          })
          seen.set(docId, [res.body?.system || {}, res.seq])
        }
        const pending: string[] = []
        for (const docId of [...wanted].sort()) {
          const [system, seq] = seen.get(docId)!
          const status = system.status ?? null
          const dreaming = system.dreamingStatus ?? null
          if (status === "failed" || dreaming === "failed") {
            // Supermemory reports that it could not process this document. That is a fault of the service, not
            // a result, so the identical document is posted again, a limited number of times. Every re-post is
            // in the ledger and listed in this namespace's ingest record.
            rec.reposts ??= []
            const tries = rec.reposts.filter((r: any) => r.id === docId)
            if (tries.length >= maxReposts) {
              throw new StageError(
                `${pu.key}: document ${docId} failed processing after ${tries.length} re-post(s) (ledger seq ${seq})`
              )
            }
            const unit = this.unit(pu.key)
            const doc = unit.docs.find((d) => d.id === docId || byServer.get(docId) === d.id)!
            const res = await this.store.addDocument(pu.namespace, this.docBody(unit, doc), {
              unit: pu.key,
              doc: doc.id,
              repost: tries.length + 1,
            })
            rec.reposts.push({
              id: docId,
              n: tries.length + 1,
              at: this.now(),
              reported_failed_seq: seq,
              ledger_seq: res.seq,
              attempt_seqs: res.seqs,
            })
            writeJson(path, rec)
            delete state[docId]
            pending.push(docId)
            continue
          }
          if (status === "done" && (dreaming === "done" || !memoryStage)) {
            state[docId] = {
              status,
              dreamingStatus: dreaming,
              memoryCount: system.memoryCount ?? null,
              ledger_seq: seq,
            }
          } else {
            delete state[docId]
            pending.push(docId)
          }
        }
        if (!pending.length) break
        if (this.monotonic() > deadline)
          throw new StageError(`${pu.key}: ${pending.length} documents not ready before timeout`)
        await this.sleep(interval)
      }
      rec.ready = { at: this.now(), docs: state }
      writeJson(path, rec)
    }

    await pool(plan.units, work, icfg.poll_concurrency ?? 8, "await", this.log)
  }

  // ----------------------------------------------------------------------------------------- freeze

  async freeze(): Promise<void> {
    if (this.reusesStore("freeze")) return
    const path = join(this.dir, "freeze.json")
    if (existsSync(path)) return
    const plan = this.readPlan()
    const units: [string, unknown][] = []
    for (const pu of plan.units) {
      const recPath = this.ingestPath(pu.key)
      const rec = existsSync(recPath) ? readJson(recPath) : {}
      if (!rec.ready || Object.keys(rec.ready.docs).length !== pu.docs.length) {
        throw new StageError(`${pu.key} is not fully processed; run \`await\``)
      }
      units.push([
        pu.key,
        { namespace: pu.namespace, documents: pu.docs.length, ready_at: rec.ready.at },
      ])
    }
    writeJson(path, {
      frozen_at: this.now(),
      ledger_seq: this.ledger.seq,
      ledger_head: this.ledger.head,
      statement:
        "Every document reported status=done and dreamingStatus=done before this point. " +
        "No search or reader call was made before it and no document is ingested after it.",
      // In plan order, also where a unit key is all digits
      units: pyDict(units),
    })
    this.log(`frozen at ledger seq ${this.ledger.seq}`)
  }

  // ----------------------------------------------------------------------------------------- answer

  private tracePath(qid: string): string {
    return join(this.dir, "questions", `${safeName(qid)}.json`)
  }

  async answer(): Promise<void> {
    if (!existsSync(join(this.storeDir, "freeze.json"))) {
      throw new StageError("run `freeze` first; questions are only asked against a frozen store")
    }
    const { questions } = this.load()
    if (this.answersFrom) {
      this.adoptAnswers(questions)
      return
    }
    const rcfg = this.cfg.reader
    const reader = this.client(rcfg.provider)
    const searchCfg = this.cfg.search ?? {}
    const useProfile = Boolean(this.cfg.recall?.profile ?? false)
    // Benchmark defaults (for example which metadata field identifies an item) can be overridden in [context].
    const ctxOpts: ContextOptions = {
      ...(this.bench.contextOptions?.() ?? {}),
      ...(this.cfg.context ?? {}),
    }
    const failures: string[] = []
    const latestDoc = new Map<string, string | null>()
    if (this.referenceDateMode) {
      for (const pu of this.readPlan().units) {
        const dates: string[] = pu.docs.map((d: any) => d.date).filter(Boolean)
        latestDoc.set(pu.key, dates.length ? dates.reduce((a, b) => (b > a ? b : a)) : null)
      }
    }
    const header = this.store.referenceDateHeader

    const referenceDate = (q: ProtocolQuestion): [string | null, string | null] => {
      if (!this.referenceDateMode) return [null, null]
      const own = this.bench.referenceDate?.(q) ?? null
      if (own) return [own, "question date given by the dataset"]
      return [latestDoc.get(q.unit) ?? null, "date of the latest document in the namespace"]
    }

    const work = async (q: ProtocolQuestion) => {
      const path = this.tracePath(q.qid)
      let trace: Trace | null = existsSync(path) ? readJson(path) : null
      if (trace && ["answered", "judged", "failed_search"].includes(trace.status)) return
      const ns = this.namespace(q.unit)
      const tags = { qid: q.qid }
      const prior: Trace = trace ?? {}
      trace = {
        qid: q.qid,
        unit: q.unit,
        namespace: ns,
        qtype: q.qtype,
        question: q.text,
        question_date: q.questionDate,
        gold: q.gold,
        meta: q.meta,
        status: "started",
        restarts: (prior.restarts ?? -1) + 1,
        started_at: prior.started_at ?? this.now(),
      }
      if (prior.search && "response" in prior.search) {
        // A completed search is never repeated: a resumed question reuses the recorded response.
        trace.search = prior.search
        if ("profile" in prior) trace.profile = prior.profile
      }
      writeJson(path, trace)
      if (!("search" in trace)) {
        const body = { query: this.bench.searchQuery(q), ...searchCfg }
        const [ref, refSource] = referenceDate(q)
        const refRec = ref ? { reference_date: { header, value: ref, source: refSource } } : {}
        let sres
        try {
          sres = await this.store.search(ns, body, { tags, referenceDate: ref })
        } catch (exc) {
          if (!(exc instanceof CallFailed)) throw exc
          Object.assign(trace, {
            search: { request: body, ...refRec, error: exc.message, attempt_seqs: exc.seqs },
            hypothesis: "",
            status: "failed_search",
            note: "Search failed after infrastructure retries. Scored 0; not retried.",
          })
          writeJson(path, trace)
          return
        }
        trace.search = {
          request: body,
          ...refRec,
          response: sres.body,
          n_results: (sres.body?.results || []).length,
          latency_ms: sres.latencyMs,
          ledger_seq: sres.seq,
          attempt_seqs: sres.seqs,
        }
        if (useProfile) {
          const pres = await this.store.profile(ns, {}, tags)
          trace.profile = { response: pres.body, ledger_seq: pres.seq }
        }
        writeJson(path, trace)
      }
      const results = (trace.search.response || {}).results || []
      const profileText = "profile" in trace ? formatProfile(trace.profile.response) : null
      const context = formatContext(results, ctxOpts)
      trace.context = context
      const areq = this.bench.answerRequest(q, context, profileText)
      const params: Record<string, unknown> = { ...(areq.params ?? {}), ...(rcfg.params ?? {}) }
      for (const dropped of rcfg.drop_params ?? []) delete params[dropped]
      let ares
      try {
        ares = await reader.chat({
          purpose: "answer",
          model: rcfg.model,
          messages: areq.messages,
          params,
          tags,
        })
      } catch (exc) {
        if (!(exc instanceof CallFailed)) throw exc
        trace.answer_error = { error: exc.message, attempt_seqs: exc.seqs }
        // A reader outage is not the memory system's result; resumable, and counted
        trace.status = "started"
        writeJson(path, trace)
        failures.push(q.qid)
        return
      }
      trace.answer = {
        request: ares.request,
        response_text: ares.text,
        served_model: ares.servedModel,
        system_fingerprint: ares.systemFingerprint,
        finish_reason: ares.finishReason,
        usage: ares.usage,
        latency_ms: ares.latencyMs,
        ledger_seq: ares.seq,
        attempt_seqs: ares.seqs,
      }
      trace.hypothesis = this.bench.hypothesis(q, ares.text)
      trace.status = "answered"
      trace.answered_at = this.now()
      writeJson(path, trace)
    }

    await pool(questions, work, this.cfg.answer?.concurrency ?? 8, "answer", this.log)
    if (failures.length) {
      throw new StageError(
        `reader call failed for ${failures.length} question(s); re-run \`answer\` to resume: ${pyRepr(failures.slice(0, 5))}`
      )
    }
  }

  /** Copy the source run's search and answer records verbatim; only the judgement will be new. */
  private adoptAnswers(questions: ProtocolQuestion[]): void {
    for (const q of questions) {
      const path = this.tracePath(q.qid)
      if (existsSync(path)) continue
      const srcPath = join(this.answersDir!, "questions", `${safeName(q.qid)}.json`)
      if (!existsSync(srcPath))
        throw new StageError(`${q.qid} has no trace in run '${this.answersFrom}'`)
      const src = readJson(srcPath)
      const failed = src.status === "failed_search" || src.judge?.label === "failed_search"
      if (!failed && !("answer" in src))
        throw new StageError(`${q.qid} was not answered in run '${this.answersFrom}'`)
      const drop = new Set(["judge", "judge_error", "judged_at", "status"])
      const trace: Trace = Object.fromEntries(Object.entries(src).filter(([k]) => !drop.has(k)))
      trace.status = failed ? "failed_search" : "answered"
      trace.answers_from = this.answersFrom
      writeJson(path, trace)
    }
    this.log(
      `  answer: adopted ${questions.length} recorded answers from run '${this.answersFrom}'`
    )
  }

  // ------------------------------------------------------------------------------------------ judge

  async judge(): Promise<void> {
    const { questions } = this.load()
    const client = this.client(this.cfg.judge.provider)
    const failures: string[] = []

    const work = async (q: ProtocolQuestion) => {
      const path = this.tracePath(q.qid)
      if (!existsSync(path)) throw new StageError(`${q.qid} has not been answered`)
      const trace = readJson(path)
      if (trace.status === "judged") return
      if (trace.status === "failed_search") {
        trace.judge = { score: 0, label: "failed_search", detail: {}, calls: [] }
        trace.status = "judged"
        writeJson(path, trace)
        return
      }
      if (trace.status !== "answered")
        throw new StageError(`${q.qid} is not answered (status ${trace.status})`)

      // api "chat": chat completions. api "responses": `body` is sent to the Responses API as given, for
      // official evaluators that call that API.
      const chat: JudgeChat = (args) => {
        const tags = { qid: q.qid, ...(args.tags ?? {}) }
        if (args.api === "responses")
          return client.responses({ purpose: "judge", body: args.body, tags })
        return client.chat({
          purpose: "judge",
          model: args.model,
          messages: args.messages,
          params: args.params,
          tags,
        })
      }

      let outcome
      try {
        outcome = await this.bench.judge(q, trace.hypothesis, chat)
      } catch (exc) {
        if (!(exc instanceof CallFailed)) throw exc
        failures.push(q.qid)
        trace.judge_error = { error: exc.message, attempt_seqs: exc.seqs }
        writeJson(path, trace)
        return
      }
      trace.judge = {
        score: outcome.score,
        label: outcome.label,
        detail: outcome.detail,
        calls: outcome.calls,
      }
      trace.status = "judged"
      trace.judged_at = this.now()
      writeJson(path, trace)
    }

    await pool(questions, work, this.cfg.judge?.concurrency ?? 8, "judge", this.log)
    if (failures.length) {
      throw new StageError(
        `judge call failed for ${failures.length} question(s); re-run \`judge\` to resume: ${pyRepr(failures.slice(0, 5))}`
      )
    }
  }

  // ------------------------------------------------------------------------------------------ score

  rows(): ScoreRow[] {
    const plan = this.readPlan()
    return plan.questions.map((pq: any) => {
      const path = this.tracePath(pq.qid)
      if (!existsSync(path))
        throw new StageError(`${pq.qid} has no trace; the score must cover every planned question`)
      const trace = readJson(path)
      if (trace.status !== "judged")
        throw new StageError(`${pq.qid} is not judged (status ${trace.status})`)
      return traceToRow(trace, this.bench.rowExtras?.bind(this.bench))
    })
  }

  async score(): Promise<Record<string, unknown>> {
    const rows = this.rows()
    const manifest = readJson(join(this.dir, "manifest.json"))
    const scores: Record<string, unknown> = {
      run_id: manifest.run_id,
      benchmark: this.bench.name,
      is_subset: manifest.is_subset,
      n_questions: rows.length,
      n_failed_search_scored_zero: rows.filter((r) => r.status === "failed_search").length,
      n_questions_restarted: rows.filter((r) => r.restarts > 0).length,
      results: this.bench.aggregate(rows),
      deviations_from_official_protocol: manifest.deviations_from_official_protocol,
      ledger: { records: this.ledger.seq, head: this.ledger.head },
      scored_at: this.now(),
    }
    const dev = new Set<string>(this.cfg.run.dev_unit_keys ?? [])
    // For a benchmark that is a single store
    const devQ = new Set<string>(this.cfg.run.dev_question_ids ?? [])
    if (dev.size || devQ.size) {
      const held = rows.filter((r) => !dev.has(r.unit) && !devQ.has(r.qid))
      scores.results_excluding_dev_units = {
        dev_unit_keys: [...dev].sort(),
        dev_question_ids: [...devQ].sort(),
        n_questions: held.length,
        results: this.bench.aggregate(held),
      }
    }
    if (this.bench.exportOfficial) {
      const traces = rows.map((r) => readJson(this.tracePath(r.qid)))
      scores.official_format_export = this.bench.exportOfficial(this.dir, traces)
    }
    writeJson(join(this.dir, "scores.json"), scores)
    return scores
  }

  // ------------------------------------------------------------------------------------------ utils

  async run(stages: readonly Stage[] = STAGES): Promise<void> {
    const table: Record<Stage, () => Promise<unknown>> = {
      plan: () => this.plan(),
      ingest: () => this.ingest(),
      await: () => this.awaitReady(),
      freeze: () => this.freeze(),
      answer: () => this.answer(),
      judge: () => this.judge(),
      score: () => this.score(),
    }
    for (const stage of stages) {
      this.log(`[${stage}]`)
      await table[stage]()
    }
  }
}
