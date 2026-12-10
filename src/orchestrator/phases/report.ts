import { writeFileSync, mkdirSync, existsSync } from "fs"
import { join } from "path"
import type { Benchmark } from "../../types/benchmark"
import type { RunCheckpoint } from "../../types/checkpoint"
import type {
  BenchmarkResult,
  EvaluationResult,
  LatencyStats,
  QuestionTypeStats,
  RetrievalMetrics,
  RetrievalAggregates,
  TokenMetrics,
} from "../../types/unified"
import { logger } from "../../utils/logger"
import { writeJson } from "../../protocol/files"
import { meanScore } from "../score"

const REPORTS_DIR = "./data/runs"

export function aggregateRetrievalMetrics(
  metrics: RetrievalMetrics[]
): RetrievalAggregates | undefined {
  if (metrics.length === 0) return undefined

  const sum = metrics.reduce(
    (acc, m) => ({
      hitAtK: acc.hitAtK + m.hitAtK,
      precisionAtK: acc.precisionAtK + m.precisionAtK,
      recallAtK: acc.recallAtK + m.recallAtK,
      f1AtK: acc.f1AtK + m.f1AtK,
      mrr: acc.mrr + m.mrr,
      ndcg: acc.ndcg + m.ndcg,
      k: Math.max(acc.k, m.k),
      underfilledCount: acc.underfilledCount + (m.retrievedCount < m.k ? 1 : 0),
    }),
    {
      hitAtK: 0,
      precisionAtK: 0,
      recallAtK: 0,
      f1AtK: 0,
      mrr: 0,
      ndcg: 0,
      k: 0,
      underfilledCount: 0,
    }
  )

  const n = metrics.length
  return {
    hitAtK: sum.hitAtK / n,
    precisionAtK: sum.precisionAtK / n,
    recallAtK: sum.recallAtK / n,
    f1AtK: sum.f1AtK / n,
    mrr: sum.mrr / n,
    ndcg: sum.ndcg / n,
    k: sum.k,
    underfilledCount: sum.underfilledCount,
  }
}

function calculateLatencyStats(durations: number[]): LatencyStats {
  if (durations.length === 0) {
    return { min: 0, max: 0, mean: 0, median: 0, p95: 0, p99: 0, stdDev: 0, count: 0 }
  }

  const sorted = [...durations].sort((a, b) => a - b)
  const n = sorted.length
  const sum = sorted.reduce((a, b) => a + b, 0)
  const mean = sum / n

  const variance = sorted.reduce((acc, val) => acc + Math.pow(val - mean, 2), 0) / n
  const stdDev = Math.sqrt(variance)

  return {
    min: sorted[0],
    max: sorted[n - 1],
    mean: Math.round(mean),
    median: sorted[Math.floor(n / 2)],
    p95: sorted[Math.floor(n * 0.95)] || sorted[n - 1],
    p99: sorted[Math.floor(n * 0.99)] || sorted[n - 1],
    stdDev: Math.round(stdDev),
    count: n,
  }
}

