/**
 * ATM-Bench (Mei et al., "According to Me: Long-Term Personalized Referential Memory QA", arXiv 2603.01990).
 * Text mode: the memory system is given what the authors' own memory-system baselines are given.
 *
 * What the official protocol fixes, and how this adapter follows it:
 *
 * - Data: the authors' Hugging Face release, pinned by revision and sha256. One person's archive of 3,759
 *   photos, 533 videos and 6,742 emails, and two question files that are reported separately:
 *   `atm-bench.json` (1,013 questions) and `atm-bench-hard.json` (31 questions, disjoint). `question_set` is
 *   "full" or "hard"; both are asked against the same store.
 * - Scoring ("QS"): the authors' `evaluate_qa.py`, ported in evaluate-qa.ts and normalizer.ts. Each question is
 *   scored as their `run_atm` scores it on its own: `number` questions by their exact match after
 *   normalisation, `list_recall` questions by their Jaccard similarity over the listed items, `open_end`
 *   questions by their LLM judge. The judge prompt, the judge request (model `gpt-5-mini`, reasoning effort
 *   `minimal`, 600 output tokens), the response parsing and the retry rule (after 3 failed attempts switch to
 *   `gpt-4o-mini`, give up after 10) are theirs. The model and the reasoning effort are read from the flags
 *   their `common_eval.sh` passes. The request goes to the OpenAI Responses API, as theirs does, with exactly
 *   the body their client builds. A switch to the fallback model is never silent here: it is written to the
 *   question's trace and counted in the reported result.
 * - Aggregation: the authors' `summarize_atm`: mean score over all questions (the headline, QS) and per
 *   question type.
 * - Retrieval diagnostics: Recall@k and Joint@k by the authors' `comprehensive_eval.py` and `joint_accuracy.py`,
 *   over the item ids of the retrieved results. Recall@k is what their code computes: the fraction of a
 *   question's evidence items among the top k, averaged over questions.
 *
 * One harness rule differs from the authors' script on purpose. Their judge loop treats an HTTP error like an
 * empty reply: three of them switch the judge model, ten score the answer wrong. Here an HTTP failure (after
 * the transport's own retries) stops that question until the judge stage is resumed, so an outage can neither
 * change which model judged a question nor become a verdict.
 *
 * What the memory system is given. The authors' memory-system baselines (A-Mem, mem0, MemoryOS, HippoRAG2,
 * MemPalace, SimpleMem) and their own ATM-RAG do not see pixels. They ingest one text record per item, built
 * from the precomputed captions the authors distribute (`image_batch_results.json`, `video_batch_results.json`;
 * Qwen3-VL-2B-Instruct) and from `emails.json`, and rendered by `format_media_text` / `format_email_text`
 * (memory-text.ts) with the authors' default field set (`memory_text = "sgm"`: ID, Type, Timestamp, Location,
 * Short Caption, Caption, OCR, Tags; emails: ID, Timestamp, Summary, Detail), which is what the canonical run
 * scripts of A-Mem, MemoryOS, MemPalace, SimpleMem and ATM-RAG use. `"short_caption"` drops Caption, OCR and
 * Tags, as the canonical mem0 script does. Raw-media upload is not implemented; see PROTOCOL.md beside this file.
 *
 * What the protocol leaves free: the memory system, the answering model, and the answer prompt. The question
 * type is part of the question record, but the authors' baselines and agent harness do not show it to the
 * answerer, so neither does this adapter: there is one reader prompt for every question, and it never sees
 * `qtype`. `reader_prompt` is "ours" (the prompt in protocol-prompts.ts, used by the reported runs), "neutral"
 * (the same prompt without its sentence on how to write a time of day; an analysis variant) or "authors" (the
 * answer prompt of the authors' baselines, used verbatim). Those choices are in this file and in the run
 * config, and are recorded in every trace.
 */

import { mkdirSync, readFileSync, writeFileSync } from "fs"
import { dirname, join, relative } from "path"
import type {
  AnswerRequest,
  BenchmarkProtocol,
  JudgeCall,
  JudgeChat,
  JudgeOutcome,
  ProtocolDoc,
  ProtocolQuestion,
  ProtocolUnit,
  ScoreRow,
  Trace,
} from "../../types/protocol"
import { callToJudgeCall } from "../../types/protocol"
import type { ContextOptions } from "../../protocol/context"
import { sha256Text } from "../../protocol/ledger"
import * as official from "../../protocol/official"
import { pyFormat, pyJsonDumps, pyStr, pyStrip } from "../../protocol/pycompat"
import { pyInt, PyPattern } from "../../protocol/pyre"
import {
  coerceAccuracy,
  computeJointAccuracy,
  computeMetrics,
  judgeRequestBody,
  type JudgeConfig,
  type JudgeResponse,
  QTYPE_OPEN,
  QTYPES,
  runAtm,
  safeFilename,
  summarizeAtm,
} from "./evaluate-qa"
import {
  EMAIL_FIELDS,
  emailTextConfig,
  formatEmailText,
  formatMediaText,
  MEDIA_FIELDS,
  type MediaTextConfig,
  mediaTextConfig,
} from "./memory-text"
import { pyDate } from "./normalizer"
import {
  AUTHORS_SYSTEM,
  AUTHORS_USER_TEXT,
  LLM_JUDGE_PROMPT,
  READER_SYSTEM,
  READER_TEMPLATE,
  SUPPORTING_CONTEXT,
  TIME_RULE,
} from "./protocol-prompts"

