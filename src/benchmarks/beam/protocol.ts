/**
 * BEAM (Tavakoli et al., ICLR 2026, arXiv 2510.27246), one size tier per run.
 *
 * What the official protocol fixes, and how this adapter follows it:
 *
 * - Data: the authors' repository at the commit pinned in pins.toml beside this file. For each conversation
 *   the chat file is the one their `answer_generation.py` reads: `chat_trunecated.json` (their spelling) where
 *   it exists, otherwise `chat.json`. Questions and rubrics come from
 *   `chats/<tier>/<n>/probing_questions/probing_questions.json`, the file their `run_evaluation.py` reads the
 *   rubric from. All 20 questions of every conversation in the tier are run.
 * - Scoring: the authors' `compute_metrics.py`, ported in compute-metrics.ts. For each question the adapter
 *   runs the `evaluate_<ability>` function that `run_evaluation.py` dispatches to, with every judge call going
 *   through the harness's recorded judge call. So the judge prompt (`unified_llm_judge_base_prompt` from the
 *   pinned `prompts.py`), the parsing of the judge's JSON, the averaging over rubric nuggets, the
 *   event-ordering alignment calls and the Kendall tau-b computation are the authors'. Judge model and
 *   temperature are those of the pinned `src/llm.py` (`gpt-4.1-mini`, temperature 0, nothing else set).
 * - Per-question score: what `report_results.py` reads. `tau_norm` for event_ordering, `llm_judge_score`
 *   (mean nugget score) for the other nine.
 * - Aggregation: as `report_results.py`: mean over a conversation's questions of one ability, then mean over
 *   conversations, per tier. The headline "Average" is the unweighted mean of the ten ability scores, as in
 *   the paper's Table 1. There is no cross-tier number and no pass rate.
 *
 * What the protocol leaves free: the memory system, how a conversation is cut into documents, the reader
 * model, and the reader prompt. Those choices are in this file and in the run config and are recorded in
 * every trace. PROTOCOL.md beside this file lists them, with every place the official code is ambiguous and
 * how this adapter reads it.
 */

import { mkdirSync, readFileSync, writeFileSync } from "fs"
import { join, relative } from "path"
import type {
  AnswerRequest,
  BenchmarkProtocol,
  JudgeChat,
  JudgeOutcome,
  ProtocolDoc,
  ProtocolQuestion,
  ProtocolUnit,
  ScoreRow,
  Trace,
} from "../../types/protocol"
import { callToJudgeCall } from "../../types/protocol"
import type { UnifiedMessage } from "../../types/unified"
import type { ChatResult } from "../../protocol/llm"
import { truthy } from "../../protocol/context"
import { sha256Text } from "../../protocol/ledger"
import * as official from "../../protocol/official"
import { CallFailed } from "../../protocol/transport"
import {
  PY_WS,
  pyDict,
  pyFloat,
  pyFormat,
  pyItems,
  pyJsonDumps,
  pyJsonLoads,
  pyLen,
  pyRepr,
  pySlice,
  pyStr,
  pyStrip,
  pySum,
} from "../../protocol/pycompat"
import { DISPATCH, EVALUATE, type JudgeModel, type OfficialResult } from "./compute-metrics"
import {
  JUDGE_PROMPT,
  NEUTRAL_TAIL,
  READER_SYSTEM,
  READER_TEMPLATE,
  SUPPORTING_CONTEXT,
} from "./protocol-prompts"

const CODE = "beam_code"
const CHATS = "beam_chats"
const RUN_EVALUATION = "src/evaluation/run_evaluation.py"
const COMPUTE_METRICS = "src/evaluation/compute_metrics.py"
const REPORT_RESULTS = "src/evaluation/report_results.py"
const PROMPTS = "src/prompts.py"
const LLM = "src/llm.py"
const REQUIREMENTS = "requirements.txt"
const ANSWER_GENERATION = "src/answer_probing_questions/answer_generation.py"
const REFERENCE_ONLY = [
  REQUIREMENTS,
  ANSWER_GENERATION,
  "src/answer_probing_questions/long_term_memory_methods.py",
  "src/beam/download_dataset.py",
]

