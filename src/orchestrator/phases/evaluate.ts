import type { Judge } from "../../types/judge"
import type { Benchmark } from "../../types/benchmark"
import type { RunCheckpoint } from "../../types/checkpoint"
import type { Provider } from "../../types/provider"
import { CheckpointManager } from "../checkpoint"
import { logger } from "../../utils/logger"
import { ConcurrentExecutor } from "../concurrent"
import { resolveConcurrency } from "../../types/concurrency"
import { calculateRetrievalMetrics } from "./retrieval-eval"
import type { ProtocolContext } from "../protocol"

export async function runEvaluatePhase(
  judge: Judge | null,
  benchmark: Benchmark,
  checkpoint: RunCheckpoint,
  checkpointManager: CheckpointManager,
  questionIds?: string[],
  provider?: Provider,
  protocol?: ProtocolContext | null
): Promise<void> {
  const questions = benchmark.getQuestions()
  const targetQuestions = questionIds
    ? questions.filter((q) => questionIds.includes(q.questionId))
    : questions

  const pendingQuestions = targetQuestions.filter((q) => {
    const status = checkpointManager.getPhaseStatus(checkpoint, q.questionId, "evaluate")
    const answerStatus = checkpointManager.getPhaseStatus(checkpoint, q.questionId, "answer")
    const hypothesis = checkpoint.questions[q.questionId]?.phases.answer.hypothesis
    // Under a protocol an empty answer is judged like any other
    return (
      status !== "completed" &&
      answerStatus === "completed" &&
      (protocol ? hypothesis !== undefined : hypothesis)
    )
  })

  if (pendingQuestions.length === 0) {
    logger.info("No questions pending evaluation")
    return
  }

  const concurrency = resolveConcurrency("evaluate", checkpoint.concurrency, provider?.concurrency)

  logger.info(
    `Evaluating ${pendingQuestions.length} questions with ${judge?.name ?? "the benchmark's own judge"} (concurrency: ${concurrency})...`
  )

  await ConcurrentExecutor.execute(
    pendingQuestions,
    concurrency,
    checkpoint.runId,
    "evaluate",
    async ({ item: question, index, total }) => {
      const hypothesis = checkpoint.questions[question.questionId].phases.answer.hypothesis!

      const startTime = Date.now()
      checkpointManager.beginPhase(checkpoint, question.questionId, "evaluate")

      try {
        if (protocol || !judge) {
          // The authors' judge and metric; its calls go into the question's trace
          const judged = await protocol!.judge(question.questionId)
          const label = judged.score === 1 ? "correct" : "incorrect"
          checkpointManager.updatePhase(checkpoint, question.questionId, "evaluate", {
            status: "completed",
            score: judged.score,
            label,
            explanation: typeof judged.label === "string" ? judged.label : "",
            completedAt: new Date().toISOString(),
            durationMs: judged.durationMs,
          })
          logger.progress(index + 1, total, `Evaluated ${question.questionId}: ${judged.score}`)
          return { questionId: question.questionId, durationMs: judged.durationMs, label }
        }

        const searchResults = checkpoint.questions[question.questionId].phases.search.results || []

        const [result, retrievalMetrics] = await Promise.all([
          judge.evaluate({
            question: question.question,
            questionType: question.questionType,
            groundTruth: question.groundTruth,
            hypothesis,
            isAbstention: question.isAbstention,
            providerPrompts: provider?.prompts,
            promptOverride: benchmark.buildJudgePrompt?.({ question, hypothesis }),
          }),
          calculateRetrievalMetrics(
            judge.getModel(),
            question.question,
            question.groundTruth,
            searchResults
          ),
        ])

        const durationMs = Date.now() - startTime
        checkpointManager.updatePhase(checkpoint, question.questionId, "evaluate", {
          status: "completed",
          score: result.score,
          label: result.label,
          explanation: result.explanation,
          retrievalMetrics,
          completedAt: new Date().toISOString(),
          durationMs,
        })

        const retrievalInfo = retrievalMetrics
          ? ` | Hit@${retrievalMetrics.k}=${retrievalMetrics.hitAtK}, MRR=${retrievalMetrics.mrr.toFixed(2)}`
          : ""
        logger.progress(
          index + 1,
          total,
          `Evaluated ${question.questionId}: ${result.label}${retrievalInfo} (${durationMs}ms)`
        )

        return { questionId: question.questionId, durationMs, label: result.label }
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e)
        checkpointManager.updatePhase(checkpoint, question.questionId, "evaluate", {
          status: "failed",
          error,
        })
        logger.error(`Failed to evaluate ${question.questionId}: ${error}`)
        throw new Error(
          `Evaluate failed at ${question.questionId}: ${error}. Fix the issue and resume with the same run ID.`,
          { cause: e }
        )
      }
    }
  )

  logger.success("Evaluate phase complete")
}
