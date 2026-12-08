/**
 * LoCoMo (Maharana et al., ACL 2024, arXiv 2402.17753), the `locomo10.json` release, under a published
 * protocol.
 *
 * LoCoMo is reported in two ways that want differently shaped answers, so a run uses one or the other,
 * chosen by `[benchmark].protocol`, and never blends them. PROTOCOL.md beside this file is the reviewer's
 * version of this text.
 *
 * protocol = "official_f1" (default): the authors' own metric.
 * - Data: `data/locomo10.json`, pinned by commit and sha256. All 1,986 questions are asked: categories 1
 *   multi-hop (282), 2 temporal (321), 3 open-domain (96), 4 single-hop (841), 5 adversarial (446).
 * - Reader prompt: the authors' `QA_PROMPT` / `QA_PROMPT_CAT_5` and question suffixes from the pinned
 *   `gpt_utils.py`, assembled as that file does for its retrieval-augmented setting:
 *   `context + '\n\n' + QA_PROMPT.format(question)`, with no preamble. Generation at temperature 0 with 32
 *   answer tokens, one question per call. The retrieval query is the bare question, as in the script.
 * - Post-processing: the response is stripped; category 5 responses go through the authors'
 *   `get_cat_5_answer`.
 * - Scoring: the authors' `eval_question_answering` from the pinned `evaluation.py` (normalisation, Porter
 *   stemming, token F1 for categories 2/3/4, multi-answer F1 for category 1, the "not mentioned" check for
 *   category 5), then `round(score, 3)` as `evaluate_qa.py` stores it. No judge model and no judge call.
 * - Aggregation: as `evaluation_stats.analyze_aggr_acc`: per-category mean and overall = sum of all scores
 *   / number of questions, category 5 included.
 *
 * protocol = "llm_judge_mem0": NOT the official metric. It is the "J" score from Mem0's paper (arXiv
 * 2504.19413) that most memory vendors report: an LLM judge over categories 1-4 only (1,540 questions;
 * category 5 is not asked), with the prompt, model (gpt-4o-mini), temperature 0, JSON response format and
 * label parsing of Mem0's pinned `llm_judge.py`. `[benchmark].judge_runs` repeats the judge call per
 * question; the per-question score is the mean of its labels.
 *
 * What the official protocol leaves free: the memory system and how the conversation is fed to it, and the
 * reader model. Under "llm_judge_mem0" the reader prompt is free as well.
 *
 * Three things in the official code cannot be followed as written; each is handled in the least inventive
 * way and recorded in `provenance().necessities`: the category 5 answer key, the unseeded category 5 option
 * order, and the absence of a timezone on session dates.
 */

import { createHash } from "crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs"
import { join } from "path"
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
import {
  npMean,
  npRound,
  pyFormat,
  pyJsonDumps,
  pyJsonLoads,
  pyLen,
  pyRepr,
  pyRound,
  pySplit,
  pyDict,
  PY_WS,
  pyStr,
  pyStrip,
  pySum,
} from "../../protocol/pycompat"
import { porterStem } from "./porter"
import { notAfterClass } from "../../protocol/pyre"
import { WORD_CHARS } from "./word-chars"
import {
  ACCURACY_PROMPT,
  CAT2_SUFFIX,
  CAT5_NOT_MENTIONED,
  CAT5_TEMPLATE,
  JUDGE_READER_SYSTEM,
  JUDGE_READER_TEMPLATE,
  JUDGE_READER_TEMPLATE_NEUTRAL,
  QA_PROMPT,
  QA_PROMPT_CAT_5,
  RECHECK_SNIPPET,
  SUPPORTING_CONTEXT,
} from "./protocol-prompts"

const DATA = ["locomo", "data/locomo10.json"] as const
const EVAL = ["locomo", "task_eval/evaluation.py"] as const
const GEN = ["locomo", "task_eval/gpt_utils.py"] as const
const STATS = ["locomo", "task_eval/evaluation_stats.py"] as const
const DRIVER = ["locomo_driver", "task_eval/evaluate_qa.py"] as const
const CLIENT = ["locomo_driver", "global_methods.py"] as const
const RAG_SCRIPT = ["locomo_driver", "scripts/evaluate_rag_gpts.sh"] as const
const MEM0_JUDGE = ["mem0_locomo_judge", "evaluation/metrics/llm_judge.py"] as const
const MEM0_UTILS = ["mem0_locomo_support", "mem0/memory/utils.py"] as const
const MEM0_EVALS = ["mem0_locomo_support", "evaluation/evals.py"] as const
const MEM0_SCORES = ["mem0_locomo_support", "evaluation/generate_scores.py"] as const

const PROTOCOLS = ["official_f1", "llm_judge_mem0"]

/**
 * Category ids are the dataset's. The names follow the comments in the pinned evaluation.py ("multi-hop" for
 * 1, "adversarial" for 5, "single-hop, temporal, open-domain" for 2/3/4) and the paper's category sizes;
 * results are keyed by id so nothing depends on the names.
 */