/**
 * Tier names are the repository's directory names (and the Hugging Face split names); the paper and README call
 * the smallest tier "128K". Values: conversations per tier.
 */
export const TIERS: Record<string, number> = { "100K": 20, "500K": 35, "1M": 35, "10M": 10 }
/** Conversations per tier for which the authors ship chat_trunecated.json */
const TRUNCATED: Record<string, number> = { "100K": 10, "500K": 0, "1M": 16, "10M": 10 }
const QUESTIONS_PER_ABILITY = 2

/** Column order of report_results.py (the tests check the aggregate it yields against the Python adapter's) */
export const ABILITIES = [
  "abstention",
  "contradiction_resolution",
  "event_ordering",
  "information_extraction",
  "instruction_following",
  "knowledge_update",
  "multi_session_reasoning",
  "preference_following",
  "summarization",
  "temporal_reasoning",
]
/** The key of an evaluation result that report_results.py sums for each ability */
const EVENT_ORDERING = "event_ordering"
const SCORE_KEY: Record<string, string> = Object.fromEntries(
  ABILITIES.map((a) => [a, a === EVENT_ORDERING ? "tau_norm" : "llm_judge_score"])
)
/**
 * Where each ability's probing-question object keeps its reference answer. Never shown to any model by this
 * harness; stored in traces so a reader of the run can see what the rubric was written from.
 */
const REFERENCE_KEYS = [
  "ideal_response",
  "ideal_answer",
  "answer",
  "ideal_summary",
  "expected_compliance",
]

/**
 * Supermemory documents its per-document limit as 1 MB of text. Sessions are kept whole unless their document
 * would pass DEFAULT_MAX_DOC_BYTES of UTF-8; the margin below the limit allows for JSON escaping of the body.
 */
const SUPERMEMORY_DOC_LIMIT_BYTES = 1_000_000
const DEFAULT_MAX_DOC_BYTES = 900_000
/** Room for the "Part i of n" header line */
const PART_LINE_RESERVE = 64

/** run_evaluation.py writes "evaluation-" + this name; report_results.py reads files containing "evaluation-results" */
const OFFICIAL_RESULT_FILE = "results-memorybench.json"
const OFFICIAL_EVALUATION_FILE = "evaluation-" + OFFICIAL_RESULT_FILE

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
]
const MONTHS: Record<string, number> = Object.fromEntries(MONTH_NAMES.map((m, i) => [m, i + 1]))

const READER_TEMPLATES: Record<string, string> = {
  tuned: READER_TEMPLATE,
  neutral:
    READER_TEMPLATE.slice(0, READER_TEMPLATE.indexOf("Before you reply, check four things:")) +
    NEUTRAL_TAIL,
}
const READER_PARAMS = { temperature: 0, max_tokens: 4000 }

/** The judge configuration of the pinned src/llm.py: gpt_llm_obj, the object run_evaluation.py passes as `model` */
const OFFICIAL_JUDGE_MODEL = "gpt-4.1-mini"
const OFFICIAL_JUDGE_PARAMS = { temperature: 0 }

/**
 * Versions of the two libraries the official evaluator calls, as this port reproduces them: json_repair
 * (src/protocol/json-repair.ts) and scipy's kendalltau (compute-metrics.ts). They are the versions the reported
 * runs had installed.
 */
const JSON_REPAIR_VERSION = "0.44.1"
const SCIPY_VERSION = "1.18.1"

/** The official evaluator raised on a judge reply. Its driver has no score for that case, and neither do we. */
export class BeamJudgeError extends Error {
  override name = "BeamJudgeError"
}

class PyDateError extends Error {}

/** 'March-15-2024' -> [2024, 3, 15]. The only format in the dataset; no time of day, no timezone. */
export function parseTimeAnchor(value: string): [number, number, number] {
  const m = /^([A-Z][a-z]+)-([0-9]{1,2})-([0-9]{4})$/.exec(pyStrip(value))
  if (!m || !(m[1] in MONTHS))
    throw new PyDateError(`unexpected BEAM time_anchor format: ${pyRepr(value)}`)
  const [year, month, day] = [Number(m[3]), MONTHS[m[1]], Number(m[2])]
  // datetime.date's own checks
  if (year < 1) throw new PyDateError(`year ${year} is out of range`)
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate()
  if (day < 1 || day > days) throw new PyDateError("day is out of range for month")
  return [year, month, day]
}

