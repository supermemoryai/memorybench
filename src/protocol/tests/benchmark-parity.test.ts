/**
 * The TypeScript benchmark protocols against what the Python implementation recorded over the full pinned
 * datasets (fixtures/benchmarks/<name>.json, written by the Python reference before it was removed).
 *
 * For every settings table a published config uses, and every unit and question, the documents, the question,
 * the search query and reference date, two reader requests, the hypothesis from a sample reader answer and the
 * judge outcome (with every judge request, against a deterministic stand-in judge) must hash the same. So must
 * provenance, deviations, the context options and the aggregate. Set PARITY_DUMP=<dir> to write the records.
 */

import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs"
import { join } from "path"
import { protocolFactory } from "../registry"
import { pyJsonLoads } from "../pycompat"
import type { ChatResult } from "../llm"
import type { JudgeChat, ProtocolQuestion } from "../../types/protocol"
import { callToJudgeCall } from "../../types/protocol"
import { canonical, digest, FIXTURES, sha } from "./parity"

interface Case {
  settings: Record<string, unknown>
  provenance: unknown
  deviations: string[]
  context_options: unknown
  units: { key: string; n_docs: number; docs: string; supporting_context: string; meta: unknown }[]
  questions: Record<string, string>
  aggregate: unknown
}
interface Fixture {
  benchmark: string
  context: string
  profile: string
  /** A [text, raw] entry also carries the raw response body */
  replies: Record<string, (string | [string, Record<string, unknown>])[]>
  cases: Case[]
}

function fakeChat(fixture: Fixture, calls: ChatResult[]): JudgeChat {
  return async (args) => {
    const request: Record<string, unknown> =
      args.api === "responses"
        ? { api: "responses", body: args.body }
        : { model: args.model, messages: args.messages, params: args.params ?? {} }
    request.tags = args.tags ?? {}
    let pool = fixture.replies[fixture.benchmark]
    if (
      fixture.benchmark === "beam" &&
      args.api !== "responses" &&
      args.messages?.[0]?.role === "system"
    ) {
      pool = fixture.replies.beam_alignment
    }
    const reply = pool[Number(BigInt(`0x${digest(request)}`) % BigInt(pool.length))]
    const [text, raw] = Array.isArray(reply) ? reply : [reply, null]
    const res = {
      text,
      request,
      seq: calls.length + 1,
      servedModel: "fake-judge",
      usage: null,
      raw,
    } as unknown as ChatResult
    calls.push(res)
    return res
  }
}

const hashOf = (value: unknown) => BigInt(`0x${digest(value)}`)

/** ATM-Bench sample answers, as scripts/protocol/benchmark_fixtures.py made them */
const ATM_ODD_ANSWER =
  "\uff34\uff4f\uff44\uff41\uff59 at \u0661\u0662:\u0663\u0660 pm: \u00a31,234.50 on 3rd Sept 2023, " +
  "\u017feven items; 20220703_210745, EMAIL202201010001"

function atmSample(q: ProtocolQuestion): string {
  const gold: string = q.gold
  const i = gold.search(/[0-9]/)
  const bumped =
    i < 0 ? gold : gold.slice(0, i) + String((Number(gold[i]) + 1) % 10) + gold.slice(i + 1)
  const variants = [
    gold,
    gold.toUpperCase(),
    `It was ${gold} (as far as I can tell).`,
    bumped,
    "Unknown",
    `**${gold}**`,
    gold.replaceAll(", ", " and "),
    ATM_ODD_ANSWER,
  ]
  return variants[Number(hashOf(q.qid) % BigInt(variants.length))]
}

/** Search results for ATM-Bench's retrieval metrics, as the generator made them */
function fakeSearch(q: ProtocolQuestion, itemIds: string[]): Record<string, unknown> {
  const h = hashOf(q.qid)
  const n = BigInt(itemIds.length)
  let pool: string[] = [
    ...q.meta.evidence_ids,
    ...Array.from({ length: 10 }, (_, i) => itemIds[Number((h / 7n + 13n * BigInt(i)) % n)]),
  ]
  const r = Number(h % BigInt(pool.length))
  pool = [...pool.slice(r), ...pool.slice(0, r)]
  const results: unknown[] = []
  pool.forEach((item, i) => {
    const kind = (h / BigInt(i + 1)) % 5n
    if (kind === 0n) results.push({ metadata: { itemId: item } })
    else if (kind === 1n)
      results.push({ metadata: {}, included: { document: { metadata: { itemId: item } } } })
    else if (kind === 2n)
      results.push({ metadata: { itemId: item } }, { metadata: { itemId: item } })
    else if (kind === 3n) results.push({ metadata: null })
  })
  return { request: { limit: 30 }, response: { results } }
}

