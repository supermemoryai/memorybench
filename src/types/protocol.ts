/**
 * Protocol runs: a benchmark run under its authors' own protocol, opted into with `run --config <toml>` or, for
 * the config behind a published number, `run -p supermemory -b <benchmark>`.
 *
 * A benchmark that supports them implements `Benchmark.protocol`, which returns the hooks below. The
 * runner (src/protocol/pipeline.ts) owns everything else: the hash-chained ledger of every external call,
 * the frozen store, one search and one reader call per question, and the per-question traces.
 */

import type { ChatResult } from "../protocol/llm"
import type { ContextOptions } from "../protocol/context"
import type { Tags } from "../protocol/transport"

/** One document sent to the memory provider (one conversation session, email, ...). */
export interface ProtocolDoc {
  id: string
  content: string
  /** ISO 8601; the real date of the content, sent as the documented `date` field */
  date: string | null
  /** Flat: string | number | boolean | string[] */
  metadata: Record<string, unknown>
}

/** One isolated memory store: maps to exactly one namespace. */
export interface ProtocolUnit {
  key: string
  /** In the order they must be ingested (oldest first) */
  docs: ProtocolDoc[]
  /** Documented per-namespace `supportingContext`, at most 1500 characters */
  supportingContext: string | null
  meta?: Record<string, unknown>
}

export interface ProtocolQuestion {
  qid: string
  /** ProtocolUnit.key holding the memories this question is asked against */
  unit: string
  text: string
  gold: any
  qtype: string
  questionDate: string | null
  meta: Record<string, any>
}

export interface JudgeCall {
  request: Record<string, unknown>
  response_text: string
  served_model: string | null
  usage: Record<string, unknown> | null
  ledger_seq: number
}

export interface JudgeOutcome {
  /** The per-question score exactly as the official metric defines it */
  score: number
  label: unknown
  detail: Record<string, unknown>
  /** Empty for deterministic metrics */
  calls: JudgeCall[]
}

/**
 * A judge-side model call. Benchmarks receive this instead of a client so that every call they make is
 * recorded; they supply the official model id and parameters.
 */
export type JudgeChat = (
  args:
    | {
        api?: "chat"
        model: string
        messages: { role: string; content: unknown }[]
        params?: Record<string, unknown>
        tags?: Tags
      }
    | { api: "responses"; body: Record<string, unknown>; tags?: Tags }
) => Promise<ChatResult>

export interface AnswerRequest {
  messages: { role: string; content: string }[]
  params: Record<string, unknown>
}

/** The per-question record handed to `aggregate`. */
export interface ScoreRow {
  qid: string
  unit: string
  qtype: string
  score: number
  label: unknown
  detail: Record<string, any>
  meta: Record<string, any>
  status: "ok" | "failed_search"
  restarts: number
  [extra: string]: unknown
}

/** A per-question trace file, as written to questions/<qid>.json. */
export type Trace = Record<string, any>

export interface BenchmarkProtocol {
  /** The benchmark's name in run directories and namespaces ("longmemeval_s", "locomo", "beam", "atm_bench") */
  readonly name: string
  /** Dataset files with sha256, pinned upstream commits, and the official protocol facts */
  provenance(): Record<string, unknown>
  /** Every place this run departs from the official protocol. Empty means none. */
  deviations(): string[]
  load(): { units: ProtocolUnit[]; questions: ProtocolQuestion[] }
  searchQuery(q: ProtocolQuestion): string
  /** Reader call. The reader model comes from the config. */
  answerRequest(q: ProtocolQuestion, context: string, profile: string | null): AnswerRequest
  /** The string handed to the judge. Must not use gold or the question type's answer. */
  hypothesis(q: ProtocolQuestion, answerText: string): string
  judge(q: ProtocolQuestion, hypothesis: string, chat: JudgeChat): Promise<JudgeOutcome>
  /** Official aggregation */
  aggregate(rows: ScoreRow[]): Record<string, unknown>
  /** Defaults for the context formatter */
  contextOptions?(): ContextOptions
  /** The date a question is asked on, when the dataset gives one */
  referenceDate?(q: ProtocolQuestion): string | null
  /** Extra per-question fields for `aggregate`, derived from a trace */
  rowExtras?(trace: Trace): Record<string, unknown>
  /** The run written in the authors' own file formats */
  exportOfficial?(runDir: string, traces: Trace[]): Record<string, unknown>
}

export function callToJudgeCall(res: ChatResult): JudgeCall {
  return {
    request: res.request,
    response_text: res.text,
    served_model: res.servedModel,
    usage: res.usage,
    ledger_seq: res.seq,
  }
}