type Message = Record<string, unknown>
type Turn = Message[]

/**
 * The chat file as sessions -> turns -> messages, in conversation order.
 *
 * A session is one element of the chat file's top-level list (the paper's "sub-plan"; `batch_number` in the
 * file). The 10M files nest sessions under ten `{"plan-N": [...]}` objects; they are walked exactly as the
 * authors' `long_term_memory_methods.py` walks them.
 */
export function sessionsOf(chat: any[], tier: string): Turn[][] {
  const batches = tier === "10M" ? chat.flatMap((plan) => Object.values(plan)[0] as any[]) : chat
  return batches.map((batch) => batch.turns)
}

/** A session's date is the `time_anchor` of its first message, the only message of a session that has one. */
function sessionDate(turns: Turn[]): [number, number, number] {
  const anchors = turns
    .flat()
    .map((m, i) => [i, m.time_anchor] as const)
    .filter(([, anchor]) => truthy(anchor))
  if (anchors.length !== 1 || anchors[0][0] !== 0) {
    const shown = anchors
      .slice(0, 5)
      .map(([i, a]) => `(${i}, ${pyRepr(a)})`)
      .join(", ")
    throw new PyDateError(
      `expected exactly one time_anchor, on the first message of the session; found [${shown}]`
    )
  }
  return parseTimeAnchor(anchors[0][1] as string)
}

/**
 * Only `role` and `content` are used, and the content is not altered. `id`, `index` and `question_type` are
 * generation bookkeeping (the gold labels cite message ids) and never leave this machine.
 */
function messageText(message: Message): string {
  return `${pyStr(message.role)}: ${pyStr(message.content)}`
}

function size(text: string): number {
  return Buffer.byteLength(text, "utf8")
}

/**
 * Text of the document(s) for one session: one document, unless it would pass `maxBytes` of UTF-8.
 *
 * Splitting rule: consecutive turns are packed into a part until the next turn would take the part past
 * `maxBytes`. A turn is a main user message with the exchange that follows it, as grouped in the chat file. A
 * turn that alone passes `maxBytes` is packed message by message instead. A message is never cut: one that
 * alone passes `maxBytes` becomes a part of its own, and loading fails if it would pass Supermemory's
 * documented limit.
 */
export function sessionDocuments(turns: Turn[], header: string, maxBytes: number): string[] {
  return sessionParts(turns, header, maxBytes).map((part) => part.text)
}

/** The documents of `sessionDocuments`, each with the messages it holds */
function sessionParts(
  turns: Turn[],
  header: string,
  maxBytes: number
): { text: string; messages: Message[] }[] {
  const whole = header + "\n\n" + turns.flat().map(messageText).join("\n\n")
  if (size(whole) <= maxBytes) return [{ text: whole, messages: turns.flat() }]
  const overhead = size(header) + PART_LINE_RESERVE
  const budget = maxBytes - overhead
  const blocks: { text: string; messages: Message[] }[] = []
  for (const turn of turns) {
    const text = turn.map(messageText).join("\n\n")
    if (size(text) <= budget) blocks.push({ text, messages: turn })
    else blocks.push(...turn.map((m) => ({ text: messageText(m), messages: [m] })))
  }
  const parts: { text: string; messages: Message[] }[][] = [[]]
  let used = 0
  for (const block of blocks) {
    const need = size(block.text) + 2
    if (need + overhead > SUPERMEMORY_DOC_LIMIT_BYTES) {
      throw new Error(
        `a single message of ${size(block.text)} bytes passes Supermemory's document limit`
      )
    }
    if (parts[parts.length - 1].length && used + need > budget) {
      parts.push([])
      used = 0
    }
    parts[parts.length - 1].push(block)
    used += need
  }
  return parts.map((p, i) => ({
    text:
      `${header}\nPart ${i + 1} of ${parts.length} of this session\n\n` +
      p.map((b) => b.text).join("\n\n"),
    messages: p.flatMap((b) => b.messages),
  }))
}

