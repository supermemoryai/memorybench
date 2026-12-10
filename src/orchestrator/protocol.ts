/**
 * What the orchestrator adds for a benchmark that runs under its authors' protocol.
 *
 * The phases are the orchestrator's own; this holds what such a run needs across them: its settings, the ledger
 * every request is recorded in, the model clients, the plan and manifest that are fixed before anything is
 * ingested, and the per-question traces.
 *
 * Rules the code enforces rather than merely promises:
 *
 * - The set of questions is fixed in plan.json before anything is ingested, and the official score is always
 *   over that full set. A question whose search call fails is scored 0; it does not leave the denominator.
 * - No question is searched or answered until every document in every container is reported processed, and
 *   that state is recorded in freeze.json. After the freeze nothing more can be ingested.
 * - Each question gets one search and one reader call. If a process dies mid-call and the run is resumed,
 *   the trace records a restart and the report counts it.
 * - The run's settings are hashed into manifest.json when it is created; resuming with different settings is
 *   refused.
 */

import { execFileSync } from "child_process"
import { createHash } from "crypto"
import { existsSync, readFileSync, readdirSync } from "fs"
import { arch, platform, release } from "os"
import { dirname, join, relative } from "path"
import type {
  DocumentContainer,
  DocumentStore,
  IngestRecord,
  IndexingProgressCallback,
  Provider,
} from "../types/provider"
import type {
  BenchmarkProtocol,
  JudgeChat,
  LoadedProtocol,
  ProtocolQuestion,
  Trace,
} from "../types/protocol"
import type { ConcurrencyConfig } from "../types/concurrency"
import type { RunCheckpoint } from "../types/checkpoint"
import { buildContextString } from "../types/prompts"
import { formatContext, formatProfile, type ContextOptions } from "../protocol/context"
import {
  type Config,
  StageError,
  freezePath,
  ingestPath,
  manifestPath,
  openRun,
  planPath,
  readJson,
  resultPath,
  traceToRow,
  writeJson,
  type RunFiles,
} from "../protocol/files"
import { Ledger, canonical, sha256Text } from "../protocol/ledger"
import { AnthropicClient, OpenAICompatibleClient, type ModelClient } from "../protocol/llm"
import { REPO, SRC } from "../protocol/official"
import { pyDict, pyEqual, pyLen, pyRepr } from "../protocol/pycompat"
import { CallFailed, Transport, realSleep, type Fetch, type Sleep } from "../protocol/transport"

/** What tests replace: the environment, the clock and the network */
export interface ProtocolRuntime {
  env?: Record<string, string | undefined>
  sleep?: Sleep
  /** Seconds since the epoch */
  clock?: () => number
  fetch?: Fetch
  log?: (message: string) => void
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

/** One hash over the pipeline's source files, so a run names the code that produced it even without a git checkout. */
function sourceSha256(): string {
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== "tests" && entry.name !== "configs") walk(p)
      } else if (entry.name.endsWith(".ts")) files.push(p)
    }
  }
  for (const part of ["protocol", "orchestrator", "benchmarks", "providers"]) walk(join(SRC, part))
  const digest = createHash("sha256")
  for (const p of files.sort()) {
    digest.update(relative(SRC, p).split("\\").join("/") + "\0")
    digest.update(readFileSync(p))
    digest.update("\0")
  }
  return digest.digest("hex")
}

export class ProtocolContext {
  readonly cfg: Config
  readonly cfgSha: string
  readonly hooks: BenchmarkProtocol
  readonly ledger: Ledger
  readonly transport: Transport
  /** The provider's document API, when the run's settings have a table for the provider; else null */
  readonly store: DocumentStore | null
  /** The run whose frozen store this run asks its questions against, if not its own */
  readonly ingestFrom: string | null
  /** The run whose recorded answers this run judges again, if any */
  readonly answersFrom: string | null
  private readonly storeRun: RunFiles | null
  private readonly answersRun: RunFiles | null
  private readonly clients = new Map<string, ModelClient>()
  private readonly env: Record<string, string | undefined>
  private readonly clock: () => number
  private readonly log: (message: string) => void
  private planned: Record<string, any> | null = null
  private manifestValue: Record<string, any> | null = null

