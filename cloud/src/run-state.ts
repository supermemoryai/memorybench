import type { StoredRunRecord } from "./types.ts"

export function artifactPrefix(runId: string, generation?: string): string {
  return generation ? `reruns/${runId}/${generation}/` : `runs/${runId}/`
}

export function nextGeneration(force: boolean | undefined, existing?: StoredRunRecord | null) {
  return force ? crypto.randomUUID() : existing?.generation
}

// A long run can survive routine container recycling. Repeated crashes at the same
// checkpoint get only five launches, including the first, regardless of the total budget.
export function recoveryExhausted(record: StoredRunRecord): boolean {
  return (
    record.attempts >= record.maxRetries || record.attempts - (record.lastProgressAttempt ?? 0) >= 5
  )
}