const CODE = "atm_code"
const DATA = "atm_data"
const QUESTION_FILES: Record<string, string> = {
  full: "data/atm-bench/atm-bench.json",
  hard: "data/atm-bench/atm-bench-hard.json",
}
const EMAILS = "data/raw_memory/email/emails.json"
const IMAGES = "data/processed_memory/image_batch_results.json"
const VIDEOS = "data/processed_memory/video_batch_results.json"

const EVAL = "memqa/utils/evaluator/evaluate_qa.py"
const EVAL_CONFIG = "memqa/utils/evaluator/config.py"
const NORMALIZER = "memqa/utils/evaluator/normalizer.py"
const QTYPE_UTILS = "memqa/utils/evaluator/qtype_utils.py"
const RETRIEVAL_EVAL = "memqa/utils/evaluator/evaluate_retrieval/comprehensive_eval.py"
const JOINT_EVAL = "memqa/utils/evaluator/evaluate_retrieval/joint_accuracy.py"
const RENDER = "memqa/retrieve/utils.py"
const GLOBAL_CONFIG = "memqa/global_config.py"
const PACKAGE_INIT = "memqa/__init__.py"
const EVAL_SCRIPT = "scripts/QA_Agent/common_eval.sh"
/** PROMPTS: the answer prompt of the authors' baselines */
const AUTHORS_PROMPTS = "memqa/qa_agent_baselines/MMRag/config.py"
/** The authors' files this port reproduces (they are what the reported runs executed) */
const EXECUTED = [
  EVAL,
  EVAL_CONFIG,
  NORMALIZER,
  QTYPE_UTILS,
  RETRIEVAL_EVAL,
  JOINT_EVAL,
  RENDER,
  GLOBAL_CONFIG,
  PACKAGE_INIT,
]
/** Read for the protocol facts they fix. See pins.toml beside this file. */
const CITED = [
  EVAL_SCRIPT,
  "scripts/QA_Agent/MMRAG/run.sh",
  "scripts/QA_Agent/mem0/run.sh",
  "scripts/QA_Agent/A-Mem/run.sh",
  "scripts/QA_Agent/MemoryOS/run.sh",
  "scripts/QA_Agent/Mempalace/run.sh",
  "scripts/QA_Agent/SimpleMem/run.sh",
  "scripts/QA_Agent/HippoRag2/run.sh",
  AUTHORS_PROMPTS,
  "memqa/qa_agent_baselines/MMRag/mmrag_utils.py",
  "memqa/qa_agent_baselines/HippoRag2/data_adapter.py",
  "memqa/qa_agent_baselines/MemoryOS/memoryos_baseline.py",
  "memqa/qa_agent_baselines/Mempalace/data_adapter.py",
  "agent_systems/prompts/system_prompt.txt",
  "agent_systems/prepare_sandbox.py",
  "docs/metrics.md",
  "docs/reproducibility.md",
  "docs/baseline.md",
  "README.md",
]

const UNIT_KEY = "archive"
const READER_PROMPTS = ["ours", "neutral", "authors"]

/**
 * The judge settings of the pinned evaluator that do not come from common_eval.sh: EVALUATOR_CONFIG["llm_judge"]
 * of config.py (fallback model, fallback threshold, max tokens; the temperature is inherited from OPENAI_CONFIG
 * of global_config.py and is sent only to models outside the gpt-5 and o-series families), and the defaults of
 * evaluate_qa.py's `--judge-max-retries` and joint_accuracy.py's `--k-values`. The tests check them against
 * the values the Python adapter read from the pinned files.
 */
const EVALUATOR_LLM_JUDGE = {
  fallback_model: "gpt-4o-mini",
  fallback_after_retries: 3,
  max_tokens: 600,
  temperature: 0.2,
}
const JUDGE_PROVIDER = "openai"
const JUDGE_MAX_RETRIES = 10
const JOINT_K_VALUES = [5, 10]

/** How this corpus is shown to the reader: each retrieved entry is headed by the id and the time of its item */
const CONTEXT_OPTIONS: ContextOptions = {
  id_field: "itemId",
  date_label: "item time",
  memory_title: "Memories",
  excerpt_title: "Item excerpts",
}

/**
 * `memory_text` -> fields of the authors' MediaTextConfig. Emails use their default EmailTextConfig in both.
 * "short_caption" is the field set of the canonical mem0 script (scripts/QA_Agent/mem0/run.sh:
 * --no-include-caption --no-include-ocr-text --no-include-tags).
 */
const MEMORY_TEXT: Record<string, Partial<MediaTextConfig>> = {
  sgm: {},
  short_caption: { include_caption: false, include_ocr_text: false, include_tags: false },
}