  constructor(
    readonly dir: string,
    cfg: Config,
    readonly loaded: LoadedProtocol,
    private readonly provider: Provider,
    runtime: ProtocolRuntime = {}
  ) {
    this.env = runtime.env ?? process.env
    const resolvedCfg: Config = structuredClone(cfg)
    if (resolvedCfg.providers && typeof resolvedCfg.providers === "object") {
      resolvedCfg.providers = Object.fromEntries(
        Object.entries(resolvedCfg.providers).map(([name, pcfg]) => [
          name,
          pcfg && typeof pcfg === "object" ? resolveProviderConfig(pcfg, this.env) : pcfg,
        ])
      )
    }
    this.cfg = resolvedCfg
    this.hooks = loaded.hooks
    this.log = runtime.log ?? ((m) => console.log(m))
    this.clock = runtime.clock ?? (() => Date.now() / 1000)
    const sleep = runtime.sleep ?? realSleep
    this.cfgSha = sha256Text(canonical(this.cfg))
    // A run can ask its questions against the store another run ingested and froze ([run].ingest_from),
    // so several readers or protocols are compared on exactly the same memories.
    let ingestFrom: string | null = this.cfg.run.ingest_from ?? null
    // A run can also re-judge the answers another run recorded ([run].answers_from): same retrieved
    // context, same answers, a different judge. Nothing is searched or answered again.
    this.answersFrom = this.cfg.run.answers_from ?? null
    this.answersRun = this.answersFrom ? openRun(join(dirname(dir), this.answersFrom)) : null
    if (this.answersRun) {
      const src = this.answersRun.manifest()
      if (!src) throw new StageError(`answers_from run '${this.answersFrom}' not found`)
      if (src.answers?.answers_from)
        throw new StageError("answers_from must name the run that produced the answers")
      if (ingestFrom) throw new StageError("set either ingest_from or answers_from, not both")
      ingestFrom = src.store?.ingest_from || this.answersFrom
      // The answers belong to the source run's reader; this run records that, not a reader of its own.
      if (!("reader" in this.cfg)) this.cfg.reader = { ...src.config.reader }
    }
    this.ingestFrom = ingestFrom
    this.storeRun = ingestFrom ? openRun(join(dirname(dir), ingestFrom)) : null
    this.ledger = new Ledger(join(dir, "ledger.jsonl"))
    const tcfg = this.cfg.transport ?? {}
    this.transport = new Transport(this.ledger, {
      maxAttempts: tcfg.max_attempts ?? 8,
      backoffBase: tcfg.backoff_base ?? 1,
      sleep,
      fetch: runtime.fetch,
      monotonic: runtime.clock ?? (() => performance.now() / 1000),
    })
    const table = this.cfg[provider.name]
    this.store =
      table && provider.openDocumentStore
        ? provider.openDocumentStore(this.transport, {
            provider: table,
            search: this.cfg.search ?? {},
            ingest: this.cfg.ingest ?? {},
            env: this.env,
            clock: this.clock,
            sleep,
          })
        : null
    if (table && !this.store) {
      throw new StageError(
        `the settings have a [${provider.name}] table, but provider '${provider.name}' has no document store`
      )
    }
    // Model choices are never implicit: each one carries a written reason that is published with the run.
    if (!String(this.cfg.reader?.rationale ?? "").trim()) {
      throw new StageError(
        "[reader].rationale is required: state why this answering model was chosen"
      )
    }
    if (
      this.cfg.benchmark?.judge_model_override &&
      !String(this.cfg.judge?.override_rationale ?? "").trim()
    ) {
      throw new StageError(
        "[judge].override_rationale is required when the official judge model is replaced"
      )
    }
  }

  // ------------------------------------------------------------------------------------------ setup

