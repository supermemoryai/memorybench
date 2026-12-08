/**
 * Runs recorded runs again through the orchestrator, with the network replaced by the run's own ledger. Set RUNS
 * to a directory of run directories, as for replay.test.ts; a run also needs its ledger.jsonl, and the run it
 * names in ingest_from or answers_from beside it. RUNS_ONLY=<regex> picks run ids; REPLAY_DUMP=<dir> writes both
 * forms of every file that differs.
 *
 * A question or re-judging run: every request is answered with the response recorded for the same method, URL,
 * body and reference date. The new ledger must hold the recorded records and no others, and the manifest, plan,
 * traces, official exports and scores must equal the recorded files. Clock values, sequence numbers, HTTP
 * header values (not the names of the headers sent to Supermemory) and machine paths are left out of both sides.
 * Three things changed after the runs were made and are set aside: the wording of the manifest's provenance notes
 * (its pinned commits and hashes are compared), the notes beside a run's re-check commands, and the name of BEAM's
 * export files (`-smevals.json`, now `-memorybench.json`).
 *
 * The recorded runs were written by the Python runner; the orchestrator keeps the same records in its own run
 * directory. A recorded trace `questions/<id>.json` is compared with the trace in `results/<id>.json`, and
 * `scores.json` with the official scores in `report.json`. The orchestrator's `checkpoint.json` has no recorded
 * counterpart.
 *
 * A run that ingested its own store is created and ingested again: each post is answered from the ledger and
 * each status request with "done". The plan must equal the recorded one and each namespace must receive the
 * recorded documents in the recorded order. Status polling follows the clock and is not compared.
 */

import { describe, expect, test } from "bun:test"
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "fs"
import { tmpdir } from "os"
import { join, relative, sep } from "path"
import { Orchestrator } from "../../orchestrator"
import { runScore } from "../../orchestrator/score"
import { PROTOCOL_BENCHMARKS } from "../../orchestrator/settings"
import { logger } from "../../utils/logger"
import type { Config } from "../files"
import { canonical, jsonText, pyJsonLoads } from "../pycompat"
import type { Fetch } from "../transport"
import { sha, VirtualTime } from "./parity"

logger.setLevel("silent")

const RUNS = process.env.RUNS
const ONLY = process.env.RUNS_ONLY ? new RegExp(process.env.RUNS_ONLY) : null
const REFERENCE_DATE = "x-supermemory-reference-date"

/** Clock values, positions in a ledger, HTTP headers and the runtime: not what a run asked or scored */
const VOLATILE = new Set([
  ...["seq", "ts", "prev", "hash", "head", "latency_ms", "headers"],
  ...["ledger", "ledger_seq", "ledger_head", "attempt_seqs", "ready_seq", "reported_seq"],
  ...["created_at", "started_at", "answered_at", "judged_at", "scored_at", "posted_at", "ready_at"],
  ...["code", "python", "runtime", "platform"],
])

const read = (path: string): any => pyJsonLoads(readFileSync(path, "utf8"))

function runDirs(root: string): string[] {
  return readdirSync(root)
    .sort()
    .filter((name) => !ONLY || ONLY.test(name))
    .map((name) => join(root, name))
    .filter(
      (dir) => existsSync(join(dir, "manifest.json")) && existsSync(join(dir, "ledger.jsonl"))
    )
}

/** The lines of a ledger of any size, one at a time */
function* lines(path: string): Generator<string> {
  const fd = openSync(path, "r")
  const chunk = Buffer.alloc(1 << 24)
  let rest = Buffer.alloc(0)
  try {
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null)
      if (!n) break
      let data = Buffer.concat([rest, chunk.subarray(0, n)])
      for (let nl = data.indexOf(10); nl >= 0; nl = data.indexOf(10)) {
        yield data.subarray(0, nl).toString("utf8")
        data = data.subarray(nl + 1)
      }
      rest = Buffer.from(data)
    }
    if (rest.length) yield rest.toString("utf8")
  } finally {
    closeSync(fd)
  }
}

const header = (headers: unknown, name: string): string => {
  for (const [k, v] of Object.entries((headers ?? {}) as Record<string, string>))
    if (k.toLowerCase() === name) return v
  return ""
}

const requestKey = (method: string, url: string, body: unknown, referenceDate: string): string =>
  sha(`${method} ${url}\n${canonical(body ?? null)}\n${referenceDate}`)