/** reader_prompt = "neutral": without the sentence on how to write a time of day, which was written after looking at how reference answers write times */
const READER_TEMPLATE_NEUTRAL = READER_TEMPLATE.replace(TIME_RULE, "")

/** "Today is April 7, 2022." / "The current date is July 18, 2023." at the start of some questions */
const STATED_TODAY = new PyPattern(
  String.raw`\b(?:today is|the current date is)\s+([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b`,
  { ignoreCase: true }
)
const MONTH_LIST = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
]
const MONTH_NUMBERS: Record<string, number> = {
  ...Object.fromEntries(MONTH_LIST.map((m, i) => [m, i + 1])),
  ...Object.fromEntries(MONTH_LIST.map((m, i) => [m.slice(0, 3), i + 1])),
  sept: 9,
}

/** The date a question says it is asked on, as YYYY-MM-DD, or null. Read from the question text only. */
export function statedToday(question: string): string | null {
  const m = STATED_TODAY.search(question)
  if (!m || !Object.hasOwn(MONTH_NUMBERS, m[1].toLowerCase())) return null
  try {
    const d = pyDate(pyInt(m[3]), MONTH_NUMBERS[m[1].toLowerCase()], pyInt(m[2]))
    return `${String(d.year).padStart(4, "0")}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`
  } catch {
    return null
  }
}

const ANSWER_MARKER = new PyPattern(String.raw`^[ \t>*_#-]*answer[ \t*_]*:[ \t*_]*`, {
  ignoreCase: true,
  multiline: true,
})
const ITEM_TIME = new PyPattern(String.raw`\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}([+-]\d{2}:\d{2})?`)

/** The text after the last line-initial "Answer:" marker; the whole response if there is none. */
export function extractFinalAnswer(answerText: string): string {
  const text = pyStrip(answerText)
  const matches = ANSWER_MARKER.finditer(text)
  if (matches.length) {
    const last = matches[matches.length - 1]
    const final = pyStrip(pyStrip(pyStrip(text.slice(last.index + last[0].length)), "*`"))
    if (final) return final
  }
  return text
}

interface ItemTime {
  /** Milliseconds since the epoch, for ordering */
  ms: number
  /** `strftime("%Y-%m-%dT%H:%M:%SZ")` */
  iso: string
}

/**
 * '2022-07-03 21:07:45' (emails, photos: no zone) or '2022-05-02 16:28:54+00:00' (videos). A value with an
 * offset is converted to UTC; a value without one is taken as written. This is the rule the authors' MemoryOS
 * and SimpleMem baselines use to put the three sources on one time line.
 */
export function parseItemTime(value: unknown): ItemTime {
  if (typeof value !== "string" || !ITEM_TIME.fullmatch(pyStrip(value))) {
    throw new Error(`unexpected ATM-Bench timestamp format: ${JSON.stringify(value)}`)
  }
  const s = pyStrip(value)
  const [y, mo, d, h, mi, se] = [
    s.slice(0, 4),
    s.slice(5, 7),
    s.slice(8, 10),
    s.slice(11, 13),
    s.slice(14, 16),
    s.slice(17, 19),
  ].map(Number)
  pyDate(y, mo, d)
  if (h > 23 || mi > 59 || se > 59)
    throw new Error(`unexpected ATM-Bench timestamp: ${JSON.stringify(value)}`)
  const t = new Date(0)
  t.setUTCFullYear(y, mo - 1, d)
  t.setUTCHours(h, mi, se, 0)
  if (s.length > 19) {
    const sign = s[19] === "-" ? -1 : 1
    t.setTime(
      t.getTime() - sign * (Number(s.slice(20, 22)) * 60 + Number(s.slice(23, 25))) * 60_000
    )
  }
  const ms = t.getTime()
  const p = (n: number, w = 2) => String(n).padStart(w, "0")
  const iso = `${p(t.getUTCFullYear(), 4)}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}T${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}Z`
  return { ms, iso }
}

/**
 * The corpus item id, with any character outside [A-Za-z0-9_-] replaced by '-'. Item ids are the file names of
 * the photos and videos (`20220703_210745`) and the ids in emails.json (`email202201010001`). 23 photo file
 * names end in a suffix such as `(0)`; only those are changed, and none of them is evidence for any question.
 * The exact item id is always in the document text and in `itemId`.
 */
export function documentId(itemId: string): string {
  return itemId.replace(/[^A-Za-z0-9_-]/gu, "-")
}

/** `Path(path).stem`: the last path component without its last suffix */
function pathStem(path: string): string {
  const name = path.replace(/\/+$/, "").split("/").pop() ?? ""
  const i = name.lastIndexOf(".")
  return i > 0 && i < name.length - 1 ? name.slice(0, i) : name
}

function resultItemId(result: Record<string, any>): string | null {
  const document = (result.included || {}).document || {}
  for (const meta of [result.metadata, document.metadata]) {
    if (meta && typeof meta === "object" && !Array.isArray(meta) && meta.itemId)
      return String(meta.itemId)
  }
  return null
}

