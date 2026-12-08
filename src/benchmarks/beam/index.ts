import type { Benchmark } from "../../types/benchmark"
import type { UnifiedQuestion, UnifiedSession, QuestionTypeRegistry } from "../../types/unified"
import type { BenchmarkProtocol } from "../../types/protocol"
import { BeamProtocol } from "./protocol"

/**
 * BEAM (arXiv 2510.27246) runs only under its authors' protocol: their rubric judge and per-tier aggregation
 * have no equivalent in the standard pipeline. Use `run --config src/benchmarks/beam/configs/<file>.toml`.
 */
export class BeamBenchmark implements Benchmark {
  name = "beam"

  private unsupported(): never {
    throw new Error(
      "BEAM runs only under its published protocol: pass --config src/benchmarks/beam/configs/<file>.toml"
    )
  }

  async load(): Promise<void> {
    this.unsupported()
  }

  getQuestions(): UnifiedQuestion[] {
    this.unsupported()
  }

  getHaystackSessions(): UnifiedSession[] {
    this.unsupported()
  }

  getGroundTruth(): string {
    this.unsupported()
  }

  getQuestionTypes(): QuestionTypeRegistry {
    return {}
  }

  protocol(settings: Record<string, unknown>): BenchmarkProtocol {
    return new BeamProtocol(settings)
  }
}

export default BeamBenchmark