const CATEGORY_NAMES: Record<number, string> = {
  1: "multi-hop",
  2: "temporal",
  3: "open-domain",
  4: "single-hop",
  5: "adversarial",
}
const CATEGORY_OF: Record<string, number> = Object.fromEntries(
  Object.entries(CATEGORY_NAMES).map(([c, n]) => [n, Number(c)])
)
/** The order analyze_aggr_acc sums and prints categories in */
const STATS_ORDER = [4, 1, 2, 3, 5]

/**
 * run_chatgpt(query, num_gen=1, num_tokens_request=32, temperature=0) in gpt_utils.py, which
 * global_methods.py sends as temperature / max_tokens. A run's [reader].params may override these for a model
 * that rejects them; the override is recorded in the manifest and in every trace.
 */
const OFFICIAL_READER_PARAMS = { temperature: 0, max_tokens: 32 }

/** The model and parameters of the one `client.chat.completions.create(...)` call in Mem0's evaluate_llm_judge */
export const MEM0_JUDGE_MODEL = "gpt-4o-mini"
const MEM0_JUDGE_PARAMS = { response_format: { type: "json_object" }, temperature: 0 }

/**
 * The official script draws the category 5 option order from an unseeded random.random(). Here the order is
 * a fixed function of the question id: "Not mentioned in the conversation" is option (a) when
 * sha256(f"{CAT5_ORDER_SEED}:{qid}") is even, otherwise option (b).
 */
const CAT5_ORDER_SEED = "smevals-locomo-cat5-order-v1"

const READER_TEMPLATES: Record<string, string> = {
  tuned: JUDGE_READER_TEMPLATE,
  neutral: JUDGE_READER_TEMPLATE_NEUTRAL,
}
const JUDGE_READER_PARAMS = { temperature: 0, max_tokens: 800 }