/** A recorded directory's paths, and this checkout's, as placeholders; BEAM's export files by their current name */
function paths(text: string, runId: string): string {
  const id = runId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return text
    .replace(/results-smevals\.json/g, "results-memorybench.json")
    .replace(/\/[^\s'"]*?\/cache\/(?=[a-z0-9_]+\/[0-9a-f]{40}(?![0-9a-f]))/g, "<CACHE>/")
    .replace(new RegExp(`/[^\\s'"]*?/${id}/`, "g"), "<RUN>/")
}

function comparable(value: unknown, runId: string): unknown {
  if (typeof value === "string") return paths(value, runId)
  if (Array.isArray(value)) return value.map((v) => comparable(v, runId))
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k]) => !VOLATILE.has(k))
      .map(([k, v]) => [k, comparable(k === "official_format_export" ? withoutNotes(v) : v, runId)])
  )
}

const withoutNotes = (exported: unknown): unknown =>
  Object.fromEntries(Object.entries(exported ?? {}).filter(([k]) => !k.endsWith("note")))

/** A manifest with its provenance reduced to the pins: every commit and sha256, by where it stands */
function manifestForm(manifest: any, runId: string): unknown {
  const pins: [string, unknown][] = []
  const walk = (v: unknown, path: string) => {
    if (v === null || typeof v !== "object") return
    for (const [k, x] of Object.entries(v)) {
      if (k === "commit" || k === "sha256") pins.push([`${path}/${k}`, x])
      else walk(x, `${path}/${k}`)
    }
  }
  walk(manifest.provenance, "")
  return comparable({ ...manifest, provenance: pins }, runId)
}

function files(dir: string, base = dir): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    const rel = relative(base, path).split(sep).join("/")
    if (rel === "ledger.jsonl" || rel === "report") return []
    return statSync(path).isDirectory() ? files(path, base) : [rel]
  })
}

/** Where the orchestrator keeps what a recorded run has in the file `rel`, and under which key of that file */
function located(rel: string): [string, string | null] {
  const trace = /^questions\/(.+)$/.exec(rel)
  if (trace) return [`results/${trace[1]}`, "trace"]
  if (rel === "scores.json") return ["report.json", "official"]
  return [rel.replace(/results-smevals\.json$/, "results-memorybench.json"), null]
}