/**
 * Ranked, de-duplicated item ids of a result list, and the number of results with no recoverable id. Several
 * results can come from one item, so ids are de-duplicated keeping the first (highest) rank, as the authors do
 * for chunk-level hits (Mempalace/data_adapter.py, search_results_to_item_ids).
 */
export function retrievedItemIds(results: Record<string, any>[]): [string[], number] {
  const ordered: string[] = []
  const seen = new Set<string>()
  let unknown = 0
  for (const result of results) {
    const itemId = resultItemId(result)
    if (itemId === null) unknown += 1
    else if (!seen.has(itemId)) {
      seen.add(itemId)
      ordered.push(itemId)
    }
  }
  return [ordered, unknown]
}

/** A judge call failing at HTTP level, kept so that the question stops instead of counting it as an attempt */
interface JudgeState {
  calls: JudgeCall[]
  error: unknown
}

export class AtmBenchProtocol implements BenchmarkProtocol {
  readonly name = "atm_bench"
  readonly questionSet: string
  readonly memoryText: string
  readonly readerPrompt: string
  private readonly maxItems: number | null
  private readonly judgeOverride: string | null
  private readonly questionsPath: string
  private readonly corpusPaths: Record<string, string>
  private readonly mediaTextConfig: MediaTextConfig
  readonly officialJudgeModel: string
  readonly officialEvalArgv: string[]
  readonly retrievalKValues: number[]
  readonly judgeConfig: JudgeConfig
  private loaded: { units: ProtocolUnit[]; questions: ProtocolQuestion[] } | null = null

  constructor(cfg: Record<string, unknown>) {
    this.questionSet = (cfg.question_set as string) ?? "full"
    if (!Object.hasOwn(QUESTION_FILES, this.questionSet)) {
      throw new Error(
        `[benchmark].question_set must be one of ['full', 'hard'], got '${this.questionSet}'`
      )
    }
    this.memoryText = (cfg.memory_text as string) ?? "sgm"
    if (!Object.hasOwn(MEMORY_TEXT, this.memoryText)) {
      throw new Error(
        `[benchmark].memory_text must be one of ['sgm', 'short_caption'], got '${this.memoryText}'`
      )
    }
    this.readerPrompt = (cfg.reader_prompt as string) ?? "ours"
    if (!READER_PROMPTS.includes(this.readerPrompt)) {
      throw new Error(
        `[benchmark].reader_prompt must be one of ['ours', 'neutral', 'authors'], got '${this.readerPrompt}'`
      )
    }
    this.maxItems = (cfg.max_items as number) ?? null
    this.judgeOverride = (cfg.judge_model_override as string) ?? null
    for (const path of [...EXECUTED, ...CITED]) official.ensure(CODE, path)
    this.questionsPath = official.ensure(DATA, QUESTION_FILES[this.questionSet])
    this.corpusPaths = {
      email: official.ensure(DATA, EMAILS),
      image: official.ensure(DATA, IMAGES),
      video: official.ensure(DATA, VIDEOS),
    }
    this.mediaTextConfig = mediaTextConfig(MEMORY_TEXT[this.memoryText])

    // The command the authors' baseline scripts run for evaluation (common_eval.sh), reduced to the flags that
    // affect scoring.
    const script = readFileSync(official.localPath(CODE, EVAL_SCRIPT), "utf8")
    const model = new PyPattern(String.raw`^JUDGE_MODEL_GPT="\$\{JUDGE_MODEL_GPT:-([\w.-]+)\}"`, {
      multiline: true,
    }).search(script)
    const effort = new PyPattern(String.raw`--judge-reasoning-effort (\w+)`).search(script)
    const kValues = new PyPattern(
      String.raw`^RETRIEVAL_K_VALUES="\$\{RETRIEVAL_K_VALUES:-([\d,]+)\}"`,
      { multiline: true }
    ).search(script)
    if (
      !(
        model &&
        effort &&
        kValues &&
        script.includes("--judge-provider openai") &&
        script.includes("--metrics em atm")
      )
    ) {
      throw new official.PinError(
        `${EVAL_SCRIPT} no longer contains the evaluation flags this adapter reads`
      )
    }
    this.officialJudgeModel = model[1]
    this.officialEvalArgv = [
      "--metrics",
      "em",
      "atm",
      "--judge-provider",
      JUDGE_PROVIDER,
      "--judge-model",
      model[1],
      "--judge-reasoning-effort",
      effort[1],
    ]
    this.retrievalKValues = kValues[1].split(",").map(pyInt)
    this.judgeConfig = {
      model: this.judgeOverride || model[1],
      max_tokens: EVALUATOR_LLM_JUDGE.max_tokens,
      temperature: EVALUATOR_LLM_JUDGE.temperature,
      reasoning_effort: effort[1],
      fallback_model: EVALUATOR_LLM_JUDGE.fallback_model,
      fallback_after_retries: EVALUATOR_LLM_JUDGE.fallback_after_retries,
    }
  }

  /** The request the authors' judge client builds for `model`, without its input. Nothing is sent. */
  private judgeRequest(model: string): Record<string, unknown> {
    const { input: _input, ...rest } = judgeRequestBody({ ...this.judgeConfig, model }, "")
    return rest
  }

