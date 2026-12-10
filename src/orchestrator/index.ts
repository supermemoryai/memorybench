import type { ProviderName } from "../types/provider"
import type { BenchmarkName } from "../types/benchmark"
import type { JudgeName } from "../types/judge"
import type { RunCheckpoint, SamplingConfig } from "../types/checkpoint"
import type { ConcurrencyConfig } from "../types/concurrency"
import { createProvider } from "../providers"
import { createBenchmark } from "../benchmarks"
import { createJudge } from "../judges"
import { CheckpointManager } from "./checkpoint"
import { getProviderConfig, getJudgeConfig } from "../utils/config"
import { resolveModel } from "../utils/models"
import { logger } from "../utils/logger"
import { runIngestPhase } from "./phases/ingest"
import { runIndexingPhase } from "./phases/indexing"
import { runSearchPhase } from "./phases/search"
import { runAnswerPhase } from "./phases/answer"
import { runEvaluatePhase } from "./phases/evaluate"
import { generateReport, saveReport, printReport } from "./phases/report"
import { ProtocolContext, type ProtocolRuntime } from "./protocol"
import { commandLineSettings, selectionOf } from "./settings"
import { type Config, manifestPath, readJson, resultPath } from "../protocol/files"
import { existsSync } from "fs"

// A dataset failure can precede replacement of a saved run. Callers must leave it intact.
export class BenchmarkLoadError extends Error {}

export interface OrchestratorOptions {
  provider: ProviderName
  benchmark: BenchmarkName
  judgeModel: string
  runId: string
  answeringModel?: string
  limit?: number
  sampling?: SamplingConfig
  concurrency?: ConcurrencyConfig
  force?: boolean
  questionIds?: string[]
  phases?: ("ingest" | "indexing" | "search" | "answer" | "evaluate" | "report")[]
  providerConfig?: Record<string, unknown>
  /**
   * A run settings file (`--preset`, `--config`): the benchmark runs under its authors' protocol, with the
   * models, search and ingest settings the file names. A continued run uses the settings it recorded.
   */
  settings?: Config
  /** [benchmark] settings for a benchmark that exists only under its protocol, when no settings file is given */
  benchmarkSettings?: Record<string, unknown>
  /** Tests only: the environment, clock and network of a run under a protocol */
  runtime?: ProtocolRuntime
}

function selectQuestionsBySampling(
  allQuestions: { questionId: string; questionType: string }[],
  sampling: SamplingConfig
): string[] {
  if (sampling.mode === "full") {
    return allQuestions.map((q) => q.questionId)
  }

  if (sampling.mode === "limit" && sampling.limit) {
    return allQuestions.slice(0, sampling.limit).map((q) => q.questionId)
  }

  if (sampling.mode === "sample" && sampling.perCategory) {
    const byType: Record<string, { questionId: string; questionType: string }[]> = {}
    for (const q of allQuestions) {
      if (!byType[q.questionType]) byType[q.questionType] = []
      byType[q.questionType].push(q)
    }

    const selected: string[] = []
    for (const questions of Object.values(byType)) {
      if (sampling.sampleType === "random") {
        const shuffled = [...questions].sort(() => Math.random() - 0.5)
        selected.push(...shuffled.slice(0, sampling.perCategory).map((q) => q.questionId))
      } else {
        selected.push(...questions.slice(0, sampling.perCategory).map((q) => q.questionId))
      }
    }
    return selected
  }

  return allQuestions.map((q) => q.questionId)
}

export class Orchestrator {
  private checkpointManager: CheckpointManager

  constructor(runsDir?: string) {
    this.checkpointManager = new CheckpointManager(runsDir)
  }

