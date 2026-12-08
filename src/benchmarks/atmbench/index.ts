import type { Benchmark } from "../../types/benchmark"
import type { UnifiedQuestion, UnifiedSession, QuestionTypeRegistry } from "../../types/unified"
import type { BenchmarkProtocol } from "../../types/protocol"
import { AtmBenchProtocol } from "./protocol"

/**
 * ATM-Bench (arXiv 2603.01990) runs only under its authors' protocol: its per-type scorers (exact match,
 * Jaccard, LLM judge) and retrieval diagnostics have no equivalent in the standard pipeline. Use
 * `run --config src/benchmarks/atmbench/configs/<file>.toml`.
 */
export class AtmBenchBenchmark implements Benchmark {
  name = "atmbench"

  private unsupported(): never {
    throw new Error(
      "ATM-Bench runs only under its published protocol: pass --config src/benchmarks/atmbench/configs/<file>.toml"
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
    return new AtmBenchProtocol(settings)
  }
}

export default AtmBenchBenchmark