  private readerPrompts(): [string, string] {
    if (this.readerPrompt === "authors") return [AUTHORS_SYSTEM, AUTHORS_USER_TEXT]
    return [
      READER_SYSTEM,
      this.readerPrompt === "neutral" ? READER_TEMPLATE_NEUTRAL : READER_TEMPLATE,
    ]
  }

  provenance(): Record<string, unknown> {
    const [systemPrompt, userTemplate] = this.readerPrompts()
    return {
      paper: "arXiv:2603.01990",
      dataset: official.provenance(DATA, [
        QUESTION_FILES.full,
        QUESTION_FILES.hard,
        EMAILS,
        IMAGES,
        VIDEOS,
      ]),
      official_evaluation: official.provenance(CODE, EXECUTED),
      official_references_read_not_executed: official.provenance(CODE, CITED),
      question_set: this.questionSet,
      official_protocol: {
        metric:
          "QS: number = exact match after normalisation, list_recall = Jaccard, open_end = LLM judge",
        scoring: "run_atm() of the pinned evaluate_qa.py, ported, on one question at a time",
        aggregation:
          "summarize_atm() from the pinned evaluate_qa.py: mean over all questions, and per question type",
        evaluation_command_flags: this.officialEvalArgv,
        judge_model: this.officialJudgeModel,
        judge_fallback_model: this.judgeConfig.fallback_model,
        judge_fallback_after_failed_attempts: this.judgeConfig.fallback_after_retries,
        judge_max_attempts: JUDGE_MAX_RETRIES,
        judge_prompt: "build_judge_prompt() with LLM_JUDGE_PROMPT from the pinned config.py",
        judge_prompt_sha256: sha256Text(LLM_JUDGE_PROMPT),
        judge_api:
          "OpenAI Responses API; the body sent is exactly what the authors' client passes to responses.create",
        judge_request_as_official_code_builds_it: this.judgeRequest(this.officialJudgeModel),
        judge_fallback_request_as_official_code_builds_it: this.judgeRequest(
          this.judgeConfig.fallback_model
        ),
        label_rule: "parse_judge_response(); correct when str(accuracy).lower() == 'true'",
        retrieval_metrics:
          "compute_metrics() and compute_joint_accuracy() from the pinned evaluate_retrieval scripts",
      },
      harness_rules: {
        judge_http_failure:
          "A judge call that fails at HTTP level (after the transport's retries) stops that question until the judge " +
          "stage is resumed. The authors' loop would count it as a failed attempt (fallback model after 3, answer " +
          "scored wrong after 10). Deliberate: an outage must not change which model judged a question, or become a verdict.",
        judge_empty_reply_or_refusal:
          "handled by the authors' loop as written (retry; fallback model after 3 empty replies or at once on a " +
          "refusal); recorded per question and counted in results.judge",
        judge_pacing:
          "the authors' 10 s pause between judge calls is not applied; the harness rate limiter paces calls",
      },
      memory_text: {
        mode: this.memoryText,
        rendered_by:
          "format_media_text() / format_email_text() from the pinned memqa/retrieve/utils.py",
        media_fields: Object.fromEntries(MEDIA_FIELDS.map((f) => [f, this.mediaTextConfig[f]])),
        email_fields: Object.fromEntries(EMAIL_FIELDS.map((f) => [f, true])),
        captions:
          "the authors' precomputed image_batch_results.json and video_batch_results.json (Qwen3-VL-2B-Instruct)",
      },
      free_choices: {
        reader_prompt: this.readerPrompt,
        reader_prompt_source:
          this.readerPrompt !== "authors"
            ? "this adapter"
            : `PROMPTS['SYSTEM'] and PROMPTS['USER_TEXT'] of the pinned ${AUTHORS_PROMPTS}, verbatim; ` +
              "the retrieved context stands where the authors put their evidence text",
        reader_system_prompt: systemPrompt,
        reader_prompt_template: userTemplate,
        reader_prompt_sha256: sha256Text(systemPrompt + "\n" + userTemplate),
        reader_sees_question_type: false,
        hypothesis:
          this.readerPrompt !== "authors"
            ? "text after the last line-initial 'Answer:' in the reader's response"
            : "the reader's whole response, stripped",
        context_options: { ...CONTEXT_OPTIONS },
        supporting_context: SUPPORTING_CONTEXT,
        namespaces: "one, for the whole archive; identical for question_set full and hard",
        document_id: "corpus item id, characters outside [A-Za-z0-9_-] replaced by '-'",
        document_order: "oldest first by item timestamp",
        document_date:
          "item timestamp; values without a zone (emails, photos) are sent as written with a Z suffix",
      },
    }
  }

  deviations(): string[] {
    const out: string[] = []
    if (this.judgeOverride)
      out.push(
        `Judge model overridden to ${this.judgeOverride}; the official judge is ${this.officialJudgeModel}.`
      )
    if (this.maxItems !== null) {
      out.push(
        `PARTIAL CORPUS: only the ${this.maxItems} oldest items were ingested (benchmark.max_items, a test setting); ` +
          "the score is not a benchmark result."
      )
    }
    return out
  }