export function generateReport(benchmark: Benchmark, checkpoint: RunCheckpoint): BenchmarkResult {
  const questions = benchmark.getQuestions()
  const evaluations: EvaluationResult[] = []

  const ingestDurations: number[] = []
  const indexingDurations: number[] = []
  const searchDurations: number[] = []
  const answerDurations: number[] = []
  const evaluateDurations: number[] = []
  const totalDurations: number[] = []

  const allRetrievalMetrics: RetrievalMetrics[] = []

  const byType: Record<
    string,
    {
      total: number
      correct: number
      scores: number[]
      searchDurations: number[]
      answerDurations: number[]
      totalDurations: number[]
      retrievalMetrics: RetrievalMetrics[]
    }
  > = {}

  for (const question of questions) {
    const qCheckpoint = checkpoint.questions[question.questionId]
    if (!qCheckpoint) continue

    const evalPhase = qCheckpoint.phases.evaluate
    if (evalPhase.status !== "completed") continue

    const ingestPhase = qCheckpoint.phases.ingest
    const indexingPhase = qCheckpoint.phases.indexing
    const searchPhase = qCheckpoint.phases.search
    const answerPhase = qCheckpoint.phases.answer

    const ingestDurationMs = ingestPhase.durationMs || 0
    const indexingDurationMs = indexingPhase.durationMs || 0
    const searchDurationMs = searchPhase.durationMs || 0
    const answerDurationMs = answerPhase.durationMs || 0
    const evaluateDurationMs = evalPhase.durationMs || 0
    const totalDurationMs =
      ingestDurationMs +
      indexingDurationMs +
      searchDurationMs +
      answerDurationMs +
      evaluateDurationMs

    const retrievalMetrics = evalPhase.retrievalMetrics

    evaluations.push({
      questionId: question.questionId,
      questionType: question.questionType,
      question: question.question,
      score: evalPhase.score || 0,
      label: evalPhase.label || "incorrect",
      explanation: evalPhase.explanation || "",
      hypothesis: answerPhase.hypothesis || "",
      groundTruth: question.groundTruth,
      searchResults: searchPhase.results || [],
      searchDurationMs,
      answerDurationMs,
      totalDurationMs,
      retrievalMetrics,
    })

    if (retrievalMetrics) {
      allRetrievalMetrics.push(retrievalMetrics)
    }

    if (ingestPhase.durationMs) ingestDurations.push(ingestPhase.durationMs)
    if (indexingPhase.durationMs) indexingDurations.push(indexingPhase.durationMs)
    if (searchPhase.durationMs) searchDurations.push(searchPhase.durationMs)
    if (answerPhase.durationMs) answerDurations.push(answerPhase.durationMs)
    if (evalPhase.durationMs) evaluateDurations.push(evalPhase.durationMs)
    if (totalDurationMs > 0) totalDurations.push(totalDurationMs)

    const qType = question.questionType
    if (!byType[qType]) {
      byType[qType] = {
        total: 0,
        correct: 0,
        scores: [],
        searchDurations: [],
        answerDurations: [],
        totalDurations: [],
        retrievalMetrics: [],
      }
    }
    const typeStats = byType[qType]!
    typeStats.total++
    typeStats.scores.push(evalPhase.score || 0)
    if (evalPhase.score === 1) {
      typeStats.correct++
    }
    if (searchDurationMs) typeStats.searchDurations.push(searchDurationMs)
    if (answerDurationMs) typeStats.answerDurations.push(answerDurationMs)
    if (totalDurationMs > 0) typeStats.totalDurations.push(totalDurationMs)
    if (retrievalMetrics) typeStats.retrievalMetrics.push(retrievalMetrics)
  }

  const byQuestionType: Record<string, QuestionTypeStats> = {}
  for (const type of Object.keys(byType)) {
    const raw = byType[type]!
    byQuestionType[type] = {
      total: raw.total,
      correct: raw.correct,
      accuracy: meanScore(raw.scores),
      latency: {
        search: calculateLatencyStats(raw.searchDurations),
        answer: calculateLatencyStats(raw.answerDurations),
        total: calculateLatencyStats(raw.totalDurations),
      },
      retrieval: aggregateRetrievalMetrics(raw.retrievalMetrics),
    }
  }

  const overallRetrieval = aggregateRetrievalMetrics(allRetrievalMetrics)

  // Aggregate token metrics — only from evaluated questions (same population as quality/latency)
  let tokenMetrics: TokenMetrics | undefined
  const allPromptTokens: number[] = []
  const allBasePromptTokens: number[] = []
  const allContextTokens: number[] = []

  for (const question of questions) {
    const qCheckpoint = checkpoint.questions[question.questionId]
    if (!qCheckpoint) continue
    // Only consider questions that were evaluated (same filter as the quality/latency loop above)
    if (qCheckpoint.phases.evaluate.status !== "completed") continue
    const answerPhase = qCheckpoint.phases.answer
    if (answerPhase.promptTokens != null) allPromptTokens.push(answerPhase.promptTokens)
    if (answerPhase.basePromptTokens != null) allBasePromptTokens.push(answerPhase.basePromptTokens)
    if (answerPhase.contextTokens != null) allContextTokens.push(answerPhase.contextTokens)
  }

  if (allPromptTokens.length > 0) {
    const totalTokens = allPromptTokens.reduce((a, b) => a + b, 0)
    const totalBasePromptTokens = allBasePromptTokens.reduce((a, b) => a + b, 0)
    const totalContextTokens = allContextTokens.reduce((a, b) => a + b, 0)

    // Use the number of questions with token data as the denominator for averages.
    // This is accurate because we already filtered to evaluated questions above.
    tokenMetrics = {
      totalTokens,
      basePromptTokens: totalBasePromptTokens,
      contextTokens: totalContextTokens,
      avgTokensPerQuestion: Math.round(totalTokens / allPromptTokens.length),
      avgBasePromptTokens:
        allBasePromptTokens.length > 0
          ? Math.round(totalBasePromptTokens / allBasePromptTokens.length)
          : 0,
      avgContextTokens:
        allContextTokens.length > 0 ? Math.round(totalContextTokens / allContextTokens.length) : 0,
    }
  }

  const totalQuestions = evaluations.length
  const correctCount = evaluations.filter((e) => e.score === 1).length
  const accuracy = meanScore(evaluations.map((e) => e.score))

  const excludedTypes = benchmark.headlineExcludedTypes || []
  const headlineEvals = evaluations.filter((e) => !excludedTypes.includes(e.questionType))
  const headline =
    excludedTypes.length > 0
      ? {
          excludedTypes,
          totalQuestions: headlineEvals.length,
          correctCount: headlineEvals.filter((e) => e.score === 1).length,
          accuracy: meanScore(headlineEvals.map((e) => e.score)),
        }
      : undefined

  const searchLatencyStats = calculateLatencyStats(searchDurations)
  const qualityPct = Math.round(accuracy * 100)
  const avgLatency = searchLatencyStats.mean

  let memscore: string | undefined
  let memscoreComponents: { quality: number; latencyMs: number; contextTokens: number } | undefined
  // Only emit MemScore when token data covers all evaluated questions,
  // so quality, latency, and tokens are derived from the same population.
  if (tokenMetrics && allPromptTokens.length === totalQuestions) {
    memscoreComponents = {
      quality: qualityPct,
      latencyMs: avgLatency,
      contextTokens: tokenMetrics.avgContextTokens,
    }
    memscore = `${qualityPct}% / ${avgLatency}ms / ${tokenMetrics.avgContextTokens}tok`
  }

  const result: BenchmarkResult = {
    provider: checkpoint.provider,
    benchmark: checkpoint.benchmark,
    runId: checkpoint.runId,
    dataSourceRunId: checkpoint.dataSourceRunId,
    judge: checkpoint.judge,
    answeringModel: checkpoint.answeringModel,
    timestamp: new Date().toISOString(),
    summary: {
      totalQuestions,
      correctCount,
      accuracy,
      headline,
    },
    providerConfig: checkpoint.providerConfig,
    latency: {
      ingest: calculateLatencyStats(ingestDurations),
      indexing: calculateLatencyStats(indexingDurations),
      search: searchLatencyStats,
      answer: calculateLatencyStats(answerDurations),
      evaluate: calculateLatencyStats(evaluateDurations),
      total: calculateLatencyStats(totalDurations),
    },
    tokens: tokenMetrics,
    memscore,
    memscoreComponents,
    retrieval: overallRetrieval,
    byQuestionType,
    questionTypeRegistry: benchmark.getQuestionTypes(),
    evaluations,
  }

  return result
}