const MONTHS: Record<string, number> = Object.fromEntries(
  [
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
  ].map((m, i) => [m, i + 1])
)
/** Line-initial "Answer:" (Python re.IGNORECASE | re.MULTILINE: lines break at "\n" only) */
const ANSWER_LINE = /(?:^|(?<=\n))[ \t>*_#-]*answer[ \t]*:[ \t*_]*/giu

/** Mem0's extract_json: re.search(r"```(?:json)?\s*(.*?)\s*```", text, re.DOTALL) */
const CODE_BLOCK = new RegExp(`\`\`\`(?:json)?${PY_WS}*([\\s\\S]*?)${PY_WS}*\`\`\``)

/** '1:56 pm on 8 May, 2023' -> [2023, 5, 8, 13, 56]. The dataset carries no timezone. */
export function parseLocomoDate(value: string): [number, number, number, number, number] {
  const m = /^(\d{1,2}):(\d{2}) (am|pm) on (\d{1,2}) ([A-Z][a-z]+), (\d{4})$/.exec(pyStrip(value))
  if (!m || !(m[5] in MONTHS) || !(Number(m[1]) >= 1 && Number(m[1]) <= 12)) {
    throw new Error(`unexpected LoCoMo date format: ${pyRepr(value)}`)
  }
  const hour = (Number(m[1]) % 12) + (m[3] === "pm" ? 12 : 0)
  return [Number(m[6]), MONTHS[m[5]], Number(m[4]), hour, Number(m[2])]
}

/**
 * One session as sent to the memory system.
 *
 * The header is the one the authors' get_input_context writes ('DATE: ...' / 'CONVERSATION:'). A photo
 * caption is added whenever the turn has `blip_caption`, the condition gpt_utils.py uses. Only `speaker`,
 * `text` and `blip_caption` are used: the authors' context contains nothing else, and in particular not
 * `dia_id`, which is what the gold `evidence` lists point at.
 */
function sessionText(dateTime: string, turns: any[]): string {
  const lines = [`DATE: ${dateTime}`, "CONVERSATION:"]
  for (const turn of turns) {
    lines.push(`${pyStr(turn.speaker)}: ${pyStr(turn.text)}`)
    if ("blip_caption" in turn)
      lines.push(`[${pyStr(turn.speaker)} shared ${pyStr(turn.blip_caption)}]`)
  }
  return lines.join("\n")
}

/** Text after the last line-initial "Answer:" marker, or the whole response if there is none. */
export function finalAnswer(text: string): string {
  const matches = [...text.matchAll(ANSWER_LINE)]
  const last = matches[matches.length - 1]
  const tail = last ? pyStrip(text.slice(last.index! + last[0].length)) : ""
  return tail || pyStrip(text)
}

function notMentionedIsOptionA(qid: string): boolean {
  const hex = createHash("sha256").update(`${CAT5_ORDER_SEED}:${qid}`, "utf8").digest("hex")
  return parseInt(hex[hex.length - 1], 16) % 2 === 0
}

/** Mem0's extract_json: the content of a ```json fenced block, or the stripped text. */
export function extractJson(textIn: string): string {
  const text = pyStrip(textIn)
  const m = CODE_BLOCK.exec(text)
  return m ? m[1] : text
}

/** gpt_utils.get_cat_5_answer */
function getCat5Answer(modelPrediction: string, answerKey: Record<string, string>): string {
  const p = pyStrip(modelPrediction).toLowerCase()
  if (pyLen(p) === 1) return p.includes("a") ? answerKey.a : answerKey.b
  if (pyLen(p) === 3) return p.includes("(a)") ? answerKey.a : answerKey.b
  return p
}

// --------------------------------------------------------------------- evaluation.py (official F1)

/** string.punctuation */
const PUNCTUATION = new Set(Array.from("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"))
/** `\b(a|an|the|and)\b` of the `regex` module, with its `\w` */
const ARTICLES = new RegExp(`${notAfterClass(WORD_CHARS)}(?:a|an|the|and)(?![${WORD_CHARS}])`, "gu")

export function normalizeAnswer(sIn: string): string {
  let s = sIn.split(",").join("")
  s = s.toLowerCase()
  s = Array.from(s)
    .filter((ch) => !PUNCTUATION.has(ch))
    .join("")
  s = s.replace(ARTICLES, " ")
  return pySplit(s).join(" ")
}

/** evaluation.f1_score: token F1 over Porter-stemmed, normalised tokens. Returns int 0 when nothing overlaps. */
export function f1Score(prediction: string, groundTruth: string): number {
  const p = pySplit(normalizeAnswer(prediction)).map(porterStem)
  const g = pySplit(normalizeAnswer(groundTruth)).map(porterStem)
  const counts = new Map<string, number>()
  for (const t of g) counts.set(t, (counts.get(t) ?? 0) + 1)
  const seen = new Map<string, number>()
  for (const t of p) seen.set(t, (seen.get(t) ?? 0) + 1)
  let numSame = 0
  for (const [t, n] of seen) numSame += Math.min(n, counts.get(t) ?? 0)
  if (numSame === 0) return 0
  const precision = (1.0 * numSame) / p.length
  const recall = (1.0 * numSame) / g.length
  return (2 * precision * recall) / (precision + recall)
}

/** evaluation.f1: multi-answer F1, the mean over gold sub-answers of the best match among predicted ones. */
export function multiF1(prediction: string, groundTruth: string): number {
  const predictions = prediction.split(",").map((x) => pyStrip(x))
  const truths = groundTruth.split(",").map((x) => pyStrip(x))
  return npMean(
    truths.map((gt) => {
      let best = -Infinity
      for (const p of predictions) {
        const v = f1Score(p, gt)
        if (v > best) best = v
      }
      return best
    })
  )
}

/**
 * evaluation.eval_question_answering for one question, then `round(score, 3)` as evaluate_qa.py stores it.
 * Category 1 is a NumPy float there, so it is rounded the NumPy way.
 */
export function officialF1(
  category: number,
  answerIn: unknown,
  prediction: string
): { score: number; unrounded: number } {
  let answer = pyStr(answerIn)
  if (category === 3) answer = pyStrip(answer.split(";")[0])
  let raw: number
  let rounded: number
  if ([2, 3, 4].includes(category)) {
    raw = f1Score(prediction, answer)
    rounded = pyRound(raw, 3)
  } else if (category === 1) {
    raw = multiF1(prediction, answer)
    rounded = npRound(raw, 3)
  } else if (category === 5) {
    const lowered = prediction.toLowerCase()
    raw = lowered.includes("no information available") || lowered.includes("not mentioned") ? 1 : 0
    rounded = raw
  } else {
    throw new Error("ValueError")
  }
  return { score: rounded, unrounded: raw }
}

export class LoCoMoProtocol implements BenchmarkProtocol {
  readonly name = "locomo"
  readonly protocol: string
  private readonly judgeRuns: number
  private readonly judgeOverride: string | null
  private readonly readerPrompt: string
  private readonly readerTemplate: string
  private readonly dataPath: string

  constructor(settings: Record<string, any>) {
    this.protocol = settings.protocol ?? "official_f1"
    if (!PROTOCOLS.includes(this.protocol)) {
      throw new Error(
        `[benchmark].protocol must be one of ('official_f1', 'llm_judge_mem0'), got ${pyRepr(this.protocol)}`
      )
    }
    this.judgeRuns = settings.judge_runs ?? 1
    this.judgeOverride = settings.judge_model_override || null
    this.readerPrompt = settings.reader_prompt ?? "tuned"
    if (!(this.readerPrompt in READER_TEMPLATES)) {
      throw new Error(
        `[benchmark].reader_prompt must be one of ${pyRepr(Object.keys(READER_TEMPLATES))}, got ${pyRepr(this.readerPrompt)}`
      )
    }
    this.readerTemplate = READER_TEMPLATES[this.readerPrompt]
    if (
      typeof this.judgeRuns !== "number" ||
      !Number.isInteger(this.judgeRuns) ||
      this.judgeRuns < 1
    ) {
      throw new Error(
        `[benchmark].judge_runs must be a positive integer, got ${pyRepr(this.judgeRuns)}`
      )
    }
    if (this.protocol === "official_f1" && (this.judgeOverride || this.judgeRuns !== 1)) {
      throw new Error(
        "protocol 'official_f1' makes no judge call; remove judge_model_override / judge_runs"
      )
    }
    const pinned: (readonly [string, string])[] = [
      EVAL,
      GEN,
      STATS,
      DRIVER,
      CLIENT,
      RAG_SCRIPT,
      MEM0_JUDGE,
      MEM0_UTILS,
      MEM0_EVALS,
      MEM0_SCORES,
    ]
    for (const [source, path] of pinned) official.ensure(source, path)
    this.dataPath = official.ensure(...DATA)
  }

  // ---------------------------------------------------------------------------------------- provenance

  provenance(): Record<string, unknown> {
    const out: Record<string, any> = {
      paper: "arXiv:2402.17753 (ACL 2024)",
      protocol: this.protocol,
      dataset: official.provenance(DATA[0], [DATA[1]]),
      official_evaluation: [
        official.provenance(EVAL[0], [EVAL[1], GEN[1], STATS[1]]),
        official.provenance(DRIVER[0], [DRIVER[1], CLIENT[1], RAG_SCRIPT[1]]),
      ],
      official_protocol: {
        metric:
          "token F1 (categories 1-4) and 'not mentioned' selection (category 5); no judge model",
        questions: "all 1,986; categories 1-5",
        reader_prompt:
          "QA_PROMPT / QA_PROMPT_CAT_5 from the pinned gpt_utils.py: " +
          "context + '\\n\\n' + QA_PROMPT.format(question), as in its retrieval-augmented path",
        question_suffixes: {
          category_2: CAT2_SUFFIX,
          category_5: CAT5_TEMPLATE,
          category_5_correct_option: CAT5_NOT_MENTIONED,
        },
        reader_params: OFFICIAL_READER_PARAMS,
        retrieval_query: "the bare question",
        post_processing:
          "response.strip(); category 5 through get_cat_5_answer() from the pinned gpt_utils.py",
        scoring:
          "eval_question_answering() of the pinned evaluation.py, ported; round(score, 3) as in evaluate_qa.py",
        aggregation:
          "evaluation_stats.analyze_aggr_acc: per-category mean; overall = sum of scores / all questions, category 5 included",
      },
      necessities: [
        "Category 5 answer key: gpt_utils.py and evaluation.py read qa['answer'] for category 5, but 444 of " +
          "the 446 category 5 items in locomo10.json have only 'adversarial_answer', so the published script " +
          "raises KeyError. The option shown beside 'Not mentioned in the conversation' is qa['answer'] where " +
          "that key exists (2 items, as the script reads it) and qa['adversarial_answer'] otherwise (444 items).",
        "Category 5 option order: the script uses an unseeded random.random() < 0.5. The order here is a " +
          `fixed function of the question id (sha256 of '${CAT5_ORDER_SEED}:<qid>', even = 'Not mentioned' is ` +
          "option (a)) and is recorded per question in the trace.",
        "Session dates carry no timezone in the dataset. The wall-clock time is written unchanged in " +
          "ISO 8601 with a 'Z' suffix because the `date` field needs an offset; no conversion is applied.",
      ],
      free_choices: {
        ingestion:
          "one namespace per conversation; one document per session, oldest first; text = " +
          "'DATE:' / 'CONVERSATION:' header, '<speaker>: <text>' lines, '[<speaker> shared " +
          "<caption>]' after a turn with a photo caption. Not sent: dia_id, img_url, query, " +
          "questions, answers, evidence, categories, and the dataset's generated observations, " +
          "session summaries and event summaries.",
        supporting_context_template: SUPPORTING_CONTEXT,
        context_format:
          "protocol.context.format_context, placed where the official script puts retrieved text",
      },
    }
    if (this.protocol === "llm_judge_mem0") {
      out.community_protocol = {
        status: "NOT the official LoCoMo metric. Mem0's 'J' LLM-judge score (arXiv 2504.19413).",
        sources: [
          official.provenance(MEM0_JUDGE[0], [MEM0_JUDGE[1]]),
          official.provenance(MEM0_UTILS[0], [MEM0_UTILS[1], MEM0_EVALS[1], MEM0_SCORES[1]]),
        ],
        questions:
          "categories 1-4 only (1,540); category 5 is not asked, as evals.py and llm_judge.py skip it",
        judge: "evaluate_llm_judge() of the pinned llm_judge.py, ported",
        judge_model: MEM0_JUDGE_MODEL,
        judge_model_note:
          "an alias, as in the pinned file; each call records the model name and system fingerprint the provider returned, which through a router is the alias and not a dated snapshot",
        judge_params: MEM0_JUDGE_PARAMS,
        judge_prompt_sha256: sha256Text(ACCURACY_PROMPT),
        label_rule:
          "json.loads(extract_json(response))['label'] == 'CORRECT'; a response the pinned code " +
          "cannot parse (it would raise) is scored WRONG and counted",
        judge_runs: this.judgeRuns,
        aggregation:
          "generate_scores.py: mean per category and mean over all judged questions; " +
          "with judge_runs > 1, per-run accuracy and its mean and standard deviation",
      }
      Object.assign(out.free_choices, {
        reader_system_prompt: JUDGE_READER_SYSTEM,
        reader_prompt: this.readerPrompt,
        reader_prompt_template: this.readerTemplate,
        reader_prompt_sha256: sha256Text(JUDGE_READER_SYSTEM + "\n" + this.readerTemplate),
        reader_params: JUDGE_READER_PARAMS,
        hypothesis:
          "the text after the last line-initial 'Answer:' (the whole response if absent); the " +
          "judge is not shown the reader's reasoning",
      })
    }
    return out
  }

  deviations(): string[] {
    if (this.protocol === "official_f1") return []
    const out = [
      "COMMUNITY PROTOCOL, NOT THE OFFICIAL LoCoMo METRIC: answers are graded by Mem0's LLM judge " +
        `(${MEM0_JUDGE_MODEL}, pinned llm_judge.py) on categories 1-4 only (1,540 questions); the 446 category 5 ` +
        "questions are not asked. The official LoCoMo metric is token F1 over all 1,986 questions " +
        "(protocol = 'official_f1'). The two numbers are not comparable.",
      "The reader prompt under this protocol is this harness's own, not LoCoMo's QA_PROMPT.",
    ]
    if (this.judgeRuns !== 10) {
      out.push(
        `Judge runs per question: ${this.judgeRuns}. Mem0's paper reports the mean and standard deviation over 10 runs.`
      )
    }
    if (this.judgeOverride) {
      out.push(
        `Judge model overridden to ${this.judgeOverride}; the pinned llm_judge.py uses ${MEM0_JUDGE_MODEL}.`
      )
    }
    return out
  }

  // ---------------------------------------------------------------------------------------------- data

  /** [text, source key] of the option shown beside "Not mentioned". See provenance().necessities. */
  private cat5Option(qa: Record<string, unknown>): [string, string] {
    if ("answer" in qa) return [pyStr(qa.answer), "answer"]
    return [pyStr(qa.adversarial_answer), "adversarial_answer"]
  }

  private readData(): any[] {
    return pyJsonLoads(readFileSync(this.dataPath, "utf8")) as any[]
  }

  load(): { units: ProtocolUnit[]; questions: ProtocolQuestion[] } {
    const units: ProtocolUnit[] = []
    const questions: ProtocolQuestion[] = []
    for (const sample of this.readData()) {
      const key: string = sample.sample_id
      const conv = sample.conversation
      const speakers: string[] = [conv.speaker_a, conv.speaker_b]
      // A session is a `session_<n>` key holding turns. (conv-26 also has `session_<n>_date_time` keys with no
      // session; the authors' code ignores them in the same way.)
      const numbers = Object.keys(conv)
        .filter((k) => /^session_\d+$/.test(k) && truthy(conv[k]))
        .map((k) => Number(k.split("_")[1]))
        .sort((a, b) => a - b)
      const stamped = numbers.map((n) => ({
        t: parseLocomoDate(conv[`session_${n}_date_time`]),
        n,
      }))
      // Oldest first; ties keep session order
      stamped.sort((a, b) => {
        for (let k = 0; k < 5; k++) if (a.t[k] !== b.t[k]) return a.t[k] - b.t[k]
        return a.n - b.n
      })
      const turns = new Map<string, UnifiedMessage[]>()
      const docs: ProtocolDoc[] = stamped.map(({ t: [y, mo, d, h, mi], n }) => {
        const dateTime: string = conv[`session_${n}_date_time`]
        const p = (v: number, w = 2) => String(v).padStart(w, "0")
        const iso = `${p(y, 4)}-${p(mo)}-${p(d)}T${p(h)}:${p(mi)}:00Z`
        turns.set(
          `session-${p(n, 3)}`,
          (conv[`session_${n}`] as any[]).map((turn) => ({
            role: turn.speaker === speakers[0] ? "user" : "assistant",
            content: turn.blip_caption
              ? `${turn.text} [shared a photo: ${turn.blip_caption}]`
              : turn.text,
            speaker: turn.speaker,
          }))
        )
        return {
          id: `session-${p(n, 3)}`,
          content: sessionText(dateTime, conv[`session_${n}`]),
          date: iso,
          metadata: { sessionDate: dateTime, sessionDateISO: iso, sessionNumber: n },
        }
      })
      const context = pyFormat(SUPPORTING_CONTEXT, [], {
        speaker_a: speakers[0],
        speaker_b: speakers[1],
      })
      if (pyLen(context) > 1500) {
        throw new Error(
          `${key}: supportingContext is ${pyLen(context)} characters; the documented limit is 1500`
        )
      }
      units.push({ key, docs, supportingContext: context, meta: { speakers }, turns })
      ;(sample.qa as any[]).forEach((qa, index) => {
        const cat: number = qa.category
        // Mem0's evals.py and llm_judge.py skip category 5
        if (cat === 5 && this.protocol === "llm_judge_mem0") return
        // Position in the dataset's qa list; the same id under both protocols
        const qid = `${key}-q${String(index).padStart(4, "0")}`
        const meta: Record<string, unknown> = {
          category: cat,
          sample_id: key,
          qa_index: index,
          speakers,
        }
        let gold: unknown
        if (cat === 5) {
          const [option, source] = this.cat5Option(qa)
          const first = notMentionedIsOptionA(qid)
          meta.cat5_options = first
            ? { a: CAT5_NOT_MENTIONED, b: option }
            : { a: option, b: CAT5_NOT_MENTIONED }
          meta.cat5_not_mentioned_option = first ? "a" : "b"
          meta.cat5_other_option_source = source
          gold = { correct: CAT5_NOT_MENTIONED }
          for (const k of ["answer", "adversarial_answer"])
            if (k in qa) (gold as Record<string, unknown>)[k] = qa[k]
        } else {
          gold = qa.answer
        }
        questions.push({
          qid,
          unit: key,
          text: qa.question,
          gold,
          qtype: CATEGORY_NAMES[cat],
          questionDate: null,
          meta,
        })
      })
    }
    return { units, questions }
  }

  // -------------------------------------------------------------------------------------------- reader

  searchQuery(q: ProtocolQuestion): string {
    // gpt_utils.prepare_for_rag embeds q['question'] itself: no suffix and no answer options.
    return q.text
  }

  /** The question as get_gpt_answers() rewrites it before prompting. */
  officialQuestion(q: ProtocolQuestion): string {
    const cat = q.meta.category
    if (cat === 2) return q.text + CAT2_SUFFIX
    if (cat === 5)
      return pyFormat(q.text + CAT5_TEMPLATE, [q.meta.cat5_options.a, q.meta.cat5_options.b])
    return q.text
  }

  answerRequest(q: ProtocolQuestion, contextIn: string, profile: string | null): AnswerRequest {
    const context = profile ? `## Profile\n${profile}\n\n${contextIn}` : contextIn
    if (this.protocol === "official_f1") {
      const template = q.meta.category === 5 ? QA_PROMPT_CAT_5 : QA_PROMPT
      // gpt_utils.py: query = query_conv + '\n\n' + QA_PROMPT.format(questions[0]), one user message.
      const prompt = context + "\n\n" + pyFormat(template, [this.officialQuestion(q)])
      return {
        messages: [{ role: "user", content: prompt }],
        params: { ...OFFICIAL_READER_PARAMS },
      }
    }
    const [speakerA, speakerB] = q.meta.speakers
    const prompt = pyFormat(this.readerTemplate, [], {
      speaker_a: speakerA,
      speaker_b: speakerB,
      context,
      question: q.text,
    })
    return {
      messages: [
        { role: "system", content: JUDGE_READER_SYSTEM },
        { role: "user", content: prompt },
      ],
      params: { ...JUDGE_READER_PARAMS },
    }
  }

  hypothesis(q: ProtocolQuestion, answerText: string): string {
    if (this.protocol === "official_f1") {
      // gpt_utils.py: answer = get_cat_5_answer(answer, cat_5_answers[0]); then answer.strip()
      if (q.meta.category === 5) return pyStrip(getCat5Answer(answerText, q.meta.cat5_options))
      return pyStrip(answerText)
    }
    return finalAnswer(answerText)
  }

  // --------------------------------------------------------------------------------------------- score

  async judge(q: ProtocolQuestion, hypothesis: string, chat: JudgeChat): Promise<JudgeOutcome> {
    return this.protocol === "official_f1"
      ? this.scoreF1(q, hypothesis)
      : this.judgeMem0(q, hypothesis, chat)
  }

  private scoreF1(q: ProtocolQuestion, hypothesis: string): JudgeOutcome {
    const cat: number = q.meta.category
    // The official function reads line['answer'] for every category (it is unused for category 5).
    const answer =
      cat === 5 ? q.meta.cat5_options[q.meta.cat5_not_mentioned_option === "a" ? "b" : "a"] : q.gold
    const { score, unrounded } = officialF1(cat, answer, hypothesis)
    return {
      score,
      label: cat === 5 ? Boolean(score) : null,
      detail: { metric: cat === 5 ? "selected_not_mentioned" : "f1", unrounded },
      calls: [],
    }
  }

  /** Mem0's evaluate_llm_judge, repeated `judge_runs` times. */
  private async judgeMem0(
    q: ProtocolQuestion,
    hypothesis: string,
    chat: JudgeChat
  ): Promise<JudgeOutcome> {
    const results: ChatResult[] = []
    const labels: number[] = []
    const unparseable: number[] = []
    for (let run = 1; run <= this.judgeRuns; run++) {
      const content = pyFormat(ACCURACY_PROMPT, [], {
        question: q.text,
        gold_answer: q.gold,
        generated_answer: hypothesis,
      })
      const res = await chat({
        model: this.judgeOverride || MEM0_JUDGE_MODEL,
        messages: [{ role: "user", content }],
        params: { ...MEM0_JUDGE_PARAMS },
        tags: { judge_run: run },
      })
      results.push(res)
      let parsed: unknown
      try {
        parsed = pyJsonLoads(extractJson(res.text))
      } catch {
        parsed = undefined
      }
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        Object.hasOwn(parsed, "label")
      ) {
        labels.push((parsed as Record<string, unknown>).label === "CORRECT" ? 1 : 0)
      } else {
        // The pinned function has no handling for a response that is not JSON with a "label" key: the script
        // would stop. The call is kept in the trace and the answer is scored WRONG.
        labels.push(0)
        unparseable.push(run)
      }
    }
    return {
      score: pySum(labels) / labels.length,
      label: labels,
      detail: {
        judge_model_requested: this.judgeOverride || MEM0_JUDGE_MODEL,
        unparseable_runs: unparseable,
      },
      calls: results.map(callToJudgeCall),
    }
  }

  aggregate(rows: ScoreRow[]): Record<string, unknown> {
    return this.protocol === "official_f1" ? this.aggregateF1(rows) : this.aggregateMem0(rows)
  }

  private aggregateF1(rows: ScoreRow[]): Record<string, unknown> {
    // As analyze_aggr_acc: accumulate per category in file order, then sum categories in STATS_ORDER.
    const counts = new Map<number, number>()
    const sums = new Map<number, number>()
    for (const r of rows) {
      const cat = CATEGORY_OF[r.qtype]
      counts.set(cat, (counts.get(cat) ?? 0) + 1)
      sums.set(cat, (sums.get(cat) ?? 0) + r.score)
    }
    let totalN = 0
    let total = 0
    const byCategory: [string, unknown][] = []
    for (const cat of STATS_ORDER) {
      if (!counts.get(cat)) continue
      const n = counts.get(cat)!
      const s = sums.get(cat)!
      byCategory.push([
        String(cat),
        { name: CATEGORY_NAMES[cat], n, sum: s, mean: s / n, mean_rounded: pyRound(s / n, 3) },
      ])
      total += s
      totalN += n
    }
    const nF1 = [1, 2, 3, 4].reduce((acc, c) => acc + (counts.get(c) ?? 0), 0)
    const sumF1 = pySum([4, 1, 2, 3].map((c) => sums.get(c) ?? 0))
    return {
      protocol: "official_f1",
      overall: totalN ? total / totalN : null,
      overall_rounded: totalN ? pyRound(total / totalN, 3) : null,
      n: totalN,
      by_category: pyDict(byCategory),
      // Not printed by the official script. Category 5 is a selection accuracy, not an F1, and most third-party
      // reports leave it out; this is the mean over the F1-scored categories alone.
      f1_categories_1_to_4: nF1 ? sumF1 / nF1 : null,
      n_categories_1_to_4: nF1,
      headline: "overall",
      headline_definition:
        "evaluation_stats.py 'Overall accuracy': (sum of token F1 over categories 1-4 + " +
        "number of category 5 questions answered 'not mentioned') / all questions",
    }
  }

  private aggregateMem0(rows: ScoreRow[]): Record<string, unknown> {
    const runs = this.judgeRuns
    const labelled: [number, number[]][] = rows.map((r) => {
      const labels = r.label === "failed_search" ? Array(runs).fill(0) : r.label
      if (!Array.isArray(labels) || labels.length !== runs) {
        throw new Error(`${r.qid}: expected ${runs} judge label(s), found ${pyRepr(labels)}`)
      }
      return [CATEGORY_OF[r.qtype], labels as number[]]
    })
    const summary = (items: number[][]) => {
      const perRun = Array.from(
        { length: runs },
        (_, k) => pySum(items.map((labels) => labels[k])) / items.length
      )
      const mean = pySum(perRun) / runs
      const squares = pySum(perRun.map((x) => (x - mean) ** 2))
      return {
        accuracy_mean: mean,
        accuracy_per_run: perRun,
        accuracy_sd_sample: runs > 1 ? Math.sqrt(squares / (runs - 1)) : null,
        accuracy_sd_population: runs > 1 ? Math.sqrt(squares / runs) : null,
        n: items.length,
      }
    }
    const byCategory: [string, unknown][] = []
    // generate_scores.py groups by numeric category
    for (const cat of [1, 2, 3, 4]) {
      const items = labelled.filter(([c]) => c === cat).map(([, labels]) => labels)
      if (items.length)
        byCategory.push([String(cat), { name: CATEGORY_NAMES[cat], ...summary(items) }])
    }
    const overall = labelled.length
      ? summary(labelled.map(([, labels]) => labels))
      : {
          accuracy_mean: null,
          accuracy_per_run: [],
          accuracy_sd_sample: null,
          accuracy_sd_population: null,
          n: 0,
        }
    return {
      protocol: "llm_judge_mem0",
      judge_runs: runs,
      llm_judge_accuracy_mean: overall.accuracy_mean,
      llm_judge_accuracy_per_run: overall.accuracy_per_run,
      llm_judge_accuracy_sd_sample: overall.accuracy_sd_sample,
      llm_judge_accuracy_sd_population: overall.accuracy_sd_population,
      n: overall.n,
      n_judge_responses_unparseable_scored_wrong: rows.reduce(
        (acc, r) => acc + ((r.detail || {}).unparseable_runs || []).length,
        0
      ),
      by_category: pyDict(byCategory),
      headline: "llm_judge_accuracy_mean",
      headline_definition:
        "Mem0 'J' (community metric, not the official LoCoMo metric): share of category 1-4 " +
        "questions the pinned judge labels CORRECT, averaged over judge runs",
    }
  }

  // -------------------------------------------------------------------------------------------- export

  /**
   * Write the run in the upstream file format so the authors' scripts can re-check it.
   *
   * official_f1: `official/locomo10_qa.json`, the file the authors' evaluate_qa.py writes (a list of
   * {sample_id, qa}, each qa item carrying `<model_key>_prediction` and `<model_key>_f1`) and their
   * evaluation_stats.analyze_aggr_acc reads.
   * llm_judge_mem0: `official/mem0_llm_judge_input.json`, the --input_file of Mem0's llm_judge.py.
   */
  exportOfficial(runDir: string, traces: Trace[]): Record<string, unknown> {
    const out = join(runDir, "official")
    mkdirSync(out, { recursive: true })
    const data = this.readData()
    const bySample = new Map<string, Map<number, Trace>>()
    for (const t of traces) {
      if (!bySample.has(t.meta.sample_id)) bySample.set(t.meta.sample_id, new Map())
      bySample.get(t.meta.sample_id)!.set(t.meta.qa_index, t)
    }
    const sortedIndices = (picked: Map<number, Trace>) => [...picked.keys()].sort((a, b) => a - b)

    if (this.protocol === "llm_judge_mem0") {
      const path = join(out, "mem0_llm_judge_input.json")
      const payload: Record<string, unknown> = {}
      data.forEach((sample, position) => {
        const picked = bySample.get(sample.sample_id)
        if (picked?.size) {
          payload[String(position)] = sortedIndices(picked).map((i) => ({
            question: sample.qa[i].question,
            answer: sample.qa[i].answer,
            response: picked.get(i)!.hypothesis,
            category: sample.qa[i].category,
          }))
        }
      })
      writeFileSync(path, pyJsonDumps(payload, { ensureAscii: false, indent: 2 }), "utf8")
      return {
        files: ["official/mem0_llm_judge_input.json"],
        recheck: `python ${official.localPath(...MEM0_JUDGE)} --input_file ${official.shellPath(path)}`,
        note:
          "Re-judging calls the OpenAI API (paid) and needs the mem0ai package. The labels this run " +
          "obtained are in the per-question traces.",
      }
    }

    const manifestPath = join(runDir, "manifest.json")
    const reader = existsSync(manifestPath)
      ? JSON.parse(readFileSync(manifestPath, "utf8")).model_choices.reader.model
      : "reader"
    // The authors' keys are '<model>' or '<model>_<rag mode>_top_<k>'
    const modelKey = `${reader}_supermemory`
    const samples: unknown[] = []
    for (const sample of data) {
      const picked = bySample.get(sample.sample_id)
      if (!picked?.size) continue
      const items = sortedIndices(picked).map((i) => {
        const qa: Record<string, unknown> = { ...sample.qa[i] }
        // Category 5: evaluation.py reads qa['answer']; see provenance().necessities
        if (!("answer" in qa)) qa.answer = this.cat5Option(qa)[0]
        qa[modelKey + "_prediction"] = picked.get(i)!.hypothesis
        qa[modelKey + "_f1"] = picked.get(i)!.judge.score
        return qa
      })
      samples.push({ sample_id: sample.sample_id, qa: items })
    }
    const path = join(out, "locomo10_qa.json")
    writeFileSync(path, pyJsonDumps(samples, { ensureAscii: false, indent: 2 }), "utf8")
    const stats = join(out, "locomo10_qa_stats.json")
    const args = [official.localPath(...STATS), this.dataPath, path, stats, modelKey]
    return {
      files: ["official/locomo10_qa.json"],
      model_key: modelKey,
      recheck:
        `python -I -c ${official.shellPath(RECHECK_SNIPPET)} ` +
        args.map((a) => official.shellPath(a)).join(" "),
      note:
        "Runs the authors' analyze_aggr_acc on the exported file (needs tqdm) and prints, per category, " +
        "'<category> <n> <sum> <mean>' and 'Overall accuracy'. rag=False because the official retrieval " +
        "recall is defined over dia_ids, which a memory system does not return.",
    }
  }
}