/** Stands in for the authors' model object inside their evaluate_* functions, recording every call. */
class RecordingJudge implements JudgeModel {
  readonly results: ChatResult[] = []
  readonly steps: string[] = []

  constructor(
    private readonly chat: JudgeChat,
    private readonly model: string,
    private readonly params: Record<string, unknown>
  ) {}

  /** langchain sends a string as a single user message */
  async invoke(prompt: string | { role: string; content: string }[]): Promise<string> {
    const step = typeof prompt === "string" ? "nugget" : "event_alignment"
    const messages =
      typeof prompt === "string"
        ? [{ role: "user", content: prompt }]
        : prompt.map((m) => ({ ...m }))
    const res = await this.chat({
      model: this.model,
      messages,
      params: { ...this.params },
      tags: { step, call: this.results.length + 1 },
    })
    this.results.push(res)
    this.steps.push(step)
    return res.text
  }
}

/** Python's repr() of an exception raised inside the official evaluator */
function exceptionRepr(exc: unknown): string {
  const err = exc as Error
  return `${err?.name ?? "Exception"}(${pyRepr(String(err?.message ?? exc))})`
}

const isoDate = ([y, m, d]: [number, number, number]) =>
  `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`

export class BeamProtocol implements BenchmarkProtocol {
  readonly name = "beam"
  readonly tier: string
  private readonly chatVariant: string
  private readonly maxDocBytes: number
  private readonly judgeOverride: unknown
  private readonly readerPrompt: string
  private readonly readerTemplate: string
  private readonly judgeModel = OFFICIAL_JUDGE_MODEL
  private readonly judgeParams = OFFICIAL_JUDGE_PARAMS
  private readonly chatFiles: Map<number, string>
  private readonly questionFiles: Map<number, string>
  private loaded: { units: ProtocolUnit[]; questions: ProtocolQuestion[] } | null = null
  private readonly probing = new Map<string, Record<string, any[]>>()

  constructor(settings: Record<string, any>) {
    this.tier = settings.tier
    if (!(this.tier in TIERS)) {
      throw new Error(
        `[benchmark].tier must be one of ${pyRepr(Object.keys(TIERS))} (one tier per run), got ${pyRepr(this.tier ?? null)}`
      )
    }
    this.chatVariant = settings.chat_variant ?? "official"
    if (this.chatVariant !== "official" && this.chatVariant !== "full") {
      throw new Error(
        `[benchmark].chat_variant must be 'official' or 'full', got ${pyRepr(this.chatVariant)}`
      )
    }
    this.maxDocBytes = settings.max_doc_bytes ?? DEFAULT_MAX_DOC_BYTES
    if (
      !Number.isInteger(this.maxDocBytes) ||
      this.maxDocBytes < 20_000 ||
      this.maxDocBytes > SUPERMEMORY_DOC_LIMIT_BYTES
    ) {
      throw new Error(
        `[benchmark].max_doc_bytes must be an integer from 20000 to ${SUPERMEMORY_DOC_LIMIT_BYTES}`
      )
    }
    this.judgeOverride = settings.judge_model_override ?? null
    this.readerPrompt = settings.reader_prompt ?? "tuned"
    if (!(this.readerPrompt in READER_TEMPLATES)) {
      throw new Error(
        `[benchmark].reader_prompt must be one of ${pyRepr(Object.keys(READER_TEMPLATES))}, got ${pyRepr(this.readerPrompt)}`
      )
    }
    this.readerTemplate = READER_TEMPLATES[this.readerPrompt]

    for (const path of Object.keys(official.sourceEntry(CODE).files)) official.ensure(CODE, path)
    this.chatFiles = this.selectChatFiles()
    this.questionFiles = new Map(
      [...this.chatFiles.keys()].map((n) => [
        n,
        `chats/${this.tier}/${n}/probing_questions/probing_questions.json`,
      ])
    )
    for (const path of [...this.chatFiles.values(), ...this.questionFiles.values()])
      official.ensure(CHATS, path)
  }

  // ---------------------------------------------------------------------------------------------- data