  /** UTC to the second, from the same clock that schedules status polls */
  now(): string {
    return new Date(Math.floor(this.clock()) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")
  }

  private secret(envName: string): string {
    const value = this.env[envName]
    if (!value) throw new StageError(`environment variable ${envName} is not set`)
    return value
  }

  private client(name: string): ModelClient {
    let client = this.clients.get(name)
    if (!client) {
      const pcfg = this.cfg.providers?.[name]
      if (!pcfg) throw new StageError(`[providers.${name}] is not in the run's settings`)
      const kind = pcfg.type ?? "openai_compatible"
      if (kind === "anthropic") {
        client = new AnthropicClient(this.transport, {
          name,
          apiKey: this.secret(pcfg.api_key_env),
          baseUrl: pcfg.base_url ?? null,
          rpm: pcfg.rpm ?? null,
        })
      } else if (kind === "openai_compatible") {
        const resolved = resolveOpenAICompatibleConfig(pcfg, this.env)
        client = new OpenAICompatibleClient(this.transport, {
          name,
          baseUrl: resolved.baseUrl,
          apiKey: resolved.apiKey,
          rpm: pcfg.rpm ?? null,
          modelPrefix: resolved.modelPrefix,
        })
      } else {
        throw new StageError(`unknown provider type '${kind}'`)
      }
      this.clients.set(name, client)
    }
    return client
  }

  /** The id of the run that ingested the store: this run, unless it reuses another's */
  get storeRunId(): string {
    return this.ingestFrom ?? this.cfg.run.id
  }

  /** The container a unit's documents live in */
  containerTag(unitKey: string): string {
    if (!this.store) return `${unitKey}-${this.storeRunId}`
    return this.store.namespaceName(
      this.cfg.run.namespace_prefix ?? "memorybench",
      this.hooks.name,
      this.storeRunId,
      unitKey
    )
  }

  /** Workers per phase, from the settings: [ingest], [answer] and [judge] `concurrency` */
  concurrency(): ConcurrencyConfig {
    const c = this.cfg
    const answer = c.answer?.concurrency ?? 8
    return {
      default: 8,
      ingest: c.ingest?.concurrency ?? 8,
      indexing: c.ingest?.poll_concurrency ?? 8,
      search: answer,
      answer,
      evaluate: c.judge?.concurrency ?? 8,
    }
  }

  // ------------------------------------------------------------------------------------------- plan

  /** The plan over the questions the run covers (`questionIds`), or over everything loaded. */
  private buildPlan(questionIds?: string[]): Record<string, any> {
    const wanted = questionIds ? new Set(questionIds) : null
    const questions = this.loaded.questions.filter((q) => !wanted || wanted.has(q.qid))
    const used = new Set(questions.map((q) => q.unit))
    const units = this.loaded.units.filter((u) => !wanted || used.has(u.key))
    return {
      benchmark: this.hooks.name,
      n_units: units.length,
      n_questions: questions.length,
      units: units.map((u) => ({
        key: u.key,
        namespace: this.containerTag(u.key),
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
  }

  /**
   * Fixes the plan and the manifest of a new run, or checks a resumed run against the ones it was created with.
   * `settingsGiven` is false when a run is continued by its id alone, with the settings it recorded.
   */
  open(questionIds: string[] | undefined, settingsGiven: boolean): void {
    const plan = this.buildPlan(questionIds)
    const planSha = sha256Text(canonical(plan))
    this.planned = plan
    if (existsSync(manifestPath(this.dir))) {
      const manifest = readJson(manifestPath(this.dir))
      if (settingsGiven && manifest.config_sha256 !== this.cfgSha) {
        throw new StageError(
          "configuration differs from the one this run was planned with; start a new run id"
        )
      }
      if (manifest.plan_sha256 !== planSha)
        throw new StageError(
          "benchmark data or plan differs from the one this run was planned with"
        )
      this.manifestValue = manifest
      return
    }
    const store = this.storeRun ? this.checkStore(plan) : null
    const answers = this.answersRun ? this.checkAnswers(plan) : null
    const partial = plan.n_questions < this.loaded.questions.length
    const subset =
      Boolean(this.cfg.run.subset && Object.keys(this.cfg.run.subset).length) || partial
    const deviations = [...this.hooks.deviations()]
    if (subset) {
      deviations.push(
        "PARTIAL RUN: a subset of the benchmark was selected in [run.subset]; the score is not a benchmark result."
      )
    }
    deviations.push(...(this.store?.deviations() ?? []))
    const used = [...new Set([this.cfg.reader.provider, this.cfg.judge.provider])].sort()
    for (const name of used) {
      const pcfg = this.cfg.providers?.[name] ?? {}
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
      benchmark: this.hooks.name,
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
      provenance: this.hooks.provenance(),
      code: gitState(REPO),
      runtime: `bun ${Bun.version}`,
      platform: `${platform()}-${release()}-${arch()}`,
      // How the memory provider was reached: its document API as the settings fix it, or its own ingest and search
      ...(this.store?.manifest() ?? { memory_provider: this.provider.name }),
    }
    writeJson(planPath(this.dir), plan)
    writeJson(manifestPath(this.dir), manifest)
    this.manifestValue = manifest
    this.log(`planned ${plan.n_units} containers, ${plan.n_questions} questions`)
  }

  get plan(): Record<string, any> {
    if (!this.planned) throw new StageError("the run has no plan yet")
    return this.planned
  }

  get manifest(): Record<string, any> {
    if (!this.manifestValue) throw new StageError("the run has no manifest yet")
    return this.manifestValue
  }

  /** Where the container of a question stands in the plan */
  unitPosition(qid: string): number {
    const key = this.loaded.question(qid).unit
    return this.plan.units.findIndex((u: any) => u.key === key)
  }

  private planUnit(unitKey: string): Record<string, any> {
    const pu = this.plan.units.find((u: any) => u.key === unitKey)
    if (!pu) throw new StageError(`${unitKey} is not in the plan`)
    return pu
  }

  /** The reused store must hold exactly these documents, ingested with the same settings, and be frozen. */
  private checkStore(plan: Record<string, any>): Record<string, unknown> {
    const src = this.storeRun!
    const [srcManifest, srcPlan, freeze] = [src.manifest(), src.plan(), src.freeze()]
    for (const [name, value] of [
      ["manifest.json", srcManifest],
      ["plan.json", srcPlan],
      ["freeze.json", freeze],
    ] as const) {
      if (!value) {
        throw new StageError(
          `ingest_from run '${this.ingestFrom}' has no ${name}; it must be ingested and frozen first`
        )
      }
    }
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
    const table = this.provider.name
    const ours = this.cfg
    const theirs = srcManifest.config
    const sameProvider =
      (this.store ? null : this.provider.name) === (srcManifest.memory_provider ?? null)
    const same =
      sameProvider &&
      ours[table]?.base_url === theirs[table]?.base_url &&
      ours.run.namespace_prefix === theirs.run.namespace_prefix
    if (!same)
      throw new StageError(
        "ingest_from run used a different provider, base URL or namespace prefix"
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
    const run = this.answersRun!
    const src = run.manifest()
    const judgeOnly = new Set(["judge_model_override", "judge_params_override", "judge_runs"])
    const strip = (b: Record<string, unknown> | undefined) =>
      Object.fromEntries(Object.entries(b ?? {}).filter(([k]) => !judgeOnly.has(k)))
    if (
      src.benchmark !== this.hooks.name ||
      !pyEqual(strip(src.config.benchmark), strip(this.cfg.benchmark))
    ) {
      throw new StageError("answers_from run used a different benchmark or protocol setting")
    }
    if (!pyEqual(this.cfg.reader, src.config.reader)) {
      throw new StageError(
        "a re-judging run cannot change the reader; omit [reader] or copy it unchanged"
      )
    }
    const srcQ = new Map<string, unknown>(run.plan().questions.map((q: any) => [q.qid, q]))
    const missing = plan.questions
      .filter((q: any) => !pyEqual(srcQ.get(q.qid) ?? null, q))
      .map((q: any) => q.qid)
    if (missing.length) {
      throw new StageError(
        `${missing.length} planned question(s) are not in run '${this.answersFrom}': ${pyRepr(missing.slice(0, 3))}`
      )
    }
    const srcLedger = new Ledger(run.ledgerPath)
    return {
      answers_from: this.answersFrom,
      ledger_seq: srcLedger.seq,
      ledger_head: srcLedger.head,
      note:
        "Search results and answers were produced by the named run and are judged here unchanged; " +
        "its ledger holds the search and reader calls.",
    }
  }

  // ----------------------------------------------------------------------------------------- ingest

  private container(unitKey: string): DocumentContainer {
    const unit = this.loaded.unit(unitKey)
    return {
      key: unit.key,
      namespace: this.planUnit(unitKey).namespace,
      supportingContext: unit.supportingContext,
      docs: unit.docs,
    }
  }

  /** True once ingestion is closed: the run is frozen, or it asks its questions against another run's store */
  get ingestClosed(): boolean {
    return Boolean(this.storeRun) || existsSync(freezePath(this.dir))
  }

  /**
   * Sends one container's documents, oldest first, and keeps the record of what was posted in the run
   * directory. Through the provider's document store when the run has one; otherwise each document goes
   * through the provider's own `ingest` as a session.
   */
  async ingest(unitKey: string): Promise<string> {
    const container = this.container(unitKey)
    const pu = this.planUnit(unitKey)
    const path = ingestPath(this.dir, unitKey)
    const record: IngestRecord = existsSync(path)
      ? readJson(path)
      : {
          unit: container.key,
          namespace: container.namespace,
          supporting_context: container.supportingContext,
          docs: [],
        }
    const save = () => writeJson(path, record)
    const done = new Set(record.docs.map((d) => d.id))
    const planned = new Map<string, any>(pu.docs.map((d: any) => [d.id, d]))
    for (const doc of container.docs) {
      if (!done.has(doc.id) && sha256Text(doc.content) !== planned.get(doc.id)?.sha256)
        throw new StageError(`content of ${doc.id} changed since plan`)
    }
    if (this.store) {
      await this.store.ingest(container, record, save)
      return path
    }
    const byId = new Map(this.loaded.sessions(unitKey).map((s) => [s.sessionId, s]))
    for (const doc of container.docs) {
      if (done.has(doc.id)) continue
      const result = await this.provider.ingest([byId.get(doc.id)!], {
        containerTag: container.namespace,
      })
      record.docs.push({
        id: doc.id,
        provider_ids: result.documentIds,
        ...(result.taskIds?.length ? { task_ids: result.taskIds } : {}),
        content_sha256: planned.get(doc.id).sha256,
        posted_at: this.now(),
      })
      save()
    }
    return path
  }

  /** Returns once every document of the container is reported processed. */
  async awaitReady(unitKey: string, onProgress?: IndexingProgressCallback): Promise<void> {
    const pu = this.planUnit(unitKey)
    const path = ingestPath(this.dir, unitKey)
    if (!existsSync(path)) throw new StageError(`${unitKey} has not been ingested`)
    const record: IngestRecord = readJson(path)
    if (record.docs.length !== pu.docs.length)
      throw new StageError(`${unitKey}: ${record.docs.length}/${pu.docs.length} documents ingested`)
    if (record.ready) return
    const save = () => writeJson(path, record)
    if (this.store) {
      await this.store.awaitReady(this.container(unitKey), record, save)
      return
    }
    const taskIds = record.docs.flatMap((d) => d.task_ids ?? [])
    await this.provider.awaitIndexing(
      {
        documentIds: record.docs.flatMap((d) => d.provider_ids ?? []),
        ...(taskIds.length ? { taskIds } : {}),
      },
      pu.namespace,
      onProgress
    )
    record.ready = { at: this.now() }
    save()
  }

  /** Planned containers that no planned question is asked against; they are ingested like the others */
  private unasked(): string[] {
    const asked = new Set<string>(this.plan.questions.map((q: any) => q.unit))
    return this.plan.units.map((u: any) => u.key).filter((k: string) => !asked.has(k))
  }

  /** Closes ingestion: records that every planned container is processed, at this ledger position. */
  async freeze(): Promise<void> {
    if (this.ingestClosed) return
    for (const key of this.unasked()) {
      await this.ingest(key)
      await this.awaitReady(key)
    }
    const units: [string, unknown][] = []
    for (const pu of this.plan.units) {
      const path = ingestPath(this.dir, pu.key)
      const rec = existsSync(path) ? readJson(path) : {}
      const ready =
        rec.ready && (!rec.ready.docs || Object.keys(rec.ready.docs).length === pu.docs.length)
      if (!ready) throw new StageError(`${pu.key} is not fully processed`)
      units.push([
        pu.key,
        { namespace: pu.namespace, documents: pu.docs.length, ready_at: rec.ready.at },
      ])
    }
    writeJson(freezePath(this.dir), {
      frozen_at: this.now(),
      ledger_seq: this.ledger.seq,
      ledger_head: this.ledger.head,
      statement:
        (this.store
          ? "Every document reported status=done and dreamingStatus=done before this point. "
          : "The provider reported every container indexed before this point. ") +
        "No search or reader call was made before it and no document is ingested after it.",
      // In plan order, also where a container key is all digits
      units: pyDict(units),
    })
    this.log(`frozen at ledger seq ${this.ledger.seq}`)
  }

  /** Questions are only asked against a frozen store. */
  requireFrozen(): void {
    const frozen = this.storeRun
      ? Boolean(this.storeRun.freeze())
      : existsSync(freezePath(this.dir))
    if (!frozen)
      throw new StageError(
        "the store is not frozen; questions are only asked once every document is processed"
      )
  }

  // ----------------------------------------------------------------------------------------- traces

  readTrace(qid: string): Trace | null {
    const path = resultPath(this.dir, qid)
    return existsSync(path) ? (readJson(path).trace ?? null) : null
  }

  /** A question's record: what every run keeps about it, and the trace. */
  private writeTrace(trace: Trace, durationMs: number): string {
    const path = resultPath(this.dir, trace.qid)
    const q = this.loaded.question(trace.qid)
    writeJson(path, {
      questionId: trace.qid,
      question: trace.question,
      questionType: trace.qtype,
      groundTruth: typeof q.gold === "string" ? q.gold : JSON.stringify(q.gold),
      containerTag: trace.namespace,
      timestamp: new Date(Math.floor(this.clock()) * 1000).toISOString(),
      durationMs,
      trace,
    })
    return path
  }

  private referenceDate(q: ProtocolQuestion): [string | null, string | null] {
    if (!this.store?.referenceDateHeader) return [null, null]
    const own = this.hooks.referenceDate?.(q) ?? null
    if (own) return [own, "question date given by the dataset"]
    const dates: string[] = this.planUnit(q.unit)
      .docs.map((d: any) => d.date)
      .filter(Boolean)
    const latest = dates.length ? dates.reduce((a, b) => (b > a ? b : a)) : null
    return [latest, "date of the latest document in the namespace"]
  }

  /**
   * One search for one question; the trace is written with what was sent and what came back. A search that
   * fails after the transport's retries is final: the question is scored 0 and is not asked again.
   */
  async search(
    qid: string,
    restarts: number,
    limit: number
  ): Promise<{ resultFile: string; resultCount: number; durationMs: number }> {
    const q = this.loaded.question(qid)
    const ns = this.planUnit(q.unit).namespace
    const tags = { qid: q.qid }
    const started = this.clock()
    const trace: Trace = {
      qid: q.qid,
      unit: q.unit,
      namespace: ns,
      qtype: q.qtype,
      question: q.text,
      question_date: q.questionDate,
      gold: q.gold,
      meta: q.meta,
      status: "started",
      restarts,
      started_at: this.now(),
    }
    const query = this.hooks.searchQuery(q)
    const elapsed = () => Math.round((this.clock() - started) * 1000)
    if (!this.store) {
      // The provider's own search: its results are the response; nothing of it is in the ledger
      const request = { query, limit, threshold: 0.3 }
      const results = await this.provider.search(query, { containerTag: ns, limit, threshold: 0.3 })
      trace.search = { request, response: { results }, n_results: results.length }
      return {
        resultFile: this.writeTrace(trace, elapsed()),
        resultCount: results.length,
        durationMs: elapsed(),
      }
    }
    const header = this.store.referenceDateHeader
    const [ref, refSource] = this.referenceDate(q)
    const refRec = ref ? { reference_date: { header, value: ref, source: refSource } } : {}
    let sres
    try {
      sres = await this.store.search(ns, query, { tags, referenceDate: ref })
    } catch (exc) {
      if (!(exc instanceof CallFailed)) throw exc
      Object.assign(trace, {
        search: {
          request: { query, ...(this.cfg.search ?? {}) },
          ...refRec,
          error: exc.message,
          attempt_seqs: exc.seqs,
        },
        hypothesis: "",
        status: "failed_search",
        note: "Search failed after infrastructure retries. Scored 0; not retried.",
      })
      return {
        resultFile: this.writeTrace(trace, elapsed()),
        resultCount: 0,
        durationMs: elapsed(),
      }
    }
    trace.search = {
      request: sres.requestBody,
      ...refRec,
      response: sres.body,
      n_results: (sres.body?.results || []).length,
      latency_ms: sres.latencyMs,
      ledger_seq: sres.seq,
      attempt_seqs: sres.seqs,
    }
    if (this.cfg.recall?.profile) {
      const pres = await this.store.profile(ns, tags)
      trace.profile = { response: pres.body, ledger_seq: pres.seq }
    }
    return {
      resultFile: this.writeTrace(trace, elapsed()),
      resultCount: trace.search.n_results,
      durationMs: elapsed(),
    }
  }

  /** What the reader is shown: the store's results as Supermemory's formatter lays them out, or the provider's own rendering */
  private context(results: unknown[]): string {
    if (this.store) {
      // Benchmark defaults (for example which metadata field identifies an item) can be overridden in [context].
      const options: ContextOptions = {
        ...(this.hooks.contextOptions?.() ?? {}),
        ...(this.cfg.context ?? {}),
      }
      return formatContext(results as Record<string, any>[], options)
    }
    return this.provider.prompts?.formatContext?.(results) ?? buildContextString(results)
  }

  /**
   * One reader call for one searched question. Returns the hypothesis, or null when the search had failed and
   * there is nothing to read. A reader outage is not the memory system's result: it throws, and the question is
   * answered when the run is resumed.
   */
  async answer(qid: string, restarts: number): Promise<{ hypothesis: string; durationMs: number }> {
    const q = this.loaded.question(qid)
    const trace = this.readTrace(qid)
    if (!trace) throw new StageError(`${qid} has not been searched`)
    if (trace.status === "failed_search") return { hypothesis: "", durationMs: 0 }
    const rcfg = this.cfg.reader
    const started = this.clock()
    const tags = { qid: q.qid }
    trace.restarts = restarts
    delete trace.answer_error
    const results = (trace.search.response || {}).results || []
    const profileText = "profile" in trace ? formatProfile(trace.profile.response) : null
    trace.context = this.context(results)
    const areq = this.hooks.answerRequest(q, trace.context, profileText)
    const params: Record<string, unknown> = { ...(areq.params ?? {}), ...(rcfg.params ?? {}) }
    for (const dropped of rcfg.drop_params ?? []) delete params[dropped]
    const elapsed = () => Math.round((this.clock() - started) * 1000)
    let ares
    try {
      ares = await this.client(rcfg.provider).chat({
        purpose: "answer",
        model: rcfg.model,
        messages: areq.messages,
        params,
        tags,
      })
    } catch (exc) {
      if (exc instanceof CallFailed) {
        trace.answer_error = { error: exc.message, attempt_seqs: exc.seqs }
        this.writeTrace(trace, elapsed())
      }
      throw exc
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
    trace.hypothesis = this.hooks.hypothesis(q, ares.text)
    trace.status = "answered"
    trace.answered_at = this.now()
    this.writeTrace(trace, elapsed())
    return { hypothesis: trace.hypothesis, durationMs: elapsed() }
  }

  /** Copies the source run's search and answer records verbatim; only the judgement will be new. */
  adoptAnswers(): void {
    const run = this.answersRun!
    for (const pq of this.plan.questions) {
      if (existsSync(resultPath(this.dir, pq.qid))) continue
      const src = run.trace(pq.qid)
      if (!src) throw new StageError(`${pq.qid} has no trace in run '${this.answersFrom}'`)
      const failed = src.status === "failed_search" || src.judge?.label === "failed_search"
      if (!failed && !("answer" in src))
        throw new StageError(`${pq.qid} was not answered in run '${this.answersFrom}'`)
      const drop = new Set(["judge", "judge_error", "judged_at", "status"])
      const trace: Trace = Object.fromEntries(Object.entries(src).filter(([k]) => !drop.has(k)))
      trace.status = failed ? "failed_search" : "answered"
      trace.answers_from = this.answersFrom
      this.writeTrace(trace, 0)
    }
    this.log(
      `adopted ${this.plan.questions.length} recorded answers from run '${this.answersFrom}'`
    )
  }

  // ------------------------------------------------------------------------------------------ judge

  /** The benchmark's own judgement of one answered question. */
  async judge(qid: string): Promise<{ score: number; label: unknown; durationMs: number }> {
    const q = this.loaded.question(qid)
    const trace = this.readTrace(qid)
    if (!trace) throw new StageError(`${qid} has not been answered`)
    const started = this.clock()
    const elapsed = () => Math.round((this.clock() - started) * 1000)
    if (trace.status === "judged") return { ...trace.judge, durationMs: 0 }
    if (trace.status === "failed_search") {
      trace.judge = { score: 0, label: "failed_search", detail: {}, calls: [] }
      trace.status = "judged"
      this.writeTrace(trace, 0)
      return { score: 0, label: "failed_search", durationMs: 0 }
    }
    if (trace.status !== "answered")
      throw new StageError(`${qid} is not answered (status ${trace.status})`)
    const client = this.client(this.cfg.judge.provider)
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
      outcome = await this.hooks.judge(q, trace.hypothesis, chat)
    } catch (exc) {
      if (exc instanceof CallFailed) {
        trace.judge_error = { error: exc.message, attempt_seqs: exc.seqs }
        this.writeTrace(trace, elapsed())
      }
      throw exc
    }
    trace.judge = {
      score: outcome.score,
      label: outcome.label,
      detail: outcome.detail,
      calls: outcome.calls,
    }
    trace.status = "judged"
    trace.judged_at = this.now()
    this.writeTrace(trace, elapsed())
    return { score: outcome.score, label: outcome.label, durationMs: elapsed() }
  }

  // ------------------------------------------------------------------------------------------ score

  /** True once every planned question is judged */
  complete(checkpoint: RunCheckpoint): boolean {
    return this.plan.questions.every(
      (pq: any) => checkpoint.questions[pq.qid]?.phases.evaluate.status === "completed"
    )
  }

  /** The official scores, over every planned question. Throws while any of them is not judged. */
  scores(): Record<string, unknown> {
    const traces = this.plan.questions.map((pq: any) => {
      const trace = this.readTrace(pq.qid)
      if (!trace)
        throw new StageError(`${pq.qid} has no trace; the score must cover every planned question`)
      if (trace.status !== "judged")
        throw new StageError(`${pq.qid} is not judged (status ${trace.status})`)
      return trace
    })
    const rows = traces.map((t: Trace) => traceToRow(t, this.hooks.rowExtras?.bind(this.hooks)))
    const manifest = this.manifest
    const scores: Record<string, unknown> = {
      run_id: manifest.run_id,
      benchmark: this.hooks.name,
      is_subset: manifest.is_subset,
      n_questions: rows.length,
      n_failed_search_scored_zero: rows.filter((r: any) => r.status === "failed_search").length,
      n_questions_restarted: rows.filter((r: any) => r.restarts > 0).length,
      results: this.hooks.aggregate(rows),
      deviations_from_official_protocol: manifest.deviations_from_official_protocol,
      ledger: { records: this.ledger.seq, head: this.ledger.head },
      scored_at: this.now(),
    }
    const dev = new Set<string>(this.cfg.run.dev_unit_keys ?? [])
    // For a benchmark that is a single store
    const devQ = new Set<string>(this.cfg.run.dev_question_ids ?? [])
    if (dev.size || devQ.size) {
      const held = rows.filter((r: any) => !dev.has(r.unit) && !devQ.has(r.qid))
      scores.results_excluding_dev_units = {
        dev_unit_keys: [...dev].sort(),
        dev_question_ids: [...devQ].sort(),
        n_questions: held.length,
        results: this.hooks.aggregate(held),
      }
    }
    if (this.hooks.exportOfficial)
      scores.official_format_export = this.hooks.exportOfficial(this.dir, traces)
    return scores
  }
}

export function resolveProviderConfig(
  pcfg: Record<string, any>,
  env: Record<string, string | undefined>
): Record<string, any> {
  if ((pcfg.type ?? "openai_compatible") !== "openai_compatible") return pcfg
  if (
    pcfg.api_key_env === "OPENROUTER_API_KEY" &&
    !env[pcfg.api_key_env] &&
    (pcfg.model_prefix ?? "") === "openai/" &&
    env.OPENAI_API_KEY
  ) {
    const { model_prefix: _dropped, ...rest } = pcfg
    return {
      ...rest,
      base_url: "https://api.openai.com/v1",
      api_key_env: "OPENAI_API_KEY",
    }
  }
  return pcfg
}

export function resolveOpenAICompatibleConfig(
  pcfg: { type?: string; base_url?: string; api_key_env: string; model_prefix?: string },
  env: Record<string, string | undefined>
): { baseUrl: string; apiKey: string; modelPrefix: string } {
  const effective = resolveProviderConfig(pcfg, env)
  const apiKey = env[effective.api_key_env]
  if (!apiKey) throw new StageError(`environment variable ${effective.api_key_env} is not set`)
  return {
    baseUrl: effective.base_url ?? "https://api.openai.com/v1",
    apiKey,
    modelPrefix: effective.model_prefix ?? "",
  }
}
