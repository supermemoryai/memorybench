/**
 * The files of a run under a benchmark's protocol, and where a run directory keeps them.
 *
 * A run directory is the orchestrator's. Beside `checkpoint.json` a run under a protocol keeps `manifest.json`,
 * `plan.json`, `ingest/<container>.json`, `freeze.json`, `official/` and `ledger.jsonl`; each question's trace is
 * in its `results/<question>.json` and the official scores are in `report.json`. Runs recorded by the Python
 * runner that preceded this code keep a trace per file under `questions/` and the scores in `scores.json`;
 * `openRun` reads either, so a recorded run can be verified, reported on, and reused as a store or as answers.
 *
 * These files are written as Python's json module writes them: a number keeps the spelling it had (1.0 is not
 * 1), and NaN is written as NaN. Read them with `readJson`, not JSON.parse.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "fs"
import { dirname, join } from "path"
import type { ScoreRow, Trace } from "../types/protocol"
import { pyJsonDumps, pyJsonLoads } from "./pycompat"

/** A run settings file, as parsed from TOML */
export type Config = Record<string, any>

/** A run under a protocol cannot go on: a rule of the protocol would be broken, or a service did not deliver */
export class StageError extends Error {
  override name = "StageError"
}

/** Written as Python's json.dumps(obj, ensure_ascii=False, indent=1), atomically. */
export function writeJson(path: string, obj: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, pyJsonDumps(obj, { ensureAscii: false, indent: 1 }), "utf8")
  renameSync(tmp, path)
}

export function readJson(path: string): any {
  return pyJsonLoads(readFileSync(path, "utf8"))
}

/** A container key or question id as a file name. The one definition used for writing, verifying and reporting. */
export function safeName(name: string): string {
  let out = ""
  for (const c of name) out += /^[\p{L}\p{N}]$/u.test(c) || "-_.".includes(c) ? c : "_"
  return out
}

/** The per-question record handed to a benchmark's `aggregate`. Built the same way when scoring and verifying. */
export function traceToRow(
  trace: Trace,
  rowExtras?: (t: Trace) => Record<string, unknown>
): ScoreRow {
  const judge = trace.judge
  const row: ScoreRow = {
    qid: trace.qid,
    unit: trace.unit,
    qtype: trace.qtype,
    score: judge.score,
    label: judge.label,
    detail: judge.detail ?? {},
    meta: trace.meta ?? {},
    status: judge.label === "failed_search" ? "failed_search" : "ok",
    restarts: trace.restarts ?? 0,
  }
  if (rowExtras) Object.assign(row, rowExtras(trace))
  return row
}

export interface RunFiles {
  readonly dir: string
  readonly ledgerPath: string
  /** Settings, their hash, the plan's hash, provenance and deviations; fixed when the run is created */
  manifest(): any | null
  /** Every container's documents (id, date, length, sha256) and the question list; fixed before ingestion */
  plan(): any | null
  /** The ledger position after which nothing was ingested and before which nothing was asked */
  freeze(): any | null
  /** What was posted to one container, and when each document was reported processed */
  ingest(containerKey: string): any | null
  trace(qid: string): Trace | null
  traces(): Trace[]
  /** The official scores, with the ledger position they were computed at */
  scores(): any | null
}

const jsonOrNull = (path: string): any | null => (existsSync(path) ? readJson(path) : null)

const jsonFiles = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".json"))
        .sort()
        .map((f) => join(dir, f))
    : []

export const checkpointPath = (dir: string): string => join(dir, "checkpoint.json")
export const manifestPath = (dir: string): string => join(dir, "manifest.json")
export const freezePath = (dir: string): string => join(dir, "freeze.json")
export const planPath = (dir: string): string => join(dir, "plan.json")
export const ingestPath = (dir: string, containerKey: string): string =>
  join(dir, "ingest", `${safeName(containerKey)}.json`)
export const resultPath = (dir: string, qid: string): string =>
  join(dir, "results", `${safeName(qid)}.json`)
export const reportPath = (dir: string): string => join(dir, "report.json")

/** A run directory written by the orchestrator */
function orchestratorRun(dir: string): RunFiles {
  return {
    ...recordedRun(dir),
    trace: (qid) => jsonOrNull(resultPath(dir, qid))?.trace ?? null,
    traces: () =>
      jsonFiles(join(dir, "results"))
        .map((p) => readJson(p).trace)
        .filter(Boolean),
    scores: () => jsonOrNull(reportPath(dir))?.official ?? null,
  }
}

/** A run directory recorded by the Python runner */
function recordedRun(dir: string): RunFiles {
  return {
    dir,
    ledgerPath: join(dir, "ledger.jsonl"),
    manifest: () => jsonOrNull(manifestPath(dir)),
    plan: () => jsonOrNull(planPath(dir)),
    freeze: () => jsonOrNull(freezePath(dir)),
    ingest: (key) => jsonOrNull(ingestPath(dir, key)),
    trace: (qid) => jsonOrNull(join(dir, "questions", `${safeName(qid)}.json`)),
    traces: () => jsonFiles(join(dir, "questions")).map(readJson),
    scores: () => jsonOrNull(join(dir, "scores.json")),
  }
}

export function openRun(dir: string): RunFiles {
  return existsSync(checkpointPath(dir)) ? orchestratorRun(dir) : recordedRun(dir)
}