  /** Conversation number -> chat file, chosen as answer_generation.py chooses it */
  private selectChatFiles(): Map<number, string> {
    const pinned = official.sourceEntry(CHATS).files
    const count = TIERS[this.tier]
    const present = new Map<number, string>()
    for (let n = 1; n <= count; n++) {
      const path = `chats/${this.tier}/${n}/chat_trunecated.json`
      if (path in pinned) present.set(n, path)
    }
    if (present.size !== TRUNCATED[this.tier]) {
      throw new official.PinError(
        `BEAM ${this.tier}: the authors ship chat_trunecated.json for ${TRUNCATED[this.tier]} conversations but ` +
          `${present.size} are pinned in src/benchmarks/beam/pins.toml. Pin the missing files before running this ` +
          "tier (the 10M tier has only conversation 1 pinned and has not been run)."
      )
    }
    const files = new Map<number, string>()
    for (let n = 1; n <= count; n++) {
      const full = `chats/${this.tier}/${n}/chat.json`
      files.set(n, this.chatVariant === "full" || !present.has(n) ? full : present.get(n)!)
    }
    return files
  }

  unitKey(n: number): string {
    return `${this.tier}-${String(n).padStart(2, "0")}`
  }

  private readChatJson(path: string): any {
    return pyJsonLoads(readFileSync(official.localPath(CHATS, path), "utf8"))
  }

  load(): { units: ProtocolUnit[]; questions: ProtocolQuestion[] } {
    if (this.loaded) return this.loaded
    if (pyLen(SUPPORTING_CONTEXT) > 1500)
      throw new Error("supportingContext is over the documented 1500 characters")
    const units: ProtocolUnit[] = []
    const questions: ProtocolQuestion[] = []
    for (const [n, chatFile] of this.chatFiles) {
      const key = this.unitKey(n)
      const chat = this.readChatJson(chatFile)
      const docs: ProtocolDoc[] = []
      const docTurns = new Map<string, UnifiedMessage[]>()
      // Sessions are ingested in conversation order, which is the order the chat happened in.
      sessionsOf(chat, this.tier).forEach((turns, i) => {
        const number = i + 1
        let day: [number, number, number]
        try {
          day = sessionDate(turns)
        } catch (exc) {
          if (!(exc instanceof PyDateError)) throw exc
          throw new Error(`BEAM ${key} session ${number}: ${exc.message}`)
        }
        const shown = `${MONTH_NAMES[day[1] - 1]} ${day[2]}, ${day[0]}`
        const iso = `${isoDate(day)}T00:00:00Z`
        const parts = sessionParts(turns, `Session date: ${shown}`, this.maxDocBytes)
        const texts = parts.map((part) => part.text)
        texts.forEach((text, p) => {
          const part = p + 1
          const metadata: Record<string, unknown> = {
            sessionDate: shown,
            sessionDateISO: iso,
            sessionNumber: number,
          }
          let id = `session-${String(number).padStart(3, "0")}`
          if (texts.length > 1) {
            Object.assign(metadata, { part, parts: texts.length })
            id += `-part-${String(part).padStart(2, "0")}`
          }
          docs.push({ id, content: text, date: iso, metadata })
          docTurns.set(
            id,
            parts[p].messages.map((m) => ({
              role: m.role === "assistant" ? "assistant" : "user",
              content: pyStr(m.content),
            }))
          )
        })
      })
      units.push({
        key,
        docs,
        supportingContext: SUPPORTING_CONTEXT,
        meta: { tier: this.tier, conversation: n, chat_file: chatFile },
        turns: docTurns,
      })

      const probing = this.readChatJson(this.questionFiles.get(n)!) as Record<string, any[]>
      const found = Object.keys(probing)
      if (found.length !== ABILITIES.length || !ABILITIES.every((a) => a in probing)) {
        throw new Error(`BEAM ${key}: unexpected abilities ${pyRepr([...found].sort())}`)
      }
      this.probing.set(key, probing)
      for (const ability of ABILITIES) {
        probing[ability].forEach((item: Record<string, any>, index: number) => {
          const rubric = item.rubric
          // Python iterates a string rubric by character; any other non-list fails here
          const nuggets =
            typeof rubric === "string" ? Array.from(rubric) : Array.isArray(rubric) ? rubric : null
          if (!truthy(rubric) || !nuggets || !nuggets.every((r) => typeof r === "string")) {
            throw new Error(
              `BEAM ${key} ${ability}[${index}]: rubric must be a non-empty list of strings`
            )
          }
          const refKey = REFERENCE_KEYS.find((k) => k in item) ?? null
          questions.push({
            qid: `${key}-${ability}-${index + 1}`,
            unit: key,
            text: item.question,
            gold: {
              rubric,
              reference_answer: refKey ? item[refKey] : null,
              reference_answer_field: refKey,
            },
            qtype: ability,
            questionDate: null,
            meta: { conversation: n, index, difficulty: item.difficulty ?? null },
          })
        })
      }
    }
    this.loaded = { units, questions }
    return this.loaded
  }