  async run(options: OrchestratorOptions): Promise<void> {
    const {
      provider: providerName,
      benchmark: benchmarkName,
      judgeModel,
      runId,
      answeringModel = "gpt-4o",
      limit,
      sampling,
      concurrency,
      force = false,
      questionIds,
      phases = ["ingest", "indexing", "search", "answer", "evaluate", "report"],
    } = options

    logger.info(`Starting MemoryBench run: ${providerName} + ${benchmarkName}`)
    logger.info(`Run ID: ${runId}`)
    logger.info(`Judge: ${judgeModel}, Answering Model: ${answeringModel}`)
    logger.info(`Force: ${force}, Phases: ${phases?.join(", ") || "all"}`)
    if (sampling) {
      logger.info(`Sampling config received: ${JSON.stringify(sampling)}`)
      if (sampling.mode === "sample") {
        logger.info(
          `Sampling: ${sampling.perCategory} per category (${sampling.sampleType || "consecutive"})`
        )
      } else if (sampling.mode === "limit") {
        logger.info(`Limit: ${sampling.limit} questions`)
      } else {
        logger.info(`Selection: full (all questions)`)
      }
    } else if (limit) {
      logger.info(`Limit: ${limit} questions`)
    } else {
      logger.info(`No sampling or limit provided`)
    }

    const benchmark = createBenchmark(benchmarkName)
    const replacing = force && this.checkpointManager.exists(runId)
    const runDir = this.checkpointManager.getRunPath(runId)
    // A forced replacement starts with its own settings, even while the old run still exists.
    const recorded: Config | undefined =
      !replacing && existsSync(manifestPath(runDir))
        ? readJson(manifestPath(runDir)).config
        : undefined
    const given = options.settings ?? recorded
    const loadDataset = async () => {
      if (given) await benchmark.load({ protocol: selectionOf(given) })
      else
        await benchmark.load(
          options.benchmarkSettings ? { benchmarkSettings: options.benchmarkSettings } : undefined
        )
    }
    if (replacing) {
      // A failed download must leave the previous checkpoint and report usable.
      try {
        await loadDataset()
      } catch (cause) {
        throw new BenchmarkLoadError(`Failed to load ${benchmarkName}: ${cause}`, { cause })
      }
      this.checkpointManager.delete(runId)
      logger.info("Cleared existing checkpoint (--force)")
    }

    let checkpoint: RunCheckpoint
    let effectiveLimit: number | undefined
    let targetQuestionIds: string[] | undefined
    const isNewRun = !this.checkpointManager.exists(runId)

    if (isNewRun) {
      checkpoint = this.checkpointManager.create(
        runId,
        providerName,
        benchmarkName,
        judgeModel,
        answeringModel,
        {
          limit,
          sampling,
          targetQuestionIds: questionIds,
          concurrency,
          status: "initializing",
          providerConfig: options.providerConfig,
        }
      )
      logger.info("Created checkpoint (initializing)")
    } else {
      const saved = this.checkpointManager.load(runId)
      if (!saved) throw new Error(`Cannot load existing checkpoint for run ${runId}`)
      checkpoint = saved
    }

    // A new run under a protocol that cannot be set up (a missing key, a missing pinned file, a store that is
    // not there) leaves nothing behind: its empty checkpoint would be continued as a run with no questions
    const abandon = async (exc: unknown): Promise<never> => {
      if (isNewRun) {
        await this.checkpointManager.flush(runId)
        this.checkpointManager.delete(runId)
      }
      throw exc
    }

    const retrySetup =
      benchmarkName === "convomem" &&
      (checkpoint.status === "initializing" || checkpoint.status === "failed") &&
      Object.keys(checkpoint.questions).length === 0
    if (!replacing) {
      try {
        await loadDataset()
      } catch (cause) {
        if (benchmarkName !== "convomem") return abandon(cause)
        if (retrySetup) {
          this.checkpointManager.updateStatus(checkpoint, "failed")
          await this.checkpointManager.flush(runId)
        }
        throw new BenchmarkLoadError(`Failed to load ${benchmarkName}: ${cause}`, { cause })
      }
    }
    const allQuestions = benchmark.getQuestions()

    // The benchmark's protocol form is loaded: because the run has settings, or because it has no other form
    const provider = createProvider(providerName)
    const loaded = benchmark.loaded ?? null
    let protocol: ProtocolContext | null = null
    try {
      if (loaded) {
        const settings =
          given ??
          commandLineSettings(runId, loaded.hooks.name, answeringModel, options.benchmarkSettings)
        protocol = new ProtocolContext(runDir, settings, loaded, provider, options.runtime)
      }
    } catch (exc) {
      await abandon(exc)
    }

    if (!isNewRun && !retrySetup) {
      effectiveLimit = checkpoint.limit
      targetQuestionIds = checkpoint.targetQuestionIds

      // Under a protocol the plan fixes the questions: a full run continues with all of them, started or not
      if (!targetQuestionIds && !protocol) {
        const startedQuestions = Object.values(checkpoint.questions)
          .filter((q) => Object.values(q.phases).some((p) => p.status !== "pending"))
          .map((q) => q.questionId)

        if (startedQuestions.length > 0) {
          const pendingQuestions = Object.values(checkpoint.questions)
            .filter((q) => Object.values(q.phases).every((p) => p.status === "pending"))
            .map((q) => q.questionId)

          if (limit) {
            const remainingSlots = limit - startedQuestions.length
            targetQuestionIds = [
              ...startedQuestions,
              ...pendingQuestions.slice(0, Math.max(0, remainingSlots)),
            ]
            effectiveLimit = limit
            logger.warn(
              `Old checkpoint detected. Using CLI limit (${limit}) to determine target questions.`
            )
          } else {
            targetQuestionIds = startedQuestions
            logger.warn(
              `Old checkpoint without stored limit. Only processing ${startedQuestions.length} already-started questions.`
            )
          }

          checkpoint.limit = effectiveLimit
          checkpoint.targetQuestionIds = targetQuestionIds
          this.checkpointManager.save(checkpoint)
        } else {
          if (limit) {
            const limitedQuestions = allQuestions.slice(0, limit).map((q) => q.questionId)
            targetQuestionIds = limitedQuestions
            effectiveLimit = limit
            checkpoint.limit = limit
            checkpoint.targetQuestionIds = targetQuestionIds
            this.checkpointManager.save(checkpoint)
            logger.warn(
              `Old checkpoint with no progress. Applying limit (${limit}) to first ${limit} questions.`
            )
          }
        }
      }

      const summary = this.checkpointManager.getSummary(checkpoint)
      const targetCount = targetQuestionIds?.length || summary.total

      const inProgressQuestions = Object.values(checkpoint.questions)
        .filter((q) => Object.values(q.phases).some((p) => p.status === "in_progress"))
        .map((q) => q.questionId)

      logger.info(
        `Resuming from checkpoint: ${summary.ingested}/${targetCount} ingested, ${summary.evaluated}/${targetCount} evaluated`
      )
      if (inProgressQuestions.length > 0) {
        logger.info(`In-progress questions: ${inProgressQuestions.join(", ")}`)
      }

      protocol?.open(targetQuestionIds, Boolean(options.settings))
      this.checkpointManager.updateStatus(checkpoint, "running")
    } else {
      effectiveLimit = checkpoint.limit
      const questionIds = checkpoint.targetQuestionIds
      const sampling = checkpoint.sampling

      if (questionIds && questionIds.length > 0) {
        logger.info(`Using explicit questionIds: ${questionIds.length} questions`)
        targetQuestionIds = questionIds
      } else if (sampling) {
        logger.info(`Using sampling mode: ${sampling.mode}`)
        targetQuestionIds = selectQuestionsBySampling(allQuestions, sampling)
        logger.info(
          `Sampling selected ${targetQuestionIds.length} questions from ${allQuestions.length} total`
        )
      } else if (effectiveLimit) {
        logger.info(`Using limit: ${effectiveLimit}`)
        targetQuestionIds = allQuestions.slice(0, effectiveLimit).map((q) => q.questionId)
      } else {
        logger.info(`No sampling/limit specified, using all ${allQuestions.length} questions`)
      }

      checkpoint.targetQuestionIds = targetQuestionIds
      checkpoint.limit = effectiveLimit

      const questionsToInit = targetQuestionIds
        ? allQuestions.filter((q) => targetQuestionIds!.includes(q.questionId))
        : allQuestions

      if (protocol) {
        // Fixed before anything is ingested: the plan and the manifest, and the container of every unit
        try {
          protocol.open(targetQuestionIds, true)
        } catch (exc) {
          await abandon(exc)
        }
        checkpoint.dataSourceRunId = protocol.storeRunId
        checkpoint.judge = String(protocol.cfg.benchmark?.judge_model_override ?? "official")
        checkpoint.answeringModel = protocol.cfg.reader.model
        // Workers per phase come from the settings file; without one, from the provider as for any run
        checkpoint.concurrency = concurrency ?? (given ? protocol.concurrency() : undefined)
      }

      for (const q of questionsToInit) {
        const containerKey = benchmark.getContainerKey?.(q.questionId) ?? q.questionId
        const containerTag = protocol
          ? protocol.containerTag(loaded!.question(q.questionId).unit)
          : `${containerKey}-${checkpoint.dataSourceRunId}`
        this.checkpointManager.initQuestion(checkpoint, q.questionId, containerTag, {
          question: q.question,
          groundTruth: q.groundTruth,
          questionType: q.questionType,
          questionDate: q.metadata?.questionDate as string | undefined,
        })
      }

      if (protocol) this.adoptRecorded(checkpoint, protocol)

      this.checkpointManager.updateStatus(checkpoint, "running")
    }

    if (checkpoint.providerConfig) {
      logger.info(`Provider config: ${JSON.stringify(checkpoint.providerConfig)}`)
    }
    // A document store is opened with the run's own settings; the provider itself is then not used
    if (!protocol?.store) {
      await provider.initialize({
        ...getProviderConfig(providerName),
        ...checkpoint.providerConfig,
      })
    }

    if (phases.includes("ingest")) {
      await runIngestPhase(
        provider,
        benchmark,
        checkpoint,
        this.checkpointManager,
        targetQuestionIds,
        protocol
      )
    }

    if (phases.includes("indexing")) {
      await runIndexingPhase(
        provider,
        checkpoint,
        this.checkpointManager,
        targetQuestionIds,
        protocol
      )
      // Every container is processed: ingestion is closed before the first question is asked
      await protocol?.freeze()
    }

    if (phases.includes("search")) {
      await runSearchPhase(
        provider,
        benchmark,
        checkpoint,
        this.checkpointManager,
        targetQuestionIds,
        protocol
      )
    }

    if (phases.includes("answer")) {
      await runAnswerPhase(
        benchmark,
        checkpoint,
        this.checkpointManager,
        targetQuestionIds,
        provider,
        protocol
      )
    }

    if (phases.includes("evaluate")) {
      // A benchmark under its protocol is judged by its authors' judge, not by the run's judge model
      let judge = null
      if (!protocol) {
        const judgeName = resolveModel(judgeModel).provider as JudgeName
        judge = createJudge(judgeName)
        const judgeConfig = getJudgeConfig(judgeName)
        judgeConfig.model = judgeModel
        await judge.initialize(judgeConfig)
      }
      await runEvaluatePhase(
        judge,
        benchmark,
        checkpoint,
        this.checkpointManager,
        targetQuestionIds,
        provider,
        protocol
      )
    }

    if (phases.includes("report")) {
      const report = generateReport(benchmark, checkpoint)
      // Official scores are over every planned question; until all are judged the report has none
      if (protocol?.complete(checkpoint)) {
        report.official = protocol.scores()
        // The run's score, wherever one number is shown, is the headline of the authors' aggregation
        const results = report.official.results as Record<string, unknown>
        const metric = String(results.headline)
        if (typeof results[metric] === "number") {
          checkpoint.official = { metric, value: results[metric] }
          report.summary.accuracy = results[metric]
          report.summary.metric = metric
          this.checkpointManager.save(checkpoint)
        }
      } else if (protocol)
        logger.warn("No official scores yet: not every planned question is judged")
      saveReport(report, runDir)
      if (!logger.silent) printReport(report)
    }

    // Flush all pending checkpoint saves before marking as complete
    await this.checkpointManager.flush(checkpoint.runId)
    this.checkpointManager.updateStatus(checkpoint, "completed")
    logger.success("Run complete!")
  }

