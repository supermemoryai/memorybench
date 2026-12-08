import type { Benchmark, BenchmarkConfig, QuestionFilter } from "../../types/benchmark"
import type { UnifiedQuestion, UnifiedSession, QuestionTypeRegistry } from "../../types/unified"
import type { BenchmarkProtocol } from "../../types/protocol"
import { ProtocolView } from "../protocol-view"
import { AtmBenchProtocol } from "./protocol"

/**
 * ATM-Bench (arXiv 2603.01990). It exists only under its authors' protocol: one archive of emails, images and
 * videos shared by every question, and their per-type scorers (exact match, Jaccard, LLM judge). Any provider
 * can be run on it.
 */
export class AtmBenchBenchmark implements Benchmark {
  name = "atmbench"
  searchLimit = 30
  loaded: ProtocolView | null = null

  async load(config?: BenchmarkConfig): Promise<void> {
    const selection = config?.protocol ?? { settings: config?.benchmarkSettings ?? {} }
    this.loaded = new ProtocolView(this.protocol(selection.settings), selection)
  }

  private view(): ProtocolView {
    if (!this.loaded) throw new Error("ATM-Bench is not loaded")
    return this.loaded
  }

  getQuestions(filter?: QuestionFilter): UnifiedQuestion[] {
    return this.view().getQuestions(filter)
  }

  getHaystackSessions(questionId: string): UnifiedSession[] {
    return this.view().getHaystackSessions(questionId)
  }

  getGroundTruth(questionId: string): string {
    return this.view().getGroundTruth(questionId)
  }

  getContainerKey(questionId: string): string {
    return this.view().getContainerKey(questionId)
  }

  getQuestionTypes(): QuestionTypeRegistry {
    return this.loaded?.getQuestionTypes() ?? {}
  }

  protocol(settings: Record<string, unknown>): BenchmarkProtocol {
    return new AtmBenchProtocol(settings)
  }
}

export default AtmBenchBenchmark
