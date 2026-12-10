/**
 * Independent check of a finished run under a benchmark's protocol.
 *
 * This reads only recorded files: the run directory and, for a run that reuses another run's store or
 * answers, that run's directory beside it. It does not trust the reported scores: it recomputes them from the
 * per-question traces, checks each trace against the raw ledger, and checks the rules the run claims to have
 * followed. Anyone with the published traces can run it.
 */

import { existsSync } from "fs"
import { dirname, join } from "path"
import type { ScoreRow, Trace } from "../types/protocol"
import { readLedger, verifyChain, type ChainResult, type LedgerRecord } from "./ledger"
import { extractText } from "./llm"
import { openRun, traceToRow } from "./files"
import { canonical, pyEqual, pyRepr } from "./pycompat"

const ALLOWED_SM_HEADERS = new Set(["authorization", "content-type"])
const ALLOWED_SM_ROUTES: [string, RegExp][] = [
  ["POST", /^\/ns\/[^/]+\/document$/],
  ["GET", /^\/ns\/[^/]+\/document\/[^/?]+$/],
  ["POST", /^\/ns\/[^/]+\/list\/documents(\?[^\n]*)?$/],
  ["POST", /^\/ns\/[^/]+\/search$/],
  ["POST", /^\/ns\/[^/]+\/profile$/],
  ["DELETE", /^\/ns\/[^/]+$/],
  ["DELETE", /^\/ns\/[^/]+\/document$/],
]
const SECRET_RE = /(sm_[A-Za-z0-9_\-]{16,}|sk-[A-Za-z0-9_\-]{16,}|Bearer [A-Za-z0-9_\-.]{16,})/

export interface Check {
  check: string
  ok: boolean
  detail: string
}

export interface VerifyReport {
  ok: boolean
  checks: Check[]
  n_questions: number
  ledger_records: number
}

const isOk = (rec: LedgerRecord): boolean =>
  rec.error === null && ((rec.response as any).status || 599) < 400

