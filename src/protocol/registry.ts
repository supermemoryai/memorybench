/**
 * The benchmarks that run under a published protocol, by the name a run config gives in [run].benchmark. Each is
 * the memorybench benchmark of the same data; its `protocol()` builds the protocol hooks from the config's
 * [benchmark] table, and its folder's PROTOCOL.md documents what the official protocol fixes and leaves free.
 */

import { createBenchmark } from "../benchmarks"
import type { BenchmarkName } from "../types/benchmark"
import type { BenchmarkProtocol } from "../types/protocol"

export const PROTOCOL_BENCHMARKS: Record<string, BenchmarkName> = {
  longmemeval_s: "longmemeval",
  locomo: "locomo",
  beam: "beam",
  atm_bench: "atmbench",
}

/** The protocol factory for a config's [run].benchmark. */
export function protocolFactory(
  name: string
): (settings: Record<string, unknown>) => BenchmarkProtocol {
  const key = PROTOCOL_BENCHMARKS[name]
  if (!key) {
    const known = Object.keys(PROTOCOL_BENCHMARKS).sort()
    throw new Error(
      `unknown benchmark '${name}'; known: [${known.map((k) => `'${k}'`).join(", ")}]`
    )
  }
  const benchmark = createBenchmark(key)
  if (!benchmark.protocol) throw new Error(`benchmark '${key}' has no published protocol`)
  return (settings) => benchmark.protocol!(settings)
}
