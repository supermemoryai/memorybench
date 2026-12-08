import type { UnifiedQuestion, UnifiedSession, QuestionTypeRegistry } from "./unified"
import type { BenchmarkProtocol } from "./protocol"

export interface BenchmarkJudgeInput {
  question: UnifiedQuestion
  hypothesis: string
}

export interface BenchmarkConfig {
  dataPath?: string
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
   * Opt-in: this benchmark under its authors' own protocol (official data release, judge, scoring and
   * aggregation), used by `run --config <toml>`. `settings` is the config's [benchmark] table.
   */
  protocol?(settings: Record<string, unknown>): BenchmarkProtocol
}

export type BenchmarkName = "locomo" | "longmemeval" | "convomem" | "beam" | "atmbench"
