/**
 * Checks a finished protocol run for answer leakage and for changes to the judge prompt. It reads only what the
 * run recorded: its ledger, the ledger of the run whose store it reused, and its per-question traces.
 *
 *   1. Ingestion sent nothing but the documented fields, with the expected metadata keys, and no dataset label
 *      (evidence markers, answer-session ids, dialogue ids) in any document or namespace name.
 *   2. Each search query is the question text, unchanged.
 *   3. The reader prompt is one fixed text per namespace: with the retrieved context, the question and the
 *      question date taken out, every question's prompt is identical.
 *   4. Outside the retrieved context, the reader prompt holds neither the reference answer nor the name of the
 *      question's type.
 *   5. LongMemEval-S and LoCoMo: every judge request carries the authors' prompt for that question.
 */

import { existsSync, readdirSync } from "fs"
import { dirname, join } from "path"
import { ACCURACY_PROMPT } from "../benchmarks/locomo/protocol-prompts"
import { anscheckPrompt } from "../benchmarks/longmemeval/protocol"
import { readLedger, sha256Text } from "./ledger"
import { readJson } from "./pipeline"
import { pyEqual, pyFormat, pyLen, pyRepr, pyStr, pyStrip } from "./pycompat"
import { isPyAlnum } from "./pyctype"
import { PyPattern } from "./pyre"

const INGEST_KEYS = new Set([
  ...["id", "content", "date", "metadata", "supportingContext", "dreaming", "taskType"],
])
const METADATA_KEYS = new Set([
  ...["sessionDate", "sessionDateISO", "sessionNumber", "part", "parts", "itemId", "itemType"],
])
const LABELS_IN_DOCS: Record<string, string[]> = {
  longmemeval_s: ["has_answer", "answer_session", "\\banswer_[0-9a-f]{6,}"],
  locomo: ["\\bD\\d+:\\d+\\b", "\\bevidence\\b\\s*[:=]", "adversarial_answer"],
  // "rubric" as a field name, not the English word: conversation 100K-07 is about an essay graded with a rubric
  beam: ["[\"']rubric[\"']\\s*:", "ideal_response", "expected_compliance"],
  atm_bench: ["evidence_ids", "\\bqtype\\b"],
}
/**
 * A namespace name is part of every request URL. LongMemEval question ids end in "_abs" for abstention
 * questions, so a namespace named after the question id tells the service which questions have no answer.
 */
const LABELS_IN_NAMESPACES: Record<string, string[]> = { longmemeval_s: ["_abs$"] }

export interface AuditCheck {
  check: string
  ok: boolean
  detail: string
}

/** The texts of a reference answer worth looking for: shorter values ("2", "yes") occur by chance in any prompt */
function goldStrings(gold: unknown): string[] {
  if (Array.isArray(gold)) return gold.flatMap(goldStrings)
  if (gold !== null && typeof gold === "object") {
    return Object.entries(gold)
      .filter(([k]) => k !== "reference_answer_field") // the name of a dataset column, not answer text
      .flatMap(([, v]) => goldStrings(v))
  }
  const text = pyStrip(pyStr(gold))
  return pyLen(text) >= 6 ? [text] : []
}

/** Python's `text.replace(old, new)`, which puts `new` around every character when `old` is empty */
function replaceAll(text: string, old: string, replacement: string): string {
  if (old) return text.split(old).join(replacement)
  return replacement + Array.from(text, (ch) => ch + replacement).join("")
}

const wordish = (ch: string | undefined): boolean =>
  ch !== undefined && (ch === "_" || ch === "-" || isPyAlnum(ch))

/** `re.search(r"(?<![\w-])" + re.escape(needle) + r"(?![\w-])", text)`: the needle, not inside a longer word */
function standsAlone(text: string, needle: string): boolean {
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
    const before = Array.from(text.slice(Math.max(0, at - 2), at)).pop()
    const after = Array.from(text.slice(at + needle.length, at + needle.length + 2))[0]
    if (!wordish(before) && !wordish(after)) return true
  }
  return false
}

