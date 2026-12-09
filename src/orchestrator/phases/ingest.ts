import type { Provider, IngestResult } from "../../types/provider"
import type { Benchmark } from "../../types/benchmark"
import type { RunCheckpoint } from "../../types/checkpoint"
import type { UnifiedSession } from "../../types/unified"
import { CheckpointManager } from "../checkpoint"
import { logger } from "../../utils/logger"
import { ConcurrentExecutor } from "../concurrent"
import { resolveConcurrency } from "../../types/concurrency"
import type { ProtocolContext } from "../protocol"

const RATE_LIMIT_MS = 1000

export async function runIngestPhase(
  provider: Provider,
  benchmark: Benchmark,
  checkpoint: RunCheckpoint,
  checkpointManager: CheckpointManager,
  questionIds?: string[],
  protocol?: ProtocolContext | null
): Promise<void> {
  if (protocol?.ingestClosed) {
    // Ingestion is closed for good once a run is frozen, so a resumed run can pass through here safely
    logger.info("Ingest skipped: the store is frozen")
    return
  }
  const questions = benchmark.getQuestions()
  const targetQuestions = questionIds
    ? questions.filter((q) => questionIds.includes(q.questionId))
    : questions

  const pendingQuestions = targetQuestions.filter((q) => {
    const status = checkpointManager.getPhaseStatus(checkpoint, q.questionId, "ingest")
    return status !== "completed"
  })

  if (pendingQuestions.length === 0) {
    logger.info("No questions pending ingestion")
    return
  }

  // Questions sharing a container share one haystack: ingest it once, then copy the result.
  const tagOf = (questionId: string) => checkpoint.questions[questionId].containerTag
  const groups = new Map<string, string[]>()
  for (const q of pendingQuestions) {
    const tag = tagOf(q.questionId)
    groups.set(tag, [...(groups.get(tag) || []), q.questionId])
  }

  const copyIngest = (fromId: string, toIds: string[]) => {
    const from = checkpoint.questions[fromId]
    for (const id of toIds) {
      if (id === fromId) continue
      if (from.sessions) checkpointManager.updateSessions(checkpoint, id, from.sessions)
      checkpointManager.updatePhase(checkpoint, id, "ingest", {
        ...from.phases.ingest,
        completedSessions: [...from.phases.ingest.completedSessions],
      })
    }
  }

  const leads: typeof pendingQuestions = []
  for (const [tag, ids] of groups) {
    const done = Object.values(checkpoint.questions).find(
      (q) => q.containerTag === tag && q.phases.ingest.status === "completed"
    )
    if (done) {
      copyIngest(done.questionId, ids)
      continue
    }
    // Resume from the question that already ingested some sessions, so none are sent twice
    const leadId =
      ids.find((id) => checkpoint.questions[id].phases.ingest.completedSessions.length > 0) ??
      ids[0]
    leads.push(pendingQuestions.find((q) => q.questionId === leadId)!)
  }

  if (leads.length === 0) {
    logger.info("All pending questions reuse already-ingested containers")
    return
  }

  const concurrency = resolveConcurrency("ingest", checkpoint.concurrency, provider.concurrency)

  logger.info(
    `Ingesting ${leads.length} containers for ${pendingQuestions.length} questions (concurrency: ${concurrency})...`
  )

  /** One provider call per session; progress is saved after each so a retry or resume skips what was sent */
  const ingestSessions = async (
    sessions: UnifiedSession[],
    containerTag: string,
    questionId: string
  ): Promise<IngestResult> => {
    checkpointManager.updateSessions(
      checkpoint,
      questionId,
      sessions.map((s) => ({
        sessionId: s.sessionId,
        date: s.metadata?.date as string | undefined,
        messageCount: s.messages.length,
      }))
    )
    const ingest = checkpoint.questions[questionId].phases.ingest
    const completedSessions = ingest.completedSessions
    const ingestResult: IngestResult = {
      documentIds: [...(ingest.ingestResult?.documentIds || [])],
      ...(ingest.ingestResult?.taskIds && { taskIds: [...ingest.ingestResult.taskIds] }),
    }
    for (const session of sessions) {
      if (completedSessions.includes(session.sessionId)) continue

      const result = await provider.ingest([session], { containerTag })

      ingestResult.documentIds.push(...result.documentIds)
      if (result.taskIds?.length) {
        ingestResult.taskIds = [...(ingestResult.taskIds || []), ...result.taskIds]
      }

      completedSessions.push(session.sessionId)
      checkpointManager.updatePhase(checkpoint, questionId, "ingest", {
        completedSessions,
        ingestResult,
      })
    }
    return ingestResult
  }

  await ConcurrentExecutor.executePooled({
    items: leads,
    concurrency,
    rateLimitMs: RATE_LIMIT_MS,
    runId: checkpoint.runId,
    phaseName: "ingest",
    executeTask: async ({ item: question, index, total }) => {
      const containerTag = tagOf(question.questionId)

      const startTime = Date.now()
      checkpointManager.updatePhase(checkpoint, question.questionId, "ingest", {
        status: "in_progress",
        startedAt: new Date().toISOString(),
      })

      try {
        // Under a protocol the container's documents and the record of what was posted are the run's own
        const outcome = protocol
          ? {
              recordFile: await protocol.ingest(protocol.loaded.question(question.questionId).unit),
            }
          : {
              ingestResult: await ingestSessions(
                benchmark.getHaystackSessions(question.questionId),
                containerTag,
                question.questionId
              ),
            }

        const durationMs = Date.now() - startTime
        checkpointManager.updatePhase(checkpoint, question.questionId, "ingest", {
          status: "completed",
          ...outcome,
          completedAt: new Date().toISOString(),
          durationMs,
        })

        copyIngest(question.questionId, groups.get(containerTag) || [])
        logger.progress(index + 1, total, `Ingested ${containerTag} (${durationMs}ms)`)

        return { questionId: question.questionId, durationMs }
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e)
        checkpointManager.updatePhase(checkpoint, question.questionId, "ingest", {
          status: "failed",
          error,
        })
        logger.error(`Failed to ingest ${question.questionId}: ${error}`)
        throw new Error(
          `Ingest failed at ${question.questionId}: ${error}. Fix the issue and resume with the same run ID.`,
          { cause: e }
        )
      }
    },
  })

  logger.success("Ingest phase complete")
}
