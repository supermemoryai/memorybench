/**
 * The doubles and the normal form the parity tests share with the Python fixture generator that recorded
 * fixtures/pipeline/*.json (scripts/protocol/parity_fixtures.py in the history before the Python runner was
 * removed). Everything here is a line-by-line port of that script: a difference in it is a difference in the test,
 * not in the runner.
 *
 * The orchestrator searches every question before it answers any; the Python runner searched and answered one
 * question at a time. The records are the same and their order is not, so the fixtures were recorded with the
 * positions in the ledger left out (`seq`, `ledger_seq` and the like) and the ledger records sorted. Whether each
 * trace cites the right ledger records is what `verifyRun` checks, and its result is part of every fixture.
 */

import { createHash } from "crypto"
import { readdirSync, readFileSync, statSync } from "fs"
import { join, relative, sep } from "path"
import {
  pyDict,
  pyItems,
  pyJsonDumps,
  pyJsonLoads,
  pyLen,
  pyRound,
  pySlice,
  pyStr,
  pyStrip,
} from "../pycompat"
import { FakeLLM, FakeSupermemory, type FakeSupermemoryOptions } from "./fakes"

export const FIXTURES = join(import.meta.dir, "fixtures")
const SPEC = JSON.parse(readFileSync(join(FIXTURES, "responder.json"), "utf8"))

/** Keys whose values belong to the runtime, not to the protocol (see the generator) */
const VOLATILE = new Set([
  "ts",
  "prev",
  "hash",
  "head",
  "ledger_head",
  "latency_ms",
  "headers",
  "code",
  "python",
  "runtime",
  "platform",
  ...["seq", "ledger_seq", "attempt_seqs", "ready_seq", "reported_seq", "delete_seq"],
  "reported_failed_seq",
])
const LONG = 400
const TEXT_HASH = /\b[0-9a-f]{64}\b/g
const TEXT_FLOAT = /(?<![A-Za-z0-9_.])(-?[0-9]+)\.0(?![A-Za-z0-9_.])/g
const TEXT_CODE = /(<summary>Code version<\/summary><pre>)[\s\S]*?(<\/pre>)/g
const TEXT_SEQ = /ledger record [0-9[\], ]+/g
/** A re-check command quotes a path only where the checkout's location needs it; the fixture must not depend on that */
const QUOTED_PATH = /'(<(?:RUNS|REPO)>[^']*)'/g

export const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex")

const truthy = (v: unknown): boolean =>
  !(
    v === null ||
    v === undefined ||
    v === false ||
    v === 0 ||
    v === "" ||
    (Array.isArray(v) && !v.length)
  )

/** Integral numbers as ints, machine paths as unquoted placeholders, long strings as their digest, runtime keys dropped. */
export function normalize(value: unknown, roots: [string, string][]): unknown {
  if (value === null || typeof value === "boolean") return value
  if (typeof value === "number") return Object.is(value, -0) ? 0 : value
  if (typeof value === "string") {
    let s = value
    for (const [path, name] of roots) if (s.includes(path)) s = s.replaceAll(path, name)
    s = s.replace(QUOTED_PATH, "$1")
    return pyLen(s) <= LONG ? s : `<sha256:${sha(s).slice(0, 16)} len:${pyLen(s)}>`
  }
  if (Array.isArray(value)) return value.map((v) => normalize(v, roots))
  return pyDict(
    pyItems(value as Record<string, unknown>)
      .filter(([k]) => !VOLATILE.has(k))
      .map(([k, v]) => [k, normalize(v, roots)])
  )
}

export const canonical = (value: unknown): string =>
  pyJsonDumps(value, { sortKeys: true, ensureAscii: false, separators: [",", ":"] })

export const digest = (value: unknown): string => sha(canonical(value)).slice(0, 16)

/** Every dict key path in the order the dict holds them: what `digest`, which sorts keys, does not see. */
export function keyOrder(value: unknown, path = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => keyOrder(v, `${path}[${i}]`))
  if (value === null || typeof value !== "object") return []
  return pyItems(value as Record<string, unknown>).flatMap(([k, v]) => [
    `${path}/${k}`,
    ...keyOrder(v, `${path}/${k}`),
  ])
}

/** A clock that only moves when the run sleeps. */
export class VirtualTime {
  t: number
  constructor(start: number) {
    this.t = start
  }
  time = (): number => this.t
  sleep = async (seconds: number): Promise<void> => {
    this.t += Math.max(0, seconds)
  }
}

const hex8 = (text: string): number => parseInt(sha(text).slice(0, 8), 16)
/** `h >> n` for the 32-bit values used here, without JavaScript's signed 32-bit shift */
const shr = (h: number, n: number): number => Math.floor(h / 2 ** n)

/** FakeSupermemory whose search also returns memories, event dates, related memories and document summaries. */
export class ParitySupermemory extends FakeSupermemory {
  constructor(opts: FakeSupermemoryOptions) {
    super(opts)
  }