function sampleAnswer(name: string, q: ProtocolQuestion): string {
  if (name === "atm_bench") return `Let me think about this.\nAnswer: ${atmSample(q)}`
  let gold = q.gold
  if (name === "beam" && q.qtype === "event_ordering") {
    return [...[...gold.rubric].reverse(), "An item that is not in the rubric"].join("\n")
  }
  if (gold !== null && typeof gold === "object" && !Array.isArray(gold)) {
    gold =
      "answer" in gold
        ? gold.answer
        : "reference_answer" in gold
          ? gold.reference_answer
          : "correct" in gold
            ? gold.correct
            : ""
  }
  const text = typeof gold === "string" ? gold : canonical(gold)
  return `Let me think about this.\nAnswer: ${text}`
}

const names = ["longmemeval_s", "locomo", "beam", "atm_bench"].filter((n) =>
  existsSync(join(FIXTURES, "benchmarks", `${n}.json`))
)

for (const name of names) {
  const fixture = pyJsonLoads(
    readFileSync(join(FIXTURES, "benchmarks", `${name}.json`), "utf8")
  ) as Fixture

  describe(`${name} matches the Python reference over the full dataset`, () => {
    for (const c of fixture.cases) {
      test(
        JSON.stringify(c.settings),
        async () => {
          const bench = protocolFactory(name)({ ...c.settings })
          const { units, questions } = bench.load()

          expect(canonical(bench.provenance())).toBe(canonical(c.provenance))
          expect(bench.deviations()).toEqual(c.deviations)
          expect(canonical(bench.contextOptions?.() ?? null)).toBe(canonical(c.context_options))
          const gotUnits = units.map((u) => ({
            key: u.key,
            n_docs: u.docs.length,
            docs: digest(u.docs),
            supporting_context: digest(u.supportingContext),
            meta: u.meta ?? {},
          }))
          expect(canonical(gotUnits)).toBe(canonical(c.units))

          const rows: any[] = []
          const records: unknown[] = []
          const mismatched: string[] = []
          for (const q of questions) {
            const calls: ChatResult[] = []
            const hyp = bench.hypothesis(q, sampleAnswer(name, q))
            let judged: Record<string, unknown>
            try {
              const outcome = await bench.judge(q, hyp, fakeChat(fixture, calls))
              judged = {
                score: outcome.score,
                label: outcome.label,
                detail: outcome.detail,
                calls: outcome.calls,
              }
              const row: Record<string, unknown> = {
                qid: q.qid,
                unit: q.unit,
                qtype: q.qtype,
                score: outcome.score,
                label: outcome.label,
                detail: outcome.detail,
                meta: q.meta,
                status: "ok",
                restarts: 0,
              }
              if (bench.rowExtras) {
                const trace: Record<string, unknown> = {
                  qid: q.qid,
                  qtype: q.qtype,
                  meta: q.meta,
                  gold: q.gold,
                  judge: judged,
                  hypothesis: hyp,
                }
                if (name === "atm_bench")
                  trace.search = fakeSearch(
                    q,
                    units[0].docs.map((d) => d.metadata.itemId as string)
                  )
                Object.assign(row, bench.rowExtras(trace))
              }
              rows.push(row)
            } catch (exc) {
              const err = exc as Error
              judged = {
                error: `${err.name}: ${err.message}`,
                requests: calls.map((r) => callToJudgeCall(r).request),
              }
            }
            const record = {
              question: {
                qid: q.qid,
                unit: q.unit,
                text: q.text,
                gold: q.gold,
                qtype: q.qtype,
                question_date: q.questionDate,
                meta: q.meta,
              },
              search_query: bench.searchQuery(q),
              reference_date: bench.referenceDate ? bench.referenceDate(q) : null,
              answer: [
                bench.answerRequest(q, fixture.context, null),
                bench.answerRequest(q, fixture.context, fixture.profile),
              ],
              hypothesis: hyp,
              judge: judged,
            }
            records.push(record)
            if (digest(record) !== c.questions[q.qid]) mismatched.push(q.qid)
          }
          if (process.env.PARITY_DUMP) {
            mkdirSync(process.env.PARITY_DUMP, { recursive: true })
            const tag = sha(canonical(c.settings)).slice(0, 8)
            writeFileSync(
              join(process.env.PARITY_DUMP, `${name}-${tag}.json`),
              JSON.stringify(records, null, 1)
            )
          }
          expect(Object.keys(c.questions).length).toBe(questions.length)
          expect(mismatched.slice(0, 10)).toEqual([])
          expect(canonical(bench.aggregate(rows))).toBe(canonical(c.aggregate))
        },
        900_000
      )
    }
  })
}