  private read(path: string): Record<string, any>[] {
    return JSON.parse(readFileSync(path, "utf8"))
  }

  /** One document per memory item, oldest first. Reads the corpus files only; never the question files. */
  corpus(): ProtocolDoc[] {
    const rows: { when: number; index: number; doc: ProtocolDoc }[] = []
    const add = (itemId: string, kind: string, timestamp: string, text: string) => {
      const { ms, iso } = parseItemTime(timestamp)
      // `sessionDate` / `sessionDateISO` are the keys the context formatter reads for the time shown with a result
      // and for chronological ordering. Here they hold the item's own timestamp.
      rows.push({
        when: ms,
        index: rows.length,
        doc: {
          id: documentId(itemId),
          content: text,
          date: iso,
          metadata: { itemId, itemType: kind, sessionDate: timestamp, sessionDateISO: iso },
        },
      })
    }
    // Same order as the authors' build_retrieval_items: emails, images, videos, each in file order
    const emailConfig = emailTextConfig()
    for (const entry of this.read(this.corpusPaths.email))
      add(String(entry.id), "email", entry.timestamp, formatEmailText(entry, emailConfig))
    for (const [kind, key] of [
      ["image", "image_path"],
      ["video", "video_path"],
    ]) {
      for (const entry of this.read(this.corpusPaths[kind])) {
        const itemId = pathStem(String(entry[key])) // the authors' rule: the id is the file name without extension
        add(
          itemId,
          kind,
          entry.timestamp,
          formatMediaText(entry, itemId, kind, this.mediaTextConfig)
        )
      }
    }
    rows.sort((a, b) => a.when - b.when || a.index - b.index) // oldest first; ties keep the authors' order
    let docs = rows.map((r) => r.doc)
    for (const [label, values] of [
      ["item", docs.map((d) => d.metadata.itemId as string)],
      ["document", docs.map((d) => d.id)],
    ] as const) {
      if (new Set(values).size !== values.length)
        throw new Error(`duplicate ${label} ids in the ATM-Bench corpus`)
    }
    if (this.maxItems !== null) docs = docs.slice(0, this.maxItems)
    return docs
  }

  load(): { units: ProtocolUnit[]; questions: ProtocolQuestion[] } {
    if (!this.loaded) {
      const unit: ProtocolUnit = {
        key: UNIT_KEY,
        docs: this.corpus(),
        supportingContext: SUPPORTING_CONTEXT,
        meta: {},
      }
      const questions: ProtocolQuestion[] = this.read(this.questionsPath).map((entry) => ({
        qid: String(entry.id),
        unit: UNIT_KEY,
        text: entry.question,
        gold: entry.answer,
        qtype: entry.qtype,
        questionDate: null,
        meta: { question_set: this.questionSet, evidence_ids: [...entry.evidence_ids] },
      }))
      const unknown = [...new Set(questions.map((q) => q.qtype))]
        .filter((t) => !QTYPES.includes(t))
        .sort()
      if (unknown.length)
        throw new Error(
          `unexpected ATM-Bench question types: [${unknown.map((t) => `'${t}'`).join(", ")}]`
        )
      this.loaded = { units: [unit], questions }
    }
    return { units: [...this.loaded.units], questions: [...this.loaded.questions] }
  }

  searchQuery(q: ProtocolQuestion): string {
    return q.text
  }

  /**
   * Used only when a run opts into the reference-date header: the date the question itself states ("Today is
   * April 7, 2022."). Questions that state none fall back to the latest item in the archive.
   */
  referenceDate(q: ProtocolQuestion): string | null {
    return statedToday(q.text)
  }

  contextOptions(): ContextOptions {
    return { ...CONTEXT_OPTIONS }
  }

  answerRequest(q: ProtocolQuestion, contextIn: string, profile: string | null): AnswerRequest {
    // Only the question text is used: not the question type, the gold answer or anything in q.meta
    const context = profile ? `## User profile\n${profile}\n\n${contextIn}` : contextIn
    const [system, template] = this.readerPrompts()
    const prompt =
      this.readerPrompt === "authors"
        ? pyFormat(template, [], { question: q.text, evidence: context })
        : pyFormat(template, [], { context, question: q.text })
    return {
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
      params: { temperature: 0, max_tokens: 1000 },
    }
  }

  hypothesis(_q: ProtocolQuestion, answerText: string): string {
    // The authors' answerer is told to respond with only the answer
    if (this.readerPrompt === "authors") return pyStrip(answerText)
    // The official scorers compare the answer string itself, so the reader's working is dropped and its final
    // answer line is scored
    return extractFinalAnswer(answerText)
  }

