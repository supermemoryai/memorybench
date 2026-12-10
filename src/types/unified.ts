export interface QuestionTypeInfo {
  id: string
  alias: string
  description: string
}

export type QuestionTypeRegistry = Record<string, QuestionTypeInfo>

export interface UnifiedMessage {
  role: "user" | "assistant"
  content: string
  timestamp?: string
  speaker?: string
}

export interface UnifiedSession {
  sessionId: string
  messages: UnifiedMessage[]
  metadata?: Record<string, unknown>
}

export interface UnifiedQuestion {
  questionId: string
  question: string
  questionType: string
  groundTruth: string
  haystackSessionIds: string[]
  /**
   * True when the question is unanswerable from the conversation and the system is
   * expected to abstain. Benchmarks that encode abstention outside of `questionType`
   * (LongMemEval marks it with an `_abs` question id suffix) must set this so the
   * judge uses the abstention rubric instead of exact-answer matching.
   */
  isAbstention?: boolean
  metadata?: Record<string, unknown>
}

export type SearchResult = unknown

export interface RetrievalMetrics {
  hitAtK: number
  precisionAtK: number
  recallAtK: number
  f1AtK: number
  mrr: number
  ndcg: number
  k: number
  relevantRetrieved: number
  totalRelevant: number
}

export interface RetrievalAggregates {
  hitAtK: number
  precisionAtK: number
  recallAtK: number
  f1AtK: number
  mrr: number
  ndcg: number
  k: number
}

export interface EvaluationResult {
  questionId: string
  questionType: string
  question: string
  score: number
  label: "correct" | "incorrect"
  explanation: string
  hypothesis: string
  groundTruth: string
  searchResults: SearchResult[]
  searchDurationMs: number
  answerDurationMs: number
  totalDurationMs: number
  retrievalMetrics?: RetrievalMetrics
}

export interface LatencyStats {
  min: number
  max: number
  mean: number
  median: number
  p95: number
  p99: number
  stdDev: number
  count: number
}

export interface QuestionTypeStats {
  total: number
  correct: number
  accuracy: number
  latency: {
    search: LatencyStats
    answer: LatencyStats
    total: LatencyStats
  }
  retrieval?: RetrievalAggregates
}

export interface TokenMetrics {
  totalTokens: number
  basePromptTokens: number
  contextTokens: number
  avgTokensPerQuestion: number
  avgBasePromptTokens: number
  avgContextTokens: number
}

export interface BenchmarkResult {
  provider: string
  benchmark: string
  runId: string
  dataSourceRunId: string
  judge: string
  answeringModel: string
  timestamp: string
  summary: {
    totalQuestions: number
    /** Questions scored exactly 1 */
    correctCount: number
    /** The run's score: the mean question score, or the official headline named by `metric` */
    accuracy: number
    /** Runs under a benchmark's protocol: the official headline metric that `accuracy` holds */
    metric?: string
    /** Score without the benchmark's excluded types, comparable to published numbers */
    headline?: {
      excludedTypes: string[]
      totalQuestions: number
      correctCount: number
      accuracy: number
    }
  }
  providerConfig?: Record<string, unknown>
  latency: {
    ingest: LatencyStats
    indexing: LatencyStats
    search: LatencyStats
    answer: LatencyStats
    evaluate: LatencyStats
    total: LatencyStats
  }
  tokens?: TokenMetrics
  memscore?: string
  memscoreComponents?: { quality: number; latencyMs: number; contextTokens: number }
  retrieval?: RetrievalAggregates
  byQuestionType: Record<string, QuestionTypeStats>
  questionTypeRegistry?: QuestionTypeRegistry
  evaluations: EvaluationResult[]
  /**
   * Runs under a benchmark's protocol: the scores as the authors' aggregation computes them over every planned
   * question, with the run's deviations and the ledger position they were computed at. `summary.accuracy` is
   * their headline.
   */
  official?: Record<string, unknown>
}
