import type { Benchmark, BenchmarkName } from "../types/benchmark"
import { LoCoMoBenchmark } from "./locomo"
import { LongMemEvalBenchmark } from "./longmemeval"
import { ConvoMemBenchmark } from "./convomem"
import { AtmBenchBenchmark } from "./atmbench"
import { BeamBenchmark } from "./beam"

type ProtocolOnlyBenchmarkName = "beam" | "atmbench"
type StandardBenchmarkName = Exclude<BenchmarkName, ProtocolOnlyBenchmarkName>

const benchmarks: Record<StandardBenchmarkName, new () => Benchmark> = {
  locomo: LoCoMoBenchmark,
  longmemeval: LongMemEvalBenchmark,
  convomem: ConvoMemBenchmark,
}

/** Benchmarks that run only under their published protocol (`run --config`); not listed for the standard pipeline */
const protocolOnly: Record<ProtocolOnlyBenchmarkName, new () => Benchmark> = {
  beam: BeamBenchmark,
  atmbench: AtmBenchBenchmark,
}

export function createBenchmark(name: BenchmarkName): Benchmark {
  const BenchmarkClass =
    benchmarks[name as StandardBenchmarkName] ?? protocolOnly[name as ProtocolOnlyBenchmarkName]
  if (!BenchmarkClass) {
    throw new Error(`Unknown benchmark: ${name}. Available: ${Object.keys(benchmarks).join(", ")}`)
  }
  return new BenchmarkClass()
}

export function getAvailableBenchmarks(): BenchmarkName[] {
  return Object.keys(benchmarks) as BenchmarkName[]
}

export function isProtocolOnlyBenchmark(name: string): boolean {
  return name in protocolOnly
}

export {
  LoCoMoBenchmark,
  LongMemEvalBenchmark,
  ConvoMemBenchmark,
  BeamBenchmark,
  AtmBenchBenchmark,
}