export function auditRun(runDir: string): AuditCheck[] {
  const manifest = readJson(join(runDir, "manifest.json"))
  const bench: string = manifest.benchmark
  const settings: Record<string, any> = manifest.config.benchmark ?? {}
  const checks: AuditCheck[] = []
  const check = (name: string, ok: boolean, detail = "") => checks.push({ check: name, ok, detail })
  const questions = join(runDir, "questions")
  const traces: any[] = (existsSync(questions) ? readdirSync(questions) : [])
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => readJson(join(questions, f)))

  // 1. Ingestion: this run's own ledger, and the ledger of the run whose store it reused
  let [badKeys, badMeta, labelled, nDocs] = [0, 0, 0, 0]
  const contexts = new Map<string, Set<string>>()
  const patterns = (LABELS_IN_DOCS[bench] ?? []).map((p) => new PyPattern(p))
  const nsPatterns = (LABELS_IN_NAMESPACES[bench] ?? []).map((p) => new PyPattern(p))
  const ledgers = [join(runDir, "ledger.jsonl")]
  const store: string | null = manifest.store?.ingest_from ?? null
  if (store && existsSync(join(dirname(runDir), store, "ledger.jsonl")))
    ledgers.push(join(dirname(runDir), store, "ledger.jsonl"))
  const labelledNs = new Set<string>()
  for (const path of ledgers) {
    for (const rec of readLedger(path) as Iterable<any>) {
      const url: string = rec.request.url ?? ""
      if (rec.kind === "supermemory" || url.includes("/ns/")) {
        const ns = /\/ns\/([^/]+)/.exec(url)?.[1]
        if (ns && nsPatterns.some((p) => p.search(ns))) labelledNs.add(ns)
      }
      if (rec.purpose !== "ingest.add") continue
      const body: Record<string, any> = rec.request.body
      nDocs++
      if (Object.keys(body).some((k) => !INGEST_KEYS.has(k))) badKeys++
      if (Object.keys(body.metadata || {}).some((k) => !METADATA_KEYS.has(k))) badMeta++
      if (patterns.some((p) => p.search(body.content ?? ""))) labelled++
      const unit: string = rec.tags.unit ?? ""
      contexts.set(unit, (contexts.get(unit) ?? new Set()).add(body.supportingContext || ""))
    }
  }
  if (nDocs) {
    check(
      `ingestion: ${nDocs} requests carry only documented fields`,
      badKeys === 0,
      `${badKeys} with other keys`
    )
    check(
      "ingestion: metadata holds only date, position and item-id fields",
      badMeta === 0,
      `${badMeta} with other keys`
    )
    check(
      "ingestion: no dataset label appears in any document",
      labelled === 0,
      `${labelled} documents`
    )
    check(
      "ingestion: one fixed description per namespace",
      [...contexts.values()].every((v) => v.size === 1)
    )
  }
  check(
    "namespace names carry no dataset label",
    labelledNs.size === 0,
    `${labelledNs.size} namespaces, e.g. ${pyRepr([...labelledNs].sort().slice(0, 2))}`
  )

  // 2-4. Search query and reader prompt
  const asked = traces.filter((t) => "answer" in t && t.search?.request)
  const wrongQuery = asked.filter((t) => t.search.request.query !== t.question).length
  check(
    `search: the query is the question text, unchanged (${asked.length} questions)`,
    wrongQuery === 0,
    `${wrongQuery} differ`
  )
  const skeletons = new Map<string, Set<string>>()
  let [goldOutside, typeOutside, noContext, speakerGolds] = [0, 0, 0, 0]
  for (const t of asked) {
    const request = t.answer.request
    let text = (request.messages as any[])
      .filter((m) => typeof m.content === "string")
      .map((m) => m.content)
      .join("\n\x00\n")
    if (typeof request.system === "string") text = request.system + "\n\x00\n" + text
    if (!text.includes(t.context)) {
      noContext++
      continue
    }
    let skeleton = replaceAll(text, t.context, "{CONTEXT}")
    skeleton = replaceAll(skeleton, t.question, "{QUESTION}")
    if (t.question_date) skeleton = replaceAll(skeleton, pyStr(t.question_date), "{DATE}")
    const rest = skeleton.toLowerCase()
    // LoCoMo's prompt names the conversation's two speakers, the same for every question of that conversation. A
    // reference answer that is one of those names is in the prompt without being question-specific: counted and
    // reported, not failed.
    const speakers = new Set<string>(
      ((t.meta || {}).speakers || []).map((n: unknown) => pyStr(n).toLowerCase())
    )
    const golds = goldStrings(t.gold).map((g) => g.toLowerCase())
    if (golds.some((g) => speakers.has(g))) speakerGolds++
    if (golds.some((g) => !speakers.has(g) && standsAlone(rest, g))) goldOutside++
    // A type label of several words ("knowledge-update", "list_recall"); a one-word label is an ordinary word
    const qtype = pyStr(t.qtype).toLowerCase()
    if (/[-_ ]/.test(qtype) && rest.includes(qtype)) typeOutside++
    const key = bench === "locomo" ? t.unit : ""
    skeletons.set(key, (skeletons.get(key) ?? new Set()).add(sha256Text(skeleton)))
  }
  const varying = Object.fromEntries(
    [...skeletons].filter(([, v]) => v.size !== 1).map(([unit, v]) => [unit, v.size])
  )
  if (bench === "locomo" && settings.protocol === "official_f1") {
    // The authors' own QA prompt has a second form for category 5 and embeds answer options there
    check(
      "reader prompt: the authors' two official templates only",
      Object.values(varying).every((n) => n <= 60),
      pyRepr(varying)
    )
  } else {
    check(
      "reader prompt: identical for every question once context, question and date are removed",
      !Object.keys(varying).length && noContext === 0,
      `${pyRepr(varying)} ${noContext} without context`
    )
    check(
      "reader prompt: no reference answer outside the retrieved context",
      goldOutside === 0,
      `${goldOutside} questions`
    )
  }
  check(
    "reader prompt: the question's type is never named",
    typeOutside === 0,
    `${typeOutside} questions`
  )
  if (speakerGolds) {
    check(
      `note: for ${speakerGolds} question(s) the reference answer is the name of one of the conversation's two ` +
        "speakers; the prompt names both speakers for every question of that conversation",
      true
    )
  }

  // 5. Judge prompt against the authors' text (carried in the benchmark's protocol-prompts.ts and checked there
  // against the pinned file)
  const judged = traces.filter((t) => t.judge?.calls?.length)
  if (bench === "longmemeval_s" && judged.length) {
    let diff = 0
    for (const t of judged) {
      const content = anscheckPrompt(
        t.qtype,
        t.question,
        t.gold,
        t.hypothesis,
        t.qid.includes("_abs")
      )
      for (const c of t.judge.calls)
        if (!pyEqual(c.request.messages, [{ role: "user", content }])) diff++
    }
    check(
      `judge prompt: equals the pinned LongMemEval prompt for every call (${judged.length} questions)`,
      diff === 0,
      `${diff} differ`
    )
  } else if (bench === "locomo" && settings.protocol === "llm_judge_mem0" && judged.length) {
    let diff = 0
    for (const t of judged) {
      const want = pyFormat(ACCURACY_PROMPT, [], {
        question: t.question,
        gold_answer: t.gold,
        generated_answer: t.hypothesis,
      })
      for (const c of t.judge.calls) {
        const sent = (c.request.messages as any[])
          .filter((m) => m.role === "user")
          .map((m) => m.content)
        if (!pyEqual(sent, [want])) diff++
      }
    }
    check(
      `judge prompt: equals Mem0's pinned 2025 prompt for every call (${judged.length} questions)`,
      diff === 0,
      `${diff} differ`
    )
  } else if (judged.length) {
    check(
      "note: BEAM and ATM-Bench judge prompts are not rebuilt by this audit; src/protocol/tests/replay.test.ts " +
        "rebuilds every judge request of a recorded run",
      true
    )
  }
  const override = settings.judge_model_override
  if (override) {
    check(
      `note: this run replaced the judge MODEL with ${override} (declared as a deviation); the prompt check above still applies`,
      true
    )
  }
  return checks
}