  protected override search(ns: string, body: any): Record<string, unknown> {
    const scored = this.scored(ns, body.query)
    const top = scored.slice(0, body.limit ?? 10)
    const relatedOn = Boolean((body.include || {}).related)
    const results = top.map(({ sim, cid, text, meta, docId }, i) => {
      const h = hex8(cid)
      const r: Record<string, any> = {
        id: cid,
        similarity: pyRound(Math.min(sim, 1), 4),
        metadata: { ...meta },
      }
      if (h % 3 === 0) r.chunk = text
      else {
        r.memory = text + (h % 5 === 0 ? " " : "")
        r.isInference = h % 7 === 0
        r.isLatest = h % 11 !== 0
      }
      if (h % 4 === 1) {
        const day = pySlice(truthy(meta.sessionDateISO) ? pyStr(meta.sessionDateISO) : "", 0, 10)
        const choices = [
          [day],
          day,
          ["2023-01-01", "2023-01-02", "2023-01-03"],
          ["2023-05-01", "bad", "2023-05-01"],
          null,
          ["2023-02-10", "2023-01-09"],
          ["2023-03-01", "2023-03-02", "2023-03-04"],
        ]
        r.metadata.temporalContext = {
          documentDate: day,
          eventDate: choices[shr(h, 4) % choices.length],
        }
      }
      const included: Record<string, any> = {}
      if (relatedOn && h % 4 !== 3) {
        const next = scored.slice(i + 1, i + 8).map((s) => s.text)
        const others = next.length ? next : [text]
        const groups: Record<string, any> = {}
        ;["parents", "children", "siblings"].forEach((group, g) => {
          const items: any[] = []
          for (let k = 0; k < shr(h, g * 3) % 7; k++) {
            const relation = ["updates", "extends", "derives", "other"][shr(h, k + g) % 4]
            const memory = k === 2 ? text : k === 4 ? "" : others[(k + g) % others.length]
            const item: Record<string, any> = { memory, relation, metadata: { ...meta } }
            if (k % 2) item.isLatest = false
            items.push(item)
          }
          if (items.length || g === 1) groups[group] = items
        })
        included.related = groups
      }
      if (h % 6 === 2)
        included.document = {
          id: docId,
          summary: `  Summary of\n  ${docId}  `,
          metadata: { ...meta },
        }
      if (Object.keys(included).length) r.included = included
      return r
    })
    return { results, searchTime: 1 }
  }
}

/**
 * Deterministic replies: the request's model and last message pick a template from responder.json, and `{line}`
 * is filled with one non-blank line of that message.
 */
export function responder(family: string, readerModel: string | null): (body: any) => string {
  return (body) => {
    const model: string = body.model
    const msgs: any[] = body.messages ?? []
    let last = msgs.length ? msgs[msgs.length - 1].content : ""
    if (typeof last !== "string") last = canonical(last)
    const pick = hex8(model + "\n" + last)
    const role =
      readerModel && (model === readerModel || model.endsWith("/" + readerModel))
        ? "reader"
        : "judge"
    const options: string[] = SPEC[family][role]
    const text = options[pick % options.length]
    const lines = (last as string).split("\n").filter((line) => pyStrip(line))
    const line = lines.length ? pyStrip(lines[shr(pick, 8) % lines.length]) : ""
    return text.split("{line}").join(line)
  }
}

export function parityLLM(family: string, readerModel: string | null): FakeLLM {
  return new FakeLLM(responder(family, readerModel))
}

function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else out.push(p)
  }
  return out
}

export interface RecordedRun {
  files: Record<string, string>
  ledger: string[]
  files_order: Record<string, string>
  ledger_order: string[]
  scores: unknown
  full: { files: Record<string, unknown>; ledger: unknown[] }
}

/**
 * A file of the orchestrator's run directory under the name the Python runner gave the same record, and the key
 * of the file that record is under: a question's trace was `questions/<id>.json`, the official scores
 * `scores.json`. The orchestrator's checkpoint has no counterpart.
 */
function recordedAs(rel: string): [string, string | null] | null {
  if (rel === "checkpoint.json") return null
  if (rel === "report.json") return ["scores.json", "official"]
  if (rel.startsWith("results/")) return [`questions/${rel.slice("results/".length)}`, "trace"]
  return [rel, null]
}

/** Digests of every ledger record and every record file of a run directory, in the generator's normal form. */
export function recordRun(runDir: string, roots: [string, string][]): RecordedRun {
  const out: RecordedRun = {
    files: {},
    ledger: [],
    files_order: {},
    ledger_order: [],
    scores: null,
    full: { files: {}, ledger: [] },
  }
  for (const line of readFileSync(join(runDir, "ledger.jsonl"), "utf8").split("\n")) {
    if (!line) continue
    const rec = normalize(pyJsonLoads(line), roots)
    out.ledger.push(digest(rec))
    out.ledger_order.push(digest(keyOrder(rec)))
    out.full.ledger.push(rec)
  }
  out.ledger.sort()
  out.ledger_order.sort()
  for (const path of walk(runDir).sort()) {
    const own = relative(runDir, path).split(sep).join("/")
    if (own === "ledger.jsonl") continue
    const named = recordedAs(own)
    if (!named) continue
    const [rel, key] = named
    let text = readFileSync(path, "utf8")
    if (path.endsWith(".json")) {
      const parsed: any = pyJsonLoads(text)
      const record = key ? parsed[key] : parsed
      // A run stopped before it was scored has a report with no official scores, as it had no scores.json
      if (record === undefined) continue
      const value = normalize(record, roots)
      out.files[rel] = digest(value)
      out.files_order[rel] = digest(keyOrder(value))
      out.full.files[rel] = value
      if (rel === "scores.json") out.scores = value
    } else {
      for (const [p, name] of roots) text = text.split(p).join(name)
      text = text
        .replace(TEXT_CODE, "$1$2")
        .replace(TEXT_HASH, "<sha256>")
        .replace(TEXT_FLOAT, "$1")
        .replace(TEXT_SEQ, "ledger record ")
      out.files[rel] = sha(text).slice(0, 16)
      out.full.files[rel] = text
    }
  }
  return out
}
