/**
 * The score of a run, as the report, the run list, comparisons and the leaderboard show it.
 *
 * A question scores 1 or 0 under the default judges, and anything in between under a benchmark's own metric (a
 * rubric, an F1). So the score of a set of questions is the mean of their scores, not the share scored exactly
 * 1; for 0/1 scores the two are the same number. Once a run under a benchmark's protocol is fully judged, its
 * score is the headline of the authors' own aggregation.
 */

import type { RunCheckpoint } from "../types/checkpoint"

/** Mean of the scores; a missing or non-finite score counts as 0, and no scores give 0 */
export function meanScore(scores: (number | null | undefined)[]): number {
  if (scores.length === 0) return 0
  const sum = scores.reduce<number>((acc, s) => acc + (Number.isFinite(s) ? (s as number) : 0), 0)
  return sum / scores.length
}

/** The run's official headline score if it has one, else the mean score of the questions evaluated so far */
export function runScore(checkpoint: RunCheckpoint): number | null {
  if (checkpoint.official) return checkpoint.official.value
  const evaluated = Object.values(checkpoint.questions).filter(
    (q) => q.phases?.evaluate?.status === "completed"
  )
  return evaluated.length > 0 ? meanScore(evaluated.map((q) => q.phases.evaluate.score)) : null
}