  // ---------------------------------------------------------------------------------------- provenance

  private officialRequirement(pkg: string): string | null {
    const text = readFileSync(official.ensure(CODE, REQUIREMENTS), "utf8")
    const escaped = pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const line = new RegExp(`^${escaped}==((?:(?!${PY_WS})[\\s\\S])+)$`)
    for (const l of text.split("\n")) {
      const m = line.exec(l)
      if (m) return m[1]
    }
    return null
  }

  provenance(): Record<string, unknown> {
    return {
      paper: "arXiv:2510.27246 (ICLR 2026)",
      tier: this.tier,
      dataset: official.provenance(CHATS, [
        ...this.chatFiles.values(),
        ...this.questionFiles.values(),
      ]),
      official_evaluation: official.provenance(CODE, [
        RUN_EVALUATION,
        COMPUTE_METRICS,
        REPORT_RESULTS,
        PROMPTS,
        LLM,
      ]),
      official_reference_files: official.provenance(CODE, REFERENCE_ONLY),
      official_protocol: {
        chat_file:
          "chat_trunecated.json where the authors ship one, else chat.json (answer_generation.py)",
        judge_model: this.judgeModel,
        judge_params: this.judgeParams,
        judge_prompt:
          "unified_llm_judge_base_prompt from the pinned src/prompts.py, filled in as the pinned evaluate_<ability> functions fill it in",
        judge_prompt_sha256: sha256Text(JUDGE_PROMPT),
        scoring_functions: { ...DISPATCH },
        score_per_question:
          "tau_norm for event_ordering, llm_judge_score for the other nine (what report_results.py sums)",
        aggregation:
          "report_results.py: mean per conversation and ability, then mean over conversations; " +
          "headline = unweighted mean of the ten abilities (paper, Table 1); per tier only",
      },
      free_choices: {
        document_unit:
          "one document per session (top-level element of the chat file), split on turn boundaries only when it would pass max_doc_bytes",
        max_doc_bytes: this.maxDocBytes,
        session_date: "time_anchor of the session's first message, sent as midnight UTC",
        reader_system_prompt: READER_SYSTEM,
        reader_prompt: this.readerPrompt,
        reader_prompt_template: this.readerTemplate,
        reader_prompt_sha256: sha256Text(READER_SYSTEM + "\n" + this.readerTemplate),
        reader_params: READER_PARAMS,
        hypothesis:
          "the reader's whole output, which the prompt restricts to the reply to the user",
        supporting_context: SUPPORTING_CONTEXT,
      },
      environment: {
        json_repair: {
          ported: JSON_REPAIR_VERSION,
          official: this.officialRequirement("json_repair"),
        },
        scipy: { ported: SCIPY_VERSION, official: this.officialRequirement("scipy") },
      },
    }
  }

  deviations(): string[] {
    const out: string[] = []
    if (truthy(this.judgeOverride)) {
      out.push(
        `Judge model overridden to ${pyStr(this.judgeOverride)}; the official judge is ${this.judgeModel}.`
      )
    }
    if (this.chatVariant === "full" && TRUNCATED[this.tier]) {
      out.push(
        "chat_variant = 'full': chat.json was ingested for all conversations. The authors' " +
          `answer_generation.py reads chat_trunecated.json for ${TRUNCATED[this.tier]} of the ` +
          `${TIERS[this.tier]} conversations in this tier.`
      )
    }
    return out
  }

