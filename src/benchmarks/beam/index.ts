import type { Benchmark, BenchmarkConfig, QuestionFilter } from "../../types/benchmark"
import type { UnifiedQuestion, UnifiedSession, QuestionTypeRegistry } from "../../types/unified"
import type { BenchmarkProtocol } from "../../types/protocol"
import { ProtocolView } from "../protocol-view"
import { BeamProtocol } from "./protocol"

/**
 * BEAM (arXiv 2510.27246). It exists only under its authors' protocol: their probing questions, rubric judge and
 * per-ability aggregation. Any provider can be run on it; one tier per run (default 100K, set in the run's
 * [benchmark] table).
 */
export class BeamBenchmark implements Benchmark {
  name = "beam"
  searchLimit = 30
  loaded: ProtocolView | null = null

  async load(config?: BenchmarkConfig): Promise<void> {
    const selection = config?.protocol ?? { settings: config?.benchmarkSettings ?? {} }
    this.loaded = new ProtocolView(this.protocol(selection.settings), selection)
  }

  private view(): ProtocolView {
    if (!this.loaded) throw new Error("BEAM is not loaded")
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
    return new BeamProtocol({ tier: "100K", ...settings })
  }
}

export default BeamBenchmark
