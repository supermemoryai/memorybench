/**
 * A benchmark's protocol hooks by the name a run's settings give it in [run].benchmark, for code that works from
 * a run's manifest (verifying, reporting) rather than from a loaded benchmark.
 */

import { createBenchmark } from "../benchmarks"
import { PROTOCOL_BENCHMARKS } from "../orchestrator/settings"
import type { BenchmarkProtocol } from "../types/protocol"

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
