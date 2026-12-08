/**
 * A benchmark under its authors' protocol: their data release, their judge, their scoring and aggregation.
 *
 * A benchmark that supports it implements `Benchmark.protocol`, which builds the hooks below from the [benchmark]
 * table of a run's settings. The orchestrator runs it through the same phases as every other benchmark, and adds
 * what a protocol asks for: every model call recorded in a hash-chained ledger, a store that is frozen before any
 * question is asked, one search and one reader call per question, and a trace per question.
 */

import type { ChatResult } from "../protocol/llm"
import type { ContextOptions } from "../protocol/context"
import type { Tags } from "../protocol/transport"
import type { UnifiedMessage, UnifiedSession } from "./unified"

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
  /**
   * By document id, the turns a document was rendered from, for a provider that ingests conversations rather
   * than documents. Without them such a provider gets the document's text as one message.
   */
  turns?: Map<string, UnifiedMessage[]>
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

/** A question's trace: what was searched, read and judged, each call citing its ledger records. */
export type Trace = Record<string, any>

/** Which part of a benchmark a run covers ([run.subset] of its settings). Empty means all of it. */
export interface ProtocolSubset {
  unit_keys?: string[]
  max_units?: number
  max_questions_per_unit?: number
  /** Smoke tests of very large stores; the oldest documents are kept */
  max_docs_per_unit?: number
  /** Development checks only: reads the dataset's evidence labels, so such a run is never a reported result */
  only_questions_with_evidence_in_kept_docs?: boolean
  question_ids?: string[]
}

/** How `Benchmark.load` is asked for the protocol form of a benchmark */
export interface ProtocolSelection {
  /** The [benchmark] table of the run's settings */
  settings: Record<string, unknown>
  subset?: ProtocolSubset
  /** Sends documents with no namespace description at all, to measure what the description contributes */
  omitSupportingContext?: boolean
}

/** A benchmark loaded under its protocol: the hooks, and the units and questions the run covers. */
export interface LoadedProtocol {
  readonly hooks: BenchmarkProtocol
  readonly units: ProtocolUnit[]
  readonly questions: ProtocolQuestion[]
  unit(key: string): ProtocolUnit
  question(qid: string): ProtocolQuestion
  /** A unit's documents as sessions, for a provider that ingests conversations */
  sessions(unitKey: string): UnifiedSession[]
}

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