export function verifyRun(
  runDir: string,
  aggregate?: (rows: ScoreRow[]) => Record<string, unknown>,
  rowExtras?: (trace: Trace) => Record<string, unknown>
): VerifyReport {
  const checks: Check[] = []
  const lateIngestStore: number[] = []
  const reasked: number[] = []
  const check = (name: string, ok: boolean, detail = "") =>
    checks.push({ check: name, ok: Boolean(ok), detail })
  const first5 = (xs: unknown[]) => pyRepr(xs.slice(0, 5))

  const run = openRun(runDir)
  const manifest = run.manifest()
  const plan = run.plan()
  // A run may ask its questions against a store that another run ingested and froze.
  const reused: string | null = manifest.store?.ingest_from ?? null
  const storeRun = reused ? openRun(join(dirname(runDir), reused)) : run
  const storeDir = storeRun.dir
  const freeze = storeRun.freeze()
  // A run may also re-judge answers that another run recorded.
  const adopted: string | null = manifest.answers?.answers_from ?? null
  const answersDir = adopted ? join(dirname(runDir), adopted) : runDir
  const scores = run.scores()
  // The memory provider's document API, when the run used it; otherwise its requests are not in the ledger
  const api: Record<string, any> | null = manifest.supermemory_api ?? null

  const chain = verifyChain(join(runDir, "ledger.jsonl"))
  check("ledger hash chain is intact", chain.ok, chain.error ?? `${chain.records} records`)
  const ledger = new Map<number, LedgerRecord>()
  let storeLedger = ledger
  if (reused) {
    const storeChain: ChainResult = existsSync(join(storeDir, "ledger.jsonl"))
      ? verifyChain(join(storeDir, "ledger.jsonl"))
      : { ok: false, records: 0, head: "", error: "missing" }
    check(
      `ledger of the ingesting run '${reused}' is intact`,
      storeChain.ok,
      storeChain.error ?? ""
    )
    storeLedger = storeChain.ok
      ? new Map([...readLedger(join(storeDir, "ledger.jsonl"))].map((r) => [r.seq, r]))
      : new Map()
    check(
      "the reused store is the one recorded when this run was planned",
      freeze !== null && manifest.store.ledger_head === freeze.ledger_head
    )
    for (const rec of storeLedger.values()) {
      if (freeze && rec.purpose === "ingest.add" && rec.seq > freeze.ledger_seq)
        lateIngestStore.push(rec.seq)
    }
  }
  let secrets = 0
  const badHeaders: number[] = []
  const badRoutes: number[] = []
  const early: number[] = []
  const lateIngest: number[] = []
  let answerCalls = new Map<string, number>()
  let searchCalls = new Map<string, number>()
  const base = String(api?.base_url ?? "").replace(/\/+$/, "")
  // A run may declare undocumented search headers in its manifest (listed there as a deviation).
  const declared = new Set<string>(
    (api?.undocumented_search_headers ?? []).map((h: string) => h.toLowerCase())
  )
  const countCalls = (rec: LedgerRecord) => {
    const qid = (rec.tags as any)?.qid
    if (qid && isOk(rec) && rec.purpose === "answer")
      answerCalls.set(qid, (answerCalls.get(qid) ?? 0) + 1)
    if (qid && isOk(rec) && rec.purpose === "search")
      searchCalls.set(qid, (searchCalls.get(qid) ?? 0) + 1)
  }
  for (const rec of readLedger(join(runDir, "ledger.jsonl"))) {
    ledger.set(rec.seq, rec)
    const request = rec.request as any
    if (SECRET_RE.test(JSON.stringify(request.headers))) secrets += 1
    if (rec.kind === "supermemory") {
      const allowed = new Set([
        ...ALLOWED_SM_HEADERS,
        ...(rec.purpose === "search" ? declared : []),
      ])
      if (Object.keys(request.headers).some((h) => !allowed.has(h.toLowerCase())))
        badHeaders.push(rec.seq)
      const path = String(request.url).slice(base.length)
      if (!ALLOWED_SM_ROUTES.some(([m, p]) => request.method === m && p.test(path)))
        badRoutes.push(rec.seq)
    }
    const purpose = rec.purpose as string
    if (adopted && ["search", "profile", "answer"].includes(purpose)) {
      // A re-judging run must not search or answer anything
      reasked.push(rec.seq)
    }
    if (reused) {
      // A reusing run must not touch the store at all
      if (purpose.startsWith("ingest.")) lateIngest.push(rec.seq)
    } else if (freeze) {
      if (
        ["search", "profile", "answer", "judge"].includes(purpose) &&
        rec.seq <= freeze.ledger_seq
      )
        early.push(rec.seq)
      if (purpose === "ingest.add" && rec.seq > freeze.ledger_seq) lateIngest.push(rec.seq)
    }
    countCalls(rec)
  }

  lateIngest.push(...lateIngestStore)
  for (const [name, anchor, book] of [
    ["freeze", freeze, storeLedger],
    ["score", scores?.ledger, ledger],
  ] as const) {
    if (anchor) {
      const seq = anchor.ledger_seq ?? anchor.records
      const head = anchor.ledger_head ?? anchor.head
      const at = seq ? (book.get(seq)?.hash ?? null) : "0".repeat(64)
      check(`ledger state recorded at ${name} matches the ledger`, at === head, `seq ${seq}`)
    }
  }
  check("no credentials appear in the ledger", secrets === 0, `${secrets} record(s)`)
  if (api)
    check(
      "Supermemory requests carry only Authorization and Content-Type headers" +
        (declared.size ? `, plus the declared ${[...declared].sort().join(", ")} on search` : ""),
      !badHeaders.length,
      first5(badHeaders)
    )
  if (api)
    check(
      "Supermemory requests use only documented public v5 routes",
      !badRoutes.length,
      first5(badRoutes)
    )
  check(
    "the store was frozen before any question was asked",
    freeze !== null && !early.length,
    first5(early)
  )
  check(
    "nothing was ingested after the freeze",
    freeze !== null && !lateIngest.length,
    first5(lateIngest)
  )

  // Ingestion: every planned document was sent, with the planned content, and reported ready.
  let missingDocs = 0
  let notReady = 0
  for (const pu of plan.units) {
    const rec = storeRun.ingest(pu.key) ?? { docs: [] }
    const sent = new Map<string, any>(rec.docs.map((d: any) => [d.id, d]))
    for (const pd of pu.docs) {
      const d = sent.get(pd.id)
      if (!d || d.content_sha256 !== pd.sha256 || (api && !storeLedger.has(d.ledger_seq))) {
        missingDocs += 1
        continue
      }
      if (!api) continue
      const body = (storeLedger.get(d.ledger_seq)!.request as any).body ?? {}
      if (!pyEqual(body.id ?? null, pd.id) || !pyEqual(body.date ?? null, pd.date)) missingDocs += 1
    }
    // Without the document API the provider reports a container ready as a whole
    if (!api) {
      if (!rec.ready) notReady += rec.docs.length
      continue
    }
    const ready = rec.ready?.docs ?? {}
    for (const d of rec.docs) {
      const state = ready[d.server_id || d.id]
      if (!state || state.status !== "done") notReady += 1
    }
  }
  check(
    "every planned document was ingested with its planned content and date",
    missingDocs === 0,
    `${missingDocs} problem(s)`
  )
  check("every document reported done before the freeze", notReady === 0, `${notReady} not ready`)

  let qaLedger = ledger
  if (adopted) {
    const aChain: ChainResult = existsSync(join(answersDir, "ledger.jsonl"))
      ? verifyChain(join(answersDir, "ledger.jsonl"))
      : { ok: false, records: 0, head: "", error: "missing" }
    check(`ledger of the answering run '${adopted}' is intact`, aChain.ok, aChain.error ?? "")
    qaLedger = aChain.ok
      ? new Map([...readLedger(join(answersDir, "ledger.jsonl"))].map((r) => [r.seq, r]))
      : new Map()
    const at = qaLedger.get(manifest.answers.ledger_seq)?.hash ?? null
    check(
      "the adopted answers are the ones recorded when this run was planned",
      at === manifest.answers.ledger_head
    )
    check("a re-judging run made no search or reader calls", !reasked.length, first5(reasked))
    answerCalls = new Map()
    searchCalls = new Map()
    for (const rec of qaLedger.values()) countCalls(rec)
  }

  // Questions: every planned question has a trace that agrees with the ledger.
  const rows: ScoreRow[] = []
  const problems: string[] = []
  const multiAnswer = [...answerCalls].filter(([, n]) => n > 1).map(([q]) => q)
  const multiSearch = [...searchCalls].filter(([, n]) => n > 1).map(([q]) => q)
  for (const pq of plan.questions) {
    const t = run.trace(pq.qid)
    if (!t) {
      problems.push(`${pq.qid}: no trace`)
      continue
    }
    if (t.status !== "judged") {
      problems.push(`${pq.qid}: status ${t.status ?? "None"}`)
      continue
    }
    if (t.judge.label !== "failed_search") {
      const s = qaLedger.get(t.search.ledger_seq) as any
      if (!api) {
        // The provider's own search is not in the ledger; the trace is the only record of it
      } else if (
        !s ||
        !pyEqual(s.request.body, t.search.request) ||
        !pyEqual(s.response.body, t.search.response)
      ) {
        problems.push(`${pq.qid}: search trace does not match ledger`)
      } else if (declared.size || "reference_date" in t.search) {
        const sentHeaders = Object.fromEntries(
          Object.entries(s.request.headers as Record<string, string>)
            .filter(([k]) => declared.has(k.toLowerCase()))
            .map(([k, v]) => [k.toLowerCase(), v])
        )
        const ref = t.search.reference_date
        if (!pyEqual(sentHeaders, ref ? { [String(ref.header).toLowerCase()]: ref.value } : {})) {
          problems.push(`${pq.qid}: reference-date header in the ledger differs from the trace`)
        }
      }
      const a = qaLedger.get(t.answer.ledger_seq) as any
      if (!a || !pyEqual(a.request.body, t.answer.request))
        problems.push(`${pq.qid}: answer trace does not match ledger`)
      else if (extractText(a.response.body) !== t.answer.response_text)
        problems.push(`${pq.qid}: answer text does not match ledger`)
      const promptText = (t.answer.request.messages as any[])
        .filter((m) => typeof m.content === "string")
        .map((m) => m.content)
        .join("\n")
      if (!promptText.includes(t.context))
        problems.push(`${pq.qid}: reader prompt does not contain the recorded context`)
      for (const c of t.judge.calls) {
        const j = ledger.get(c.ledger_seq) as any
        if (!j || !pyEqual(j.request.body, c.request))
          problems.push(`${pq.qid}: judge trace does not match ledger`)
      }
    }
    rows.push(traceToRow(t, rowExtras))
  }
  check(
    "every planned question has a judged trace consistent with the ledger",
    !problems.length,
    problems.slice(0, 5).join("; ") + (problems.length > 5 ? ` (+${problems.length - 5} more)` : "")
  )
  if (api) check("each question was searched once", !multiSearch.length, first5(multiSearch))
  check("each question was answered once", !multiAnswer.length, first5(multiAnswer))
  if (scores) {
    check(
      "score covers every planned question",
      scores.n_questions === plan.n_questions,
      `${scores.n_questions} of ${plan.n_questions}`
    )
    if (aggregate && !problems.length) {
      check(
        "score recomputed from traces equals the reported score",
        canonical(aggregate(rows)) === canonical(scores.results)
      )
    }
  }
  return {
    ok: checks.every((c) => c.ok),
    checks,
    n_questions: plan.questions.length,
    ledger_records: chain.records,
  }
}