  // -------------------------------------------------------------------------------------------- reader

  searchQuery(q: ProtocolQuestion): string {
    return q.text
  }

  /** One prompt for every question. The ability label is not used here. */
  answerRequest(q: ProtocolQuestion, contextIn: string, profile: string | null): AnswerRequest {
    const context = profile ? `## User profile\n${profile}\n\n${contextIn}` : contextIn
    const prompt = pyFormat(this.readerTemplate, [], { context, question: q.text })
    return {
      messages: [
        { role: "system", content: READER_SYSTEM },
        { role: "user", content: prompt },
      ],
      params: { ...READER_PARAMS },
    }
  }

  hypothesis(_q: ProtocolQuestion, answerText: string): string {
    return pyStrip(answerText)
  }

  // --------------------------------------------------------------------------------------------- judge

  async judge(q: ProtocolQuestion, hypothesis: string, chat: JudgeChat): Promise<JudgeOutcome> {
    const requested = truthy(this.judgeOverride) ? pyStr(this.judgeOverride) : this.judgeModel
    const model = new RecordingJudge(chat, requested, this.judgeParams)
    const rubric: string[] = [...q.gold.rubric]
    let result: OfficialResult
    try {
      result = await EVALUATE[q.qtype](rubric, hypothesis, q.text, model)
    } catch (exc) {
      // A provider outage: the pipeline records it and the judge stage can be resumed
      if (exc instanceof CallFailed) throw exc
      const last = model.results.length ? model.results[model.results.length - 1].text : ""
      throw new BeamJudgeError(
        `${q.qid}: the official evaluator raised ${exceptionRepr(exc)} after ${model.results.length} judge call(s); last judge ` +
          `reply: ${pyRepr(pySlice(last, 0, 300))}. The official driver stops on this and defines no score for it.`
      )
    }
    const key = SCORE_KEY[q.qtype]
    const replies = result.llm_judge_responses as Record<string, unknown>[]
    const detail: Record<string, unknown> = {
      ability: q.qtype,
      score_field: key,
      judge_model_requested: requested,
      nuggets: rubric.slice(0, replies.length).map((nugget, i) => ({
        nugget,
        score: pyFloat(replies[i].score),
        reason: replies[i].reason ?? null,
      })),
      judge_calls: {
        nugget: model.steps.filter((s) => s === "nugget").length,
        event_alignment: model.steps.filter((s) => s === "event_alignment").length,
      },
      official_result: result,
    }
    // as evaluate_event_ordering derives it
    if (q.qtype === EVENT_ORDERING) detail.system_list = hypothesis.split("\n")
    return {
      score: pyFloat(result[key]),
      label: null,
      detail,
      calls: model.results.map(callToJudgeCall),
    }
  }

  // ----------------------------------------------------------------------------------------- aggregate

  /**
   * report_results.py, for one result file: per ability, the mean over conversations of the mean over that
   * conversation's questions. The headline is the mean of the ability scores.
   */
  aggregate(rows: ScoreRow[]): Record<string, unknown> {
    const perConv = new Map<string, Map<string, number[]>>()
    for (const r of rows) {
      if (!perConv.has(r.qtype)) perConv.set(r.qtype, new Map())
      const byUnit = perConv.get(r.qtype)!
      if (!byUnit.has(r.unit)) byUnit.set(r.unit, [])
      byUnit.get(r.unit)!.push(r.score)
    }
    const conversationNumber = (u: string) => Number(u.slice(u.lastIndexOf("-") + 1))
    const conversations = [...new Set(rows.map((r) => r.unit))].sort(
      (a, b) => conversationNumber(a) - conversationNumber(b)
    )
    const byAbility: Record<
      string,
      { score: number; metric: string; n_conversations: number; n_questions: number }
    > = {}
    for (const ability of ABILITIES) {
      const byUnit = perConv.get(ability)
      if (!byUnit) continue
      const means = conversations
        .filter((u) => byUnit.has(u))
        .map((u) => pySum(byUnit.get(u)!) / byUnit.get(u)!.length)
      byAbility[ability] = {
        score: pySum(means) / means.length,
        metric: SCORE_KEY[ability],
        n_conversations: means.length,
        n_questions: [...byUnit.values()].reduce((n, v) => n + v.length, 0),
      }
    }
    const abilityScores = Object.values(byAbility)
    const complete =
      conversations.length === TIERS[this.tier] &&
      abilityScores.length === ABILITIES.length &&
      ABILITIES.every((a) =>
        conversations.every((u) => (perConv.get(a)?.get(u)?.length ?? 0) === QUESTIONS_PER_ABILITY)
      )
    return {
      tier: this.tier,
      average: abilityScores.length
        ? pySum(abilityScores.map((v) => v.score)) / abilityScores.length
        : null,
      by_ability: byAbility,
      n: rows.length,
      n_conversations: conversations.length,
      complete_tier: complete,
      headline: "average",
    }
  }