  /**
   * A run that asks its questions against another run's store starts with its documents ingested; one that
   * judges another run's answers again also starts with every question searched and answered.
   */
  private adoptRecorded(checkpoint: RunCheckpoint, protocol: ProtocolContext): void {
    if (!protocol.ingestFrom) return
    const at = new Date().toISOString()
    const adopted = { status: "completed" as const, completedAt: at, durationMs: 0 }
    if (protocol.answersFrom) protocol.adoptAnswers()
    for (const q of Object.values(checkpoint.questions)) {
      q.phases.ingest = { ...adopted, completedSessions: [] }
      q.phases.indexing = { ...adopted }
      if (!protocol.answersFrom) continue
      const trace = protocol.readTrace(q.questionId)!
      q.phases.search = {
        ...adopted,
        resultFile: resultPath(protocol.dir, q.questionId),
        resultCount: trace.search?.n_results ?? 0,
      }
      q.phases.answer = { ...adopted, hypothesis: trace.hypothesis ?? "" }
    }
    this.checkpointManager.save(checkpoint)
  }

  async ingest(
    options: Omit<OrchestratorOptions, "judgeModel" | "phases"> & { judgeModel?: string }
  ): Promise<void> {
    await this.run({
      ...options,
      judgeModel: options.judgeModel || "gpt-4o",
      phases: ["ingest", "indexing"],
    })
  }