  async judge(q: ProtocolQuestion, hypothesis: string, chat: JudgeChat): Promise<JudgeOutcome> {
    const state: JudgeState = { calls: [], error: null }
    // Stands where the authors' client calls `OpenAI().responses.create(**kwargs)`: the same body goes to the
    // Responses API through the recorded judge call, and the reply is handed back in the two attributes their
    // code reads (`output_text`, as the SDK aggregates it, and the raw `output` items, where it looks for a refusal)
    const create = async (body: Record<string, unknown>): Promise<JudgeResponse> => {
      let res
      try {
        res = await chat({
          api: "responses",
          body: { ...body },
          tags: { judge_attempt: state.calls.length + 1 },
        })
      } catch (exc) {
        state.error = exc
        throw exc
      }
      state.calls.push(callToJudgeCall(res))
      const output = res.raw && typeof res.raw === "object" ? res.raw.output : undefined
      return { output_text: res.text, output: Array.isArray(output) ? output : [] }
    }
    const qa = { id: q.qid, question: q.text, answer: q.gold, qtype: q.qtype }
    const row = await runAtm(
      qa,
      hypothesis,
      { ...this.judgeConfig },
      JUDGE_MAX_RETRIES,
      create,
      (exc) => exc === state.error
    )
    const failed = Boolean(row.failed)
    const officialRow = Object.fromEntries(
      Object.entries(row).filter(([k]) => !["question", "ground_truth", "prediction"].includes(k))
    )
    const detail: Record<string, unknown> = { metric: row.metric, official_row: officialRow }
    if (row.metric === "llm") {
      Object.assign(detail, {
        judge_model_requested: this.judgeConfig.model,
        judge_model_used: row.judge_model ?? null,
        judge_attempts: state.calls.length,
        judge_fallback_model_used: Boolean(row.fallback_model_used),
        judge_fallback_trigger: row.fallback_trigger ?? null,
        judge_parse_fallback: Boolean(row.parse_fallback),
        judge_failed: failed,
      })
    }
    return {
      score: coerceAccuracy(row.accuracy),
      label: failed ? "judge_failed" : row.accuracy,
      detail,
      calls: state.calls,
    }
  }

  /**
   * What `aggregate` needs from a trace beyond the judge outcome: the item ids search returned, in rank order.
   * Built the same way when scoring and when verifying.
   */
  rowExtras(trace: Trace): Record<string, unknown> {
    const search = trace.search || {}
    const [ids, missing] = retrievedItemIds((search.response || {}).results || [])
    return {
      retrieved_item_ids: ids,
      n_results_without_item_id: missing,
      search_limit: (search.request || {}).limit ?? null,
    }
  }

  aggregate(rows: ScoreRow[]): Record<string, unknown> {
    const summary = summarizeAtm(rows.map((r) => ({ qtype: r.qtype, accuracy: r.score })))
    const judged = rows.map((r) => r.detail || {}).filter((d) => d.metric === "llm")
    const count = (pred: (d: Record<string, any>) => boolean) => judged.filter(pred).length
    return {
      question_set: this.questionSet,
      qs: summary.accuracy,
      n: summary.count,
      score_sum: summary.correct,
      by_question_type: summary.by_qtype,
      // Never silent: how often the judge left its primary path
      judge: {
        n_llm_judged: judged.length,
        n_fallback_model_used: count((d) => Boolean(d.judge_fallback_model_used)),
        n_more_than_one_attempt: count((d) => (d.judge_attempts ?? 1) > 1),
        n_response_parsed_by_fallback_rule: count((d) => Boolean(d.judge_parse_fallback)),
        n_failed_scored_zero: count((d) => Boolean(d.judge_failed)),
      },
      retrieval: this.retrieval(rows),
      headline: "qs",
    }
  }

  /**
   * Rows in the format of the authors' retrieval_recall_details.json. Evidence ids come from the question's meta,
   * which stays on this machine: it is not part of the search query, the reader prompt or any document.
   */
  static retrievalDetails(
    rows: ScoreRow[]
  ): { id: string; gt_evidence_ids: string[]; retrieval_ids: string[] }[] {
    return rows.map((r) => ({
      id: r.qid,
      gt_evidence_ids: [...((r.meta || {}).evidence_ids || [])],
      retrieval_ids: [...(r.retrieved_item_ids as string[])],
    }))
  }

  /**
   * Recall@k and Joint@k exactly as the authors' scripts compute them, for k up to the search depth. Null when
   * the rows carry no search results (rows built without `rowExtras`).
   */
  retrieval(rows: ScoreRow[]): Record<string, unknown> | null {
    if (!rows.length || rows.some((r) => !("retrieved_item_ids" in r))) return null
    const details = AtmBenchProtocol.retrievalDetails(rows)
    const depths = details.map((d) => d.retrieval_ids.length)
    const limits = new Set(rows.map((r) => r.search_limit ?? null))
    const limit = limits.size === 1 ? [...limits][0] : null
    const depth = Number.isInteger(limit) ? (limit as number) : Math.max(...depths)
    const recallK = this.retrievalKValues.filter((k) => k <= depth)
    const jointK = JOINT_K_VALUES.filter((k) => k <= depth)
    const scores = Object.fromEntries(rows.map((r) => [r.qid, { accuracy: r.score }]))
    return {
      search_limit: limit,
      max_rank_reported: depth,
      unit_of_retrieval: "distinct corpus items among the returned results, in rank order",
      mean_distinct_items_retrieved: depths.reduce((a, b) => a + b, 0) / depths.length,
      n_results_without_item_id: rows.reduce(
        (a, r) => a + ((r.n_results_without_item_id as number) ?? 0),
        0
      ),
      recall: { k_values: recallK, ...computeMetrics(details, recallK) },
      joint: { k_values: jointK, ...computeJointAccuracy(details, scores, jointK) },
      definitions: {
        "recall@k":
          "as the authors' code computes it (comprehensive_eval.compute_metrics): for each question, the fraction of " +
          "its evidence items among the top k retrieved items; then the mean over questions. Not a hit rate.",
        "recall@gt": "the same with k = the number of evidence items of the question",
        "hit@1": "share of questions whose first retrieved item is evidence",
        "joint_partial@k":
          "as the authors' code computes it (joint_accuracy.compute_joint_accuracy): mean over questions of " +
          "[score > 0] x recall@k; any non-zero score counts as correct",
        "joint_strict@k":
          "the same function: share of questions with score > 0 and every evidence item in the top k",
      },
    }
  }