  // -------------------------------------------------------------------------------------------- export

  /**
   * Write the run in the authors' own layout so their scripts can re-check it.
   *
   * `official/<tier>/<n>/results-memorybench.json` is what answer_generation.py writes and run_evaluation.py
   * reads (each probing-question object plus `llm_response`). `evaluation-results-memorybench.json` next to it
   * is what run_evaluation.py writes and report_results.py reads.
   */
  exportOfficial(runDir: string, traces: Trace[]): Record<string, unknown> {
    this.load()
    const out = join(runDir, "official", this.tier)
    const byConv = new Map<number, Map<string, Trace>>()
    for (const t of traces) {
      const n = t.meta.conversation
      if (!byConv.has(n)) byConv.set(n, new Map())
      byConv.get(n)!.set(`${t.qtype}\u0000${t.meta.index}`, t)
    }
    const files: string[] = []
    for (const n of [...byConv.keys()].sort((a, b) => a - b)) {
      const picked = byConv.get(n)!
      const answers: Record<string, unknown[]> = {}
      const evaluation: Record<string, unknown[]> = {}
      for (const ability of ABILITIES) {
        const indices = [...picked.values()]
          .filter((t) => t.qtype === ability)
          .map((t) => t.meta.index as number)
          .sort((a, b) => a - b)
        // run_evaluation.py pairs answers with rubrics by position; a gap cannot be exported
        if (!indices.every((v, i) => v === i)) continue
        for (const i of indices) {
          const t = picked.get(`${ability}\u0000${i}`)!
          const item = this.probing.get(this.unitKey(n))![ability][i]
          ;(answers[ability] ??= []).push(
            pyDict([...pyItems(item), ["llm_response", t.hypothesis]])
          )
          // A search that failed after retries is scored 0 by the harness and never judged
          const result = (t.judge?.detail || {}).official_result ?? {
            [SCORE_KEY[ability]]: 0.0,
            llm_judge_responses: [],
            harness_note: "search failed after retries; scored 0 without a judge call",
          }
          ;(evaluation[ability] ??= []).push(result)
        }
      }
      const convDir = join(out, String(n))
      mkdirSync(convDir, { recursive: true })
      for (const [name, payload] of [
        [OFFICIAL_RESULT_FILE, answers],
        [OFFICIAL_EVALUATION_FILE, evaluation],
      ] as const) {
        writeFileSync(join(convDir, name), pyJsonDumps(payload, { indent: 4 }), "utf8")
        files.push(relative(runDir, join(convDir, name)))
      }
    }
    const report = official.shellPath(official.localPath(CODE, REPORT_RESULTS))
    return {
      files,
      recheck:
        `python ${report} --evaluation_directory ${official.shellPath(out)} --row_names ${OFFICIAL_EVALUATION_FILE} ` +
        "--output_filename beam_report.xlsx",
      recheck_note:
        "Needs pandas and openpyxl. Writes one row with the ten per-ability means; the paper's Average is the mean of that row. " +
        "It expects every conversation to have all ten abilities.",
      rejudge:
        "from a checkout of the pinned BEAM commit with an OpenAI key in src/llms_config.json: " +
        `python -m src.evaluation.run_evaluation --input_directory ${official.shellPath(out)} --chat_size ${this.tier} ` +
        `--start_index 0 --end_index ${byConv.size} --allowed_result_files ${OFFICIAL_RESULT_FILE}`,
    }
  }
}
