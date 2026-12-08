/**
 * Replays recorded protocol runs through the TypeScript benchmarks. Set RUNS to a directory holding run
 * directories (each with manifest.json, questions/ and scores.json); without it the test is skipped.
 *
 * For every recorded question this rebuilds, from the trace's own inputs, and compares with what was recorded:
 * the question; the reader context (from the recorded search response); the reader request as sent; the
 * hypothesis (from the recorded reader output); every judge request, with each recorded judge reply fed back in
 * order; and the judge score and detail. Then the run's aggregate against scores.json, with and without the dev
 * units, and the benchmark's deviations against the manifest.
 */

import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, statSync } from "fs"
import { join } from "path"
import { protocolFactory } from "../registry"
import { formatContext, formatProfile } from "../context"
import { anthropicBody, type ChatResult } from "../llm"
import { safeName, traceToRow } from "../pipeline"
import { pyJsonDumps, pyJsonLoads } from "../pycompat"
import type { JudgeChat, Trace } from "../../types/protocol"
import { canonical } from "./parity"

const RUNS = process.env.RUNS

function runDirs(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    if (
      existsSync(join(dir, "manifest.json")) &&
      existsSync(join(dir, "questions")) &&
      existsSync(join(dir, "scores.json"))
    ) {
      out.push(dir)
      return
    }
    for (const name of readdirSync(dir).sort()) {
      const sub = join(dir, name)
      if (statSync(sub).isDirectory()) walk(sub)
    }
  }
  walk(root)
  return out
}

const read = (path: string): any => pyJsonLoads(readFileSync(path, "utf8"))

/** The request body a provider client sends for these chat arguments, in its field order */
function wireBody(
  provider: Record<string, any>,
  model: string,
  messages: { role: string; content: unknown }[],
  params: Record<string, unknown>
) {
  if (provider.type === "anthropic") {
    const system = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content as string)
      .join("\n\n")
    const fields: Record<string, unknown> = {
      model,
      messages: messages.filter((m) => m.role !== "system"),
      ...params,
    }
    if (system) fields.system = system
    return anthropicBody(fields)
  }
  return { model: (provider.model_prefix ?? "") + model, messages, ...params }
}

/** A judge that answers with the recorded replies, in order, and records each request it was asked to send */
function replayJudge(recorded: any[], provider: Record<string, any>, sent: unknown[]): JudgeChat {
  let i = 0
  return async (args) => {
    const call = recorded[i++]
    if (!call) throw new Error(`more judge calls than the ${recorded.length} recorded`)
    sent.push(
      args.api === "responses"
        ? {
            ...args.body,
            ...(provider.model_prefix && "model" in args.body
              ? { model: provider.model_prefix + args.body.model }
              : {}),
          }
        : wireBody(provider, args.model, args.messages, args.params ?? {})
    )
    return {
      text: call.response_text,
      request: call.request,
      servedModel: call.served_model,
      usage: call.usage,
      seq: call.ledger_seq,
    } as unknown as ChatResult
  }
}

const sameNumber = (a: number, b: number) => a === b || (Number.isNaN(a) && Number.isNaN(b))

