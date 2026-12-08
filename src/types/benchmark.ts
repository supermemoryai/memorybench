import type { UnifiedQuestion, UnifiedSession, QuestionTypeRegistry } from "./unified"
import type { BenchmarkProtocol, LoadedProtocol, ProtocolSelection } from "./protocol"

export interface BenchmarkJudgeInput {
  question: UnifiedQuestion
  hypothesis: string
}

export interface BenchmarkConfig {
  dataPath?: string
  /** Opt-in: load the benchmark as its authors' protocol defines it; the standard methods then serve that form */
  protocol?: ProtocolSelection
  /** [benchmark] settings when a benchmark that exists only under its protocol is loaded without a settings file */
  benchmarkSettings?: Record<string, unknown>
}

export interface QuestionFilter {
  /** Filter by raw question type ids (benchmark-specific) */
  questionTypes?: string[]
  limit?: number
  offset?: number
}

export interface Benchmark {
  name: string
  load(config?: BenchmarkConfig): Promise<void>
  getQuestions(filter?: QuestionFilter): UnifiedQuestion[]
  getHaystackSessions(questionId: string): UnifiedSession[]
  getGroundTruth(questionId: string): string
  getQuestionTypes(): QuestionTypeRegistry
  /** Questions with the same key share one haystack and one container (default: one per question) */
  getContainerKey?(questionId: string): string
  /** Question types left out of the comparable headline score (still reported per type) */
  headlineExcludedTypes?: string[]
  /** Results requested per search (default 10) */
  searchLimit?: number
  /** Standard answer prompt for this benchmark; takes priority over provider prompts so runs stay comparable */
  buildAnswerPrompt?(question: UnifiedQuestion, context: string): string
  /** Standard judge prompt for this benchmark; takes priority over provider and default judge prompts */
  buildJudgePrompt?(input: BenchmarkJudgeInput): string
  /**
   * Opt-in: this benchmark under its authors' own protocol (official data release, reader prompt, judge, scoring
   * and aggregation). `settings` is the [benchmark] table of a run's settings.
   */
  protocol?(settings: Record<string, unknown>): BenchmarkProtocol
  /**
   * The protocol form `load` was asked for. While it is set, the orchestrator asks the protocol's hooks for the
   * reader request, the judgement and the scores instead of using its default prompts and judge. A benchmark
   * that exists only under its protocol always sets it.
   */
  loaded?: LoadedProtocol | null
}

export type BenchmarkName = "locomo" | "longmemeval" | "convomem" | "beam" | "atmbench"