export function saveReport(
  result: BenchmarkResult,
  reportsDir = join(REPORTS_DIR, result.runId)
): string {
  if (!existsSync(reportsDir)) {
    mkdirSync(reportsDir, { recursive: true })
  }

  const reportPath = join(reportsDir, "report.json")
  // Official scores keep the spelling of their numbers (1.0, NaN), which JSON.stringify would not
  if (result.official) writeJson(reportPath, result)
  else writeFileSync(reportPath, JSON.stringify(result, null, 2))

  logger.success(`Report saved to ${reportPath}`)
  return reportPath
}

function formatLatencyRow(stats: LatencyStats): string {
  const pad = (n: number) => n.toString().padStart(7)
  return `${pad(stats.min)} ${pad(stats.max)} ${pad(stats.mean)} ${pad(stats.median)} ${pad(stats.p95)} ${pad(stats.p99)}`
}

export function printReport(result: BenchmarkResult): void {
  console.log("\n" + "=".repeat(60))
  console.log("MEMORYBENCH RESULTS")
  console.log("=".repeat(60))
  console.log(`Provider: ${result.provider}`)
  console.log(`Benchmark: ${result.benchmark}`)
  console.log(`Run ID: ${result.runId}`)
  console.log(`Data Source: ${result.dataSourceRunId}`)
  console.log(`Judge: ${result.judge}`)
  console.log(`Answering Model: ${result.answeringModel}`)
  console.log("-".repeat(60))
  console.log("\nSUMMARY:")
  console.log(`  Total Questions: ${result.summary.totalQuestions}`)
  console.log(`  Correct: ${result.summary.correctCount}`)
  console.log(
    `  Accuracy: ${(result.summary.accuracy * 100).toFixed(2)}%` +
      (result.summary.metric ? ` (official ${result.summary.metric})` : "")
  )
  const headline = result.summary.headline
  if (headline) {
    console.log(
      `  Accuracy without ${headline.excludedTypes.join(", ")}: ${(headline.accuracy * 100).toFixed(2)}% (${headline.correctCount}/${headline.totalQuestions}, comparable to published numbers)`
    )
  }

  if (result.memscore && result.tokens) {
    const qualityPct = Math.round(result.summary.accuracy * 100)
    const avgLatency = result.latency.search.mean
    console.log("")
    console.log(`  Quality:  ${qualityPct}%`)
    console.log(`  Latency:  ${avgLatency}ms (avg)`)
    console.log(
      `  Tokens:   ${result.tokens.avgContextTokens.toLocaleString()} (avg context sent to answering model)`
    )
    console.log("")
    console.log(`  MemScore: ${result.memscore}`)
  }

  console.log("-".repeat(60))
  console.log("\nLATENCY (ms):")
  console.log("                    min     max    mean  median     p95     p99")
  console.log(`  Ingest:       ${formatLatencyRow(result.latency.ingest)}`)
  console.log(`  Indexing:     ${formatLatencyRow(result.latency.indexing)}`)
  console.log(`  Search:       ${formatLatencyRow(result.latency.search)}`)
  console.log(`  Answer:       ${formatLatencyRow(result.latency.answer)}`)
  console.log(`  Evaluate:     ${formatLatencyRow(result.latency.evaluate)}`)
  console.log(`  Total:        ${formatLatencyRow(result.latency.total)}`)

  if (result.retrieval) {
    console.log("-".repeat(60))
    console.log("\nRETRIEVAL QUALITY (K=" + result.retrieval.k + "):")
    console.log(`  Hit@K:      ${(result.retrieval.hitAtK * 100).toFixed(1)}%`)
    console.log(`  Precision:  ${(result.retrieval.precisionAtK * 100).toFixed(1)}%`)
    console.log(`  Recall:     ${(result.retrieval.recallAtK * 100).toFixed(1)}%`)
    console.log(`  F1:         ${(result.retrieval.f1AtK * 100).toFixed(1)}%`)
    console.log(`  MRR:        ${result.retrieval.mrr.toFixed(3)}`)
    console.log(`  NDCG:       ${result.retrieval.ndcg.toFixed(3)}`)
    console.log(
      `  Under-filled: ${result.retrieval.underfilledCount}/${result.summary.totalQuestions} questions returned fewer results than K`
    )
  }

  console.log("-".repeat(60))
  console.log("\nBY QUESTION TYPE:")
  for (const [type, stats] of Object.entries(result.byQuestionType)) {
    const typeInfo = result.questionTypeRegistry?.[type]
    const description = typeInfo?.description ? ` (${typeInfo.description})` : ""
    console.log(`  ${type}${description}:`)
    console.log(
      `    Total: ${stats.total}, Correct: ${stats.correct}, Accuracy: ${(stats.accuracy * 100).toFixed(2)}%`
    )
    console.log(
      `    Latency: search=${stats.latency.search.median}ms, answer=${stats.latency.answer.median}ms, total=${stats.latency.total.median}ms (median)`
    )
    if (stats.retrieval) {
      console.log(
        `    Retrieval: Hit@${stats.retrieval.k}=${(stats.retrieval.hitAtK * 100).toFixed(0)}%, P=${(stats.retrieval.precisionAtK * 100).toFixed(0)}%, R=${(stats.retrieval.recallAtK * 100).toFixed(0)}%, MRR=${stats.retrieval.mrr.toFixed(2)}`
      )
    }
  }
  if (result.official) {
    console.log("-".repeat(60))
    console.log("\nOFFICIAL SCORES (the benchmark's own aggregation, over every planned question):")
    console.log(JSON.stringify(result.official.results, null, 1))
  }
  console.log("=".repeat(60) + "\n")
}