describe.skipIf(!RUNS)("recorded runs replay through the TypeScript benchmarks", () => {
  for (const dir of RUNS ? runDirs(RUNS) : []) {
    test(
      dir.slice(RUNS!.length + 1),
      async () => {
        const manifest = read(join(dir, "manifest.json"))
        const scores = read(join(dir, "scores.json"))
        const cfg = manifest.config
        const bench = protocolFactory(manifest.benchmark)({ ...(cfg.benchmark ?? {}) })
        const { questions } = bench.load()
        const byQid = new Map(questions.map((q) => [q.qid, q]))
        const reader = cfg.reader
        const readerProvider = cfg.providers[reader.provider]
        const judgeProvider = cfg.providers[cfg.judge.provider]
        const ctxOpts = { ...(bench.contextOptions?.() ?? {}), ...(cfg.context ?? {}) }

        const counts = {
          questions: 0,
          context: 0,
          reader_request: 0,
          hypothesis: 0,
          judge_requests: 0,
          judge_calls: 0,
          score: 0,
          detail: 0,
          failed_search: 0,
        }
        const mismatches: string[] = []
        const note = (qid: string, what: string) =>
          mismatches.length < 20 && mismatches.push(`${qid}: ${what}`)
        const traces: Trace[] = []
        for (const q of questions) {
          const path = join(dir, "questions", `${safeName(q.qid)}.json`)
          if (!existsSync(path)) continue
          const trace = read(path)
          traces.push(trace)
          counts.questions++
          const recordedQ = {
            text: trace.question,
            gold: trace.gold,
            qtype: trace.qtype,
            meta: trace.meta,
            question_date: trace.question_date,
          }
          if (
            canonical(recordedQ) !==
            canonical({
              text: q.text,
              gold: q.gold,
              qtype: q.qtype,
              meta: q.meta,
              question_date: q.questionDate,
            })
          ) {
            note(q.qid, "question differs")
          }
          if (trace.status === "failed_search" || trace.judge?.label === "failed_search") {
            counts.failed_search++
            continue
          }
          const context = formatContext((trace.search.response || {}).results || [], ctxOpts)
          if (context === trace.context) counts.context++
          else note(q.qid, "context differs")

          const profile = "profile" in trace ? formatProfile(trace.profile.response) : null
          const areq = bench.answerRequest(q, trace.context, profile)
          const params: Record<string, unknown> = {
            ...(areq.params ?? {}),
            ...(reader.params ?? {}),
          }
          for (const dropped of reader.drop_params ?? []) delete params[dropped]
          if (
            pyJsonDumps(wireBody(readerProvider, reader.model, areq.messages, params)) ===
            pyJsonDumps(trace.answer.request)
          )
            counts.reader_request++
          else note(q.qid, "reader request differs")

          if (bench.hypothesis(q, trace.answer.response_text) === trace.hypothesis)
            counts.hypothesis++
          else note(q.qid, "hypothesis differs")

          const sent: unknown[] = []
          const outcome = await bench.judge(
            q,
            trace.hypothesis,
            replayJudge(trace.judge.calls, judgeProvider, sent)
          )
          counts.judge_calls += sent.length
          const sameRequests =
            sent.length === trace.judge.calls.length &&
            sent.every((s, i) => pyJsonDumps(s) === pyJsonDumps(trace.judge.calls[i].request))
          if (sameRequests) counts.judge_requests++
          else
            note(
              q.qid,
              `judge requests differ (${sent.length} sent, ${trace.judge.calls.length} recorded)`
            )
          if (sameNumber(outcome.score, trace.judge.score)) counts.score++
          else note(q.qid, `score ${outcome.score} != recorded ${trace.judge.score}`)
          if (
            canonical(outcome.detail) === canonical(trace.judge.detail) &&
            canonical(outcome.label) === canonical(trace.judge.label)
          )
            counts.detail++
          else note(q.qid, "judge detail differs")
        }

        const rows = traces.map((t) => traceToRow(t, bench.rowExtras?.bind(bench)))
        const aggregate = bench.aggregate(rows)
        const dev = new Set<string>(cfg.run?.dev_unit_keys ?? [])
        const devQ = new Set<string>(cfg.run?.dev_question_ids ?? [])
        const held = bench.aggregate(rows.filter((r) => !dev.has(r.unit) && !devQ.has(r.qid)))
        const deviationsDeclared = bench
          .deviations()
          .every((d) => manifest.deviations_from_official_protocol.includes(d))
        console.log(
          dir.slice(RUNS!.length + 1),
          JSON.stringify(counts),
          mismatches.length ? mismatches : ""
        )

        expect(mismatches).toEqual([])
        expect(counts.questions).toBe(scores.n_questions)
        expect(canonical(aggregate)).toBe(canonical(scores.results))
        if (scores.results_excluding_dev_units)
          expect(canonical(held)).toBe(canonical(scores.results_excluding_dev_units.results))
        expect(deviationsDeclared).toBe(true)
      },
      1_800_000
    )
  }
})