  /**
   * Write the run in the authors' own file formats so their scripts can re-check it.
   *
   * `official/predictions.jsonl` is the input format of evaluate_qa.py. `official/eval/llm_judge_<model>.json` is
   * that script's own cache of judge verdicts; with it in place the script recomputes every `number` and
   * `list_recall` score and the aggregate without calling a model. Delete it to have their script judge again.
   * `official/retrieval_recall_details.json` is the input format of their two retrieval scripts
   * (comprehensive_eval.py, joint_accuracy.py), whose metrics are already in the run's results.
   */
  exportOfficial(runDir: string, traces: Trace[]): Record<string, unknown> {
    const out = join(runDir, "official")
    const evalDir = join(out, "eval")
    mkdirSync(evalDir, { recursive: true })
    const tag = safeFilename(this.judgeConfig.model)
    const predictions = join(out, "predictions.jsonl")
    const cache = join(evalDir, `llm_judge_${tag}.json`)
    const retrieval = join(out, "retrieval_recall_details.json")
    const dumps = (value: unknown, indent?: number) =>
      pyJsonDumps(value, { ensureAscii: false, indent })

    writeFileSync(
      predictions,
      traces.map((t) => dumps({ id: t.qid, answer: t.hypothesis }) + "\n").join("")
    )
    const verdicts: Record<string, unknown>[] = []
    for (const t of traces) {
      if (t.qtype !== QTYPE_OPEN) continue
      const row: Record<string, unknown> = { ...((t.judge.detail || {}).official_row || {}) }
      const failed = row.failed
      delete row.failed
      if (failed || !("accuracy" in row)) {
        // No verdict exists (the search failed, or every judge attempt came back empty). The harness scored 0. A
        // row marked "failed" would make the authors' script call the judge again.
        row.harness_note = `no judge verdict (${pyStr(t.judge.label)}); scored 0 by the harness`
      }
      verdicts.push({
        id: t.qid,
        question: t.question,
        ground_truth: t.gold,
        prediction: t.hypothesis,
        qtype: t.qtype,
        accuracy: false,
        ...row,
      })
    }
    writeFileSync(cache, dumps(verdicts, 2))
    const details = traces.map((t) => ({
      id: t.qid,
      question: t.question,
      gt_evidence_ids: [...((t.meta || {}).evidence_ids || [])],
      retrieval_ids: this.rowExtras(t).retrieved_item_ids,
    }))
    writeFileSync(retrieval, dumps(details, 2))

    const officialQuestions = this.read(this.questionsPath)
    const asked = new Set(traces.map((t) => t.qid as string))
    let groundTruth = this.questionsPath
    const files = [predictions, cache, retrieval]
    const all = new Set(officialQuestions.map((e) => String(e.id)))
    if (asked.size !== all.size || [...asked].some((id) => !all.has(id))) {
      // A subset run: the authors' script scores every entry it is given
      groundTruth = join(out, "ground_truth_subset.json")
      writeFileSync(
        groundTruth,
        dumps(
          officialQuestions.filter((e) => asked.has(String(e.id))),
          2
        )
      )
      files.push(groundTruth)
    }
    const root = dirname(dirname(official.localPath(CODE, PACKAGE_INIT)))
    const script = official.localPath(CODE, EVAL)
    const quoted = official.shellPath
    const command =
      `PYTHONPATH=${quoted(root)} python ${quoted(script)} --ground-truth ${quoted(groundTruth)} ` +
      `--predictions ${quoted(predictions)} ` +
      `--output-dir ${quoted(evalDir)} --metrics atm --judge-provider ${JUDGE_PROVIDER} ` +
      `--judge-model ${this.judgeConfig.model} --judge-reasoning-effort ${this.judgeConfig.reasoning_effort}`
    return {
      files: files.map((f) => relative(runDir, f)),
      recheck: command,
      recheck_output: relative(runDir, join(evalDir, `atm_${tag}_summary.json`)),
      recheck_note:
        "Needs the authors' requirements (requests, tqdm). Uses the recorded judge verdicts and calls no model; delete " +
        `${relative(runDir, cache)} first to have the authors' script judge the open_end answers again (needs OPENAI_API_KEY).`,
    }
  }
}