  async search(
    options: Omit<OrchestratorOptions, "judgeModel" | "phases"> & { judgeModel?: string }
  ): Promise<void> {
    await this.run({ ...options, judgeModel: options.judgeModel || "gpt-4o", phases: ["search"] })
  }

  async evaluate(options: OrchestratorOptions): Promise<void> {
    await this.run({ ...options, phases: ["answer", "evaluate", "report"] })
  }

  async testQuestion(options: OrchestratorOptions & { questionId: string }): Promise<void> {
    await this.run({
      ...options,
      questionIds: [options.questionId],
      phases: ["search", "answer", "evaluate", "report"],
    })
  }

  getStatus(runId: string): void {
    const checkpoint = this.checkpointManager.load(runId)
    if (!checkpoint) {
      logger.error(`No run found: ${runId}`)
      return
    }

    const summary = this.checkpointManager.getSummary(checkpoint)
    console.log("\n" + "=".repeat(50))
    console.log(`Run: ${runId}`)
    console.log(`Provider: ${checkpoint.provider}`)
    console.log(`Benchmark: ${checkpoint.benchmark}`)
    console.log("=".repeat(50))
    console.log(`Total Questions: ${summary.total}`)
    console.log(`Ingested: ${summary.ingested}`)
    console.log(`Indexed: ${summary.indexed}`)
    console.log(`Searched: ${summary.searched}`)
    console.log(`Answered: ${summary.answered}`)
    console.log(`Evaluated: ${summary.evaluated}`)
    console.log("=".repeat(50) + "\n")
  }
}

export const orchestrator = new Orchestrator()
export { CheckpointManager } from "./checkpoint"