/** The orchestrator's files under the names a recorded run gives them; its checkpoint has no recorded counterpart */
function recordedNames(dir: string): string[] {
  return files(dir)
    .filter((rel) => rel !== "checkpoint.json")
    .map((rel) => (rel === "report.json" ? "scores.json" : rel.replace(/^results\//, "questions/")))
}

/** A file, or the part of it under `key`, in the form two runs of the same protocol must share */
function fileForm(path: string, runId: string, key: string | null = null): string {
  const text = readFileSync(path, "utf8")
  if (path.endsWith(`${sep}manifest.json`)) return canonical(manifestForm(pyJsonLoads(text), runId))
  if (path.endsWith(".json")) {
    const value: any = pyJsonLoads(text)
    return canonical(comparable(key ? value[key] : value, runId))
  }
  return paths(text, runId)
}

/** A recorded file's path as the current code names it */
const currentName = (rel: string): string =>
  rel.replace(/results-smevals\.json$/, "results-memorybench.json")

function sameFile(recorded: string, ours: string, rel: string, runId: string): boolean {
  const [where, key] = located(rel)
  if (!existsSync(join(ours, where))) return false
  const want = fileForm(join(recorded, rel), runId)
  const got = fileForm(join(ours, where), runId, key)
  if (want !== got && process.env.REPLAY_DUMP) {
    const base = join(process.env.REPLAY_DUMP, runId, rel.replaceAll("/", "__"))
    mkdirSync(join(process.env.REPLAY_DUMP, runId), { recursive: true })
    writeFileSync(`${base}.recorded`, want)
    writeFileSync(`${base}.replayed`, got)
  }
  return want === got
}

/** A recorded run directory under another parent: its entries linked, so nothing can be written into it */
function shadow(recorded: string, root: string): void {
  const dir = join(root, recorded.split(sep).pop()!)
  if (existsSync(dir)) return
  mkdirSync(dir)
  for (const name of readdirSync(recorded)) symlinkSync(join(recorded, name), join(dir, name))
}

/** The config a run started from. A re-judging config may omit [reader]; its manifest shows the one it took over. */
function startingConfig(manifest: any): Config {
  const cfg: Config = structuredClone(manifest.config)
  if (manifest.answers && sha(canonical(cfg)) !== manifest.config_sha256) delete cfg.reader
  return cfg
}

function keysOf(cfg: Config): Record<string, string> {
  const env: Record<string, string> = {}
  const walk = (v: unknown) => {
    if (v === null || typeof v !== "object") return
    for (const [k, x] of Object.entries(v)) {
      if (k === "api_key_env" && typeof x === "string") env[x] = "replay"
      else walk(x)
    }
  }
  walk(cfg)
  return env
}

function respond(rec: any): Response {
  if (rec.error !== null) {
    const [name, ...message] = String(rec.error).split(": ")
    throw Object.assign(new Error(message.join(": ")), { name })
  }
  const body = rec.response.body
  const text =
    body === null ? null : "_non_json_text" in Object(body) ? body._non_json_text : jsonText(body)
  return new Response(text, { status: rec.response.status, headers: rec.response.headers ?? {} })
}

/** A ledger record without its volatile parts. Header values are dropped, but not which headers Supermemory was sent. */
function recordDigest(rec: any, runId: string): string {
  const sent =
    rec.kind === "supermemory"
      ? Object.keys(rec.request.headers ?? {})
          .map((k) => k.toLowerCase())
          .sort()
      : null
  return sha(canonical(comparable({ ...rec, supermemory_headers: sent }, runId)))
}

async function replayQuestions(dir: string, manifest: any, root: string) {
  const runId: string = manifest.run_id
  const recorded = new Map<string, any[]>()
  const recordedDigests: string[] = []
  for (const line of lines(join(dir, "ledger.jsonl"))) {
    if (!line.trim()) continue
    const rec: any = pyJsonLoads(line)
    const { method, url, headers, body } = rec.request
    const key = requestKey(method, url, body, header(headers, REFERENCE_DATE))
    recorded.set(key, [...(recorded.get(key) ?? []), rec])
    recordedDigests.push(recordDigest(rec, runId))
  }
  const unknown: string[] = []
  const fetch: Fetch = async (url, init) => {
    const body = typeof init.body === "string" ? pyJsonLoads(init.body) : null
    const method = init.method ?? "GET"
    const rec = recorded
      .get(requestKey(method, url, body, header(init.headers, REFERENCE_DATE)))
      ?.shift()
    if (!rec) {
      unknown.push(`${method} ${url}`)
      return new Response("{}", { status: 400 })
    }
    return respond(rec)
  }

  const cfg = startingConfig(manifest)
  const vt = new VirtualTime(1_800_000_000)
  const out = join(root, runId)
  await new Orchestrator(root).run({
    provider: "supermemory",
    benchmark: PROTOCOL_BENCHMARKS[cfg.run.benchmark],
    judgeModel: "official",
    runId,
    settings: cfg,
    runtime: { env: keysOf(cfg), sleep: vt.sleep, clock: vt.time, log: () => {}, fetch },
  })

  const sentDigests: string[] = []
  for (const line of lines(join(out, "ledger.jsonl")))
    if (line.trim()) sentDigests.push(recordDigest(pyJsonLoads(line), runId))
  const recordedFiles = files(dir)
  const want = recordedFiles.map(currentName).sort()
  const got = recordedNames(out).sort()
  const differing = recordedFiles.filter((f) => !sameFile(dir, out, f, runId))
  // The one number a run is shown by (report, run list, leaderboard) is the recorded official headline
  const results = read(join(dir, "scores.json")).results
  const shown = {
    recorded: results[results.headline],
    report: read(join(out, "report.json")).summary.accuracy,
    runList: runScore(JSON.parse(readFileSync(join(out, "checkpoint.json"), "utf8"))),
  }
  return {
    shown,
    unknown,
    recorded: recordedDigests.sort(),
    sent: sentDigests.sort(),
    want,
    got,
    differing,
    traces: want.filter((f) => f.startsWith("questions/")).length,
  }
}

async function replayStore(dir: string, manifest: any, root: string) {
  const runId: string = manifest.run_id
  const posts = new Map<string, any[]>()
  /** namespace URL -> document id -> digest of the first successful post of it */
  const firstPosts = new Map<string, Map<string, string>>()
  let reposts = 0
  for (const line of lines(join(dir, "ledger.jsonl"))) {
    if (!line.includes('"purpose": "ingest.add"')) continue
    const rec: any = pyJsonLoads(line)
    const { method, url, body } = rec.request
    const key = requestKey(method, url, body, "")
    posts.set(key, [...(posts.get(key) ?? []), rec])
    if ("repost" in rec.tags) reposts++
    else if (rec.error === null && rec.response.status < 400) {
      const docs = firstPosts.get(url) ?? new Map<string, string>()
      if (!docs.has(body.id)) docs.set(body.id, key)
      firstPosts.set(url, docs)
    }
  }
  const unknown: string[] = []
  const sent = new Map<string, Map<string, string>>()
  const fetch: Fetch = async (url, init) => {
    const method = init.method ?? "GET"
    if (method === "GET" && /\/document\/[^/]+$/.test(url))
      return new Response(jsonText({ system: { status: "done", dreamingStatus: "done" } }))
    const body: any = typeof init.body === "string" ? pyJsonLoads(init.body) : null
    const key = requestKey(method, url, body, "")
    const queue = posts.get(key)
    if (!queue?.length) {
      unknown.push(`${method} ${url} ${body?.id}`)
      return new Response("{}", { status: 400 })
    }
    // A post recorded once may be sent again here only as the retry the recording also holds
    const rec = queue.length > 1 ? queue.shift() : queue[0]
    if (rec.error === null && rec.response.status < 400) {
      const docs = sent.get(url) ?? new Map<string, string>()
      if (docs.has(body.id)) unknown.push(`second post of ${body.id} to ${url}`)
      docs.set(body.id, key)
      sent.set(url, docs)
    }
    return respond(rec)
  }

  const cfg = startingConfig(manifest)
  const vt = new VirtualTime(1_800_000_000)
  const out = join(root, runId)
  await new Orchestrator(root).run({
    provider: "supermemory",
    benchmark: PROTOCOL_BENCHMARKS[cfg.run.benchmark],
    judgeModel: "official",
    runId,
    settings: cfg,
    phases: ["ingest"],
    runtime: { env: keysOf(cfg), sleep: vt.sleep, clock: vt.time, log: () => {}, fetch },
  })

  const order = (m: Map<string, Map<string, string>>) =>
    [...m].sort(([a], [b]) => (a < b ? -1 : 1)).map(([url, docs]) => [url, [...docs]])
  const count = (m: Map<string, Map<string, string>>) =>
    [...m.values()].reduce((n, docs) => n + docs.size, 0)
  const ours = read(join(out, "manifest.json"))
  return {
    unknown,
    reposts,
    namespaces: firstPosts.size,
    documents: count(firstPosts),
    sentDocuments: count(sent),
    sameOrder: canonical(order(sent)) === canonical(order(firstPosts)),
    samePlan:
      ours.plan_sha256 === manifest.plan_sha256 &&
      canonical(read(join(out, "plan.json"))) === canonical(read(join(dir, "plan.json"))),
    sameManifest: canonical(manifestForm(ours, runId)) === canonical(manifestForm(manifest, runId)),
    configSha: [ours.config_sha256, manifest.config_sha256],
  }
}

describe.skipIf(!RUNS)("recorded runs replay through the orchestrator", () => {
  for (const dir of RUNS ? runDirs(RUNS) : []) {
    const name = dir.slice(RUNS!.length + 1)
    test(
      name,
      async () => {
        const manifest = read(join(dir, "manifest.json"))
        const root = mkdtempSync(join(tmpdir(), "replay-"))
        try {
          const store: string | null = manifest.store?.ingest_from ?? null
          const answers: string | null = manifest.answers?.answers_from ?? null
          if (!store && !answers) {
            const r = await replayStore(dir, manifest, root)
            console.log(name, JSON.stringify({ ...r, unknown: r.unknown.length }))
            expect(r.unknown.slice(0, 5)).toEqual([])
            expect(r.configSha[0]).toBe(r.configSha[1])
            expect(r.samePlan).toBe(true)
            expect(r.sameManifest).toBe(true)
            expect(r.sentDocuments).toBe(r.documents)
            expect(r.sameOrder).toBe(true)
            return
          }
          for (const sibling of [store, answers]) if (sibling) shadow(join(RUNS!, sibling), root)
          const r = await replayQuestions(dir, manifest, root)
          console.log(
            name,
            JSON.stringify({
              recorded_requests: r.recorded.length,
              sent_requests: r.sent.length,
              not_in_recording: r.unknown.length,
              files: r.want.length,
              traces: r.traces,
              differing_files: r.differing.length,
              shown_score: r.shown.report,
            })
          )
          expect(r.unknown.slice(0, 5)).toEqual([])
          expect(r.sent.length).toBe(r.recorded.length)
          expect(r.sent.join() === r.recorded.join()).toBe(true)
          expect(r.got).toEqual(r.want)
          expect(r.differing.slice(0, 10)).toEqual([])
          expect(r.shown.report).toBe(r.shown.recorded)
          expect(r.shown.runList).toBe(r.shown.recorded)
        } finally {
          rmSync(root, { recursive: true, force: true })
        }
      },
      3_600_000
    )
  }
})
