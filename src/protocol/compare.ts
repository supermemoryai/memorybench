/**
 * Two finished protocol runs, question by question: each run's mean score over the questions both scored, how
 * many questions changed in each direction, and the questions that changed. With `judge_runs > 1` a question's
 * score is the mean over its judge runs.
 */

import { readdirSync } from "fs"
import { basename, join } from "path"
import { readJson } from "./pipeline"
import { pyEqual, pyFormatFixed, pySplit, pyStr, pySum } from "./pycompat"

function load(runDir: string): Map<string, any> {
  const out = new Map<string, any>()
  for (const name of readdirSync(join(runDir, "questions")).sort()) {
    if (!name.endsWith(".json")) continue
    const t = readJson(join(runDir, "questions", name))
    if (t.status === "judged" && t.judge.label !== "excluded") out.set(t.qid, t)
  }
  return out
}

const signed = (x: number, n: number): string => (x < 0 ? "" : "+") + pyFormatFixed(x, n)
const mean = (xs: number[]): number => pySum(xs) / xs.length
const resultIds = (t: any): unknown[] =>
  ((t.search.response || {}).results || []).map((r: any) => r.id ?? null)
const tail = (text: unknown, n: number): string =>
  Array.from(pySplit(pyStr(text ?? "")).join(" "))
    .slice(-n)
    .join("")

/** The comparison as printed lines, or null when the runs share no scored question. */
export function compareRuns(dirA: string, dirB: string, show = 8): string[] | null {
  const [a, b] = [load(dirA), load(dirB)]
  const common = [...a.keys()].filter((q) => b.has(q))
  if (!common.length) return null
  const score = (run: Map<string, any>, q: string): number => run.get(q).judge.score
  const [meanA, meanB] = [a, b].map((run) => mean(common.map((q) => score(run, q))))
  const up = common.filter((q) => score(b, q) > score(a, q) + 1e-9)
  const down = common.filter((q) => score(b, q) < score(a, q) - 1e-9)
  const sameAnswer = common.filter(
    (q) => (a.get(q).hypothesis ?? null) === (b.get(q).hypothesis ?? null)
  )
  const sameResults = common.filter((q) => pyEqual(resultIds(a.get(q)), resultIds(b.get(q))))
  const lines = [
    `A = ${basename(dirA)}   B = ${basename(dirB)}   questions compared: ${common.length}`,
    `mean score   A ${pyFormatFixed(meanA, 4)}   B ${pyFormatFixed(meanB, 4)}   difference ${signed(meanB - meanA, 4)}`,
    `questions scoring higher in B: ${up.length}   lower in B: ${down.length}   unchanged: ${common.length - up.length - down.length}`,
    `identical search results (same ids, same order): ${sameResults.length}   identical answer text: ${sameAnswer.length}`,
  ]
  const byType = new Map<string, number[]>()
  for (const q of common) {
    const qtype: string = a.get(q).qtype
    byType.set(qtype, [...(byType.get(qtype) ?? []), score(b, q) - score(a, q)])
  }
  for (const [qtype, diffs] of [...byType].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) {
    lines.push(
      `   ${qtype.padEnd(28)} n=${String(diffs.length).padStart(3)}  mean change ${signed(mean(diffs), 3)}`
    )
  }
  for (const [label, qids] of [
    ["higher in B", up],
    ["lower in B", down],
  ] as const) {
    for (const q of qids.slice(0, show)) {
      const [ta, tb] = [a.get(q), b.get(q)]
      lines.push(
        `\n[${label}] ${q} (${ta.qtype})  A ${pyFormatFixed(ta.judge.score, 2)} -> B ${pyFormatFixed(tb.judge.score, 2)}`,
        `   Q: ${Array.from(ta.question as string)
          .slice(0, 140)
          .join("")}`,
        `   A: ${tail(ta.hypothesis, 160)}`,
        `   B: ${tail(tb.hypothesis, 160)}`
      )
    }
  }
  return lines
}
