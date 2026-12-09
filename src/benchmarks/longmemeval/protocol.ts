/**
 * LongMemEval-S (Wu et al., ICLR 2025, arXiv 2410.10813) under its authors' protocol.
 *
 * What the official protocol fixes, and how this follows it:
 *
 * - Data: `longmemeval_s_cleaned.json`, the authors' current release (it replaced the original in September
 *   2025), pinned by revision and sha256. All 500 questions are run, including the 30 abstention questions.
 * - Judge: the authors' `evaluate_qa.py`. The prompt for each question type is the one their
 *   `get_anscheck_prompt` builds. Model `gpt-4o-2024-08-06` (the snapshot the script maps "gpt-4o" to),
 *   temperature 0, max_tokens 10, n 1. A response is correct when it contains "yes", exactly as in the script.
 * - Aggregation: as `print_qa_metrics.py`: per-type accuracy, task-averaged accuracy (macro over the six
 *   types), overall accuracy (micro over all 500), and abstention accuracy (the 30 `_abs` questions).
 *
 * What the protocol leaves free, per the authors' README ("you may directly feed the timestamped history to
 * your own chat system, collect the output, and evaluate with the evaluation script we provide"): the memory
 * system, the reader model, and the reader prompt. Those choices are in this file and in the run config, and
 * are recorded in every trace. PROTOCOL.md beside this file has the detail.
 */

import { mkdirSync, readFileSync, writeFileSync } from "fs"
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
import { sha256Text } from "../../protocol/ledger"
import * as official from "../../protocol/official"
import { pyFormat, pyJsonDumps, pyRepr, pyStrip, pySum } from "../../protocol/pycompat"
import {
  ANSCHECK_ABSTENTION,
  ANSCHECK_FACT,
  ANSCHECK_KNOWLEDGE_UPDATE,
  ANSCHECK_PREFERENCE,
  ANSCHECK_TEMPORAL,
  READER_SYSTEM,
  READER_TEMPLATE_NEUTRAL,
  READER_TEMPLATE_TUNED,
  SUPPORTING_CONTEXT,
} from "./protocol-prompts"

const DATA = ["longmemeval_data", "longmemeval_s_cleaned.json"] as const
const EVAL = ["longmemeval_code", "src/evaluation/evaluate_qa.py"] as const
const METRICS = ["longmemeval_code", "src/evaluation/print_qa_metrics.py"] as const

/** model_zoo["gpt-4o"][0] in the pinned evaluate_qa.py */
export const JUDGE_MODEL = "gpt-4o-2024-08-06"

/** Order used by the authors' print_qa_metrics.py */
const QTYPES = [
  "single-session-user",
  "single-session-preference",
  "single-session-assistant",
  "multi-session",
  "temporal-reasoning",
  "knowledge-update",
]

/** Judge call parameters, as in evaluate_qa.py (kwargs passed to chat.completions.create). */
const JUDGE_PARAMS = { n: 1, temperature: 0, max_tokens: 10 }

const READER_TEMPLATES: Record<string, string> = {
  tuned: READER_TEMPLATE_TUNED,
  neutral: READER_TEMPLATE_NEUTRAL,
}

/** The judge prompt of the authors' `get_anscheck_prompt(task, question, answer, response, abstention)`. */
export function anscheckPrompt(
  task: string,
  question: string,
  answer: unknown,
  response: string,
  abstention: boolean
): string {
  let template: string
  if (abstention) template = ANSCHECK_ABSTENTION
  else if (["single-session-user", "single-session-assistant", "multi-session"].includes(task))
    template = ANSCHECK_FACT
  else if (task === "temporal-reasoning") template = ANSCHECK_TEMPORAL
  else if (task === "knowledge-update") template = ANSCHECK_KNOWLEDGE_UPDATE
  else if (task === "single-session-preference") template = ANSCHECK_PREFERENCE
  else throw new Error("NotImplementedError")
  return pyFormat(template, [question, answer, response])
}

/** '2023/05/20 (Sat) 02:21' -> [year, month, day, hour, minute]. The dataset carries no timezone. */
export function parseLmeDate(value: string): [number, number, number, number, number] {
  const m =
    /^(\p{Nd}{4})\/(\p{Nd}{2})\/(\p{Nd}{2}) \([\p{L}\p{N}_]{3}\) (\p{Nd}{2}):(\p{Nd}{2})$/u.exec(
      pyStrip(value)
    )
  if (!m) throw new Error(`unexpected LongMemEval date format: ${pyRepr(value)}`)
  return m.slice(1).map(Number) as [number, number, number, number, number]
}

function isoOf([y, mo, d, h, mi]: [number, number, number, number, number]): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0")
  return `${p(y, 4)}-${p(mo)}-${p(d)}T${p(h)}:${p(mi)}:00Z`
}

function sessionText(date: string, turns: { role: string; content: string }[]): string {
  return [`Session date: ${date}`, "", ...turns.map((t) => `${t.role}: ${t.content}`)].join("\n")
}

export class LongMemEvalProtocol implements BenchmarkProtocol {
  readonly name = "longmemeval_s"
  private readonly dataPath: string
  /**
   * Optional, and always recorded as a deviation: a different judge model (for example once the official
   * snapshot is retired), with parameter changes that model requires.
   */
  private readonly judgeOverride: string | null
  private readonly judgeParamsOverride: Record<string, unknown> | null
  private readonly readerPrompt: string
  private readonly readerTemplate: string

  constructor(settings: Record<string, any>) {
    official.ensure(...EVAL)
    official.ensure(...METRICS)
    this.dataPath = official.ensure(...DATA)
    this.judgeOverride = settings.judge_model_override || null
    this.judgeParamsOverride = settings.judge_params_override ?? null
    this.readerPrompt = settings.reader_prompt ?? "tuned"
    if (!(this.readerPrompt in READER_TEMPLATES)) {
      throw new Error(
        `[benchmark].reader_prompt must be one of ${pyRepr(Object.keys(READER_TEMPLATES))}, got ${pyRepr(this.readerPrompt)}`
      )
    }
    this.readerTemplate = READER_TEMPLATES[this.readerPrompt]
  }

  provenance(): Record<string, unknown> {
    return {
      paper: "arXiv:2410.10813 (ICLR 2025)",
      dataset: official.provenance(DATA[0], [DATA[1]]),
      official_evaluation: official.provenance(EVAL[0], [EVAL[1], METRICS[1]]),
      official_protocol: {
        judge_model: JUDGE_MODEL,
        judge_params: JUDGE_PARAMS,
        judge_prompt: "get_anscheck_prompt() of the pinned evaluate_qa.py, ported",
        label_rule: "'yes' in response.lower()",
        aggregation: "print_qa_metrics.py: per-type, task-averaged, overall, abstention",
      },
      free_choices: {
        reader_system_prompt: READER_SYSTEM,
        reader_prompt: this.readerPrompt,
        reader_prompt_template: this.readerTemplate,
        reader_prompt_sha256: sha256Text(READER_SYSTEM + "\n" + this.readerTemplate),
        supporting_context: SUPPORTING_CONTEXT,
      },
    }
  }

  deviations(): string[] {
    const out: string[] = []
    if (this.judgeOverride) {
      out.push(
        `Judge model overridden to ${this.judgeOverride}; the official judge is ${JUDGE_MODEL}. ` +
          "The judge prompt and the yes/no label rule are unchanged."
      )
    }
    if (this.judgeParamsOverride !== null) {
      out.push(
        `Judge call parameters ${pyRepr(this.judgeParamsOverride)} replace the official ${pyRepr(JUDGE_PARAMS)}.`
      )
    }
    return out
  }

  load(): { units: ProtocolUnit[]; questions: ProtocolQuestion[] } {
    const data = JSON.parse(readFileSync(this.dataPath, "utf8")) as any[]
    const units: ProtocolUnit[] = []
    const questions: ProtocolQuestion[] = []
    for (const entry of data) {
      const qid: string = entry.question_id
      const dates: string[] = entry.haystack_dates
      const sessions: any[][] = entry.haystack_sessions
      const n = Math.min(dates.length, sessions.length)
      const parsed = dates.slice(0, n).map(parseLmeDate)
      // Oldest first, as Supermemory's ingestion guidance asks; ties keep dataset order.
      const order = [...Array(n).keys()].sort((a, b) => {
        for (let k = 0; k < 5; k++)
          if (parsed[a][k] !== parsed[b][k]) return parsed[a][k] - parsed[b][k]
        return a - b
      })
      const turns = new Map<string, UnifiedMessage[]>()
      const docs: ProtocolDoc[] = order.map((i, rank) => {
        const iso = isoOf(parsed[i])
        // Only `role` and `content` are used. `has_answer` and the dataset's session ids (some of which start
        // with "answer_") are gold labels and never leave this machine.
        const clean = sessions[i].map((t: any) => ({ role: t.role, content: t.content }))
        const id = `session-${String(rank + 1).padStart(3, "0")}`
        turns.set(id, clean)
        return {
          id,
          content: sessionText(dates[i], clean),
          date: iso,
          metadata: { sessionDate: dates[i], sessionDateISO: iso, sessionNumber: rank + 1 },
        }
      })
      units.push({ key: qid, docs, supportingContext: SUPPORTING_CONTEXT, meta: {}, turns })
      questions.push({
        qid,
        unit: qid,
        text: entry.question,
        gold: entry.answer,
        qtype: entry.question_type,
        questionDate: entry.question_date,
        meta: { abstention: qid.includes("_abs") },
      })
    }
    return { units, questions }
  }

  searchQuery(q: ProtocolQuestion): string {
    return q.text
  }

  /** The date the question is asked, from the dataset; used only when a run opts into the reference-date header. */
  referenceDate(q: ProtocolQuestion): string {
    return isoOf(parseLmeDate(q.questionDate!))
  }

  answerRequest(q: ProtocolQuestion, contextIn: string, profile: string | null): AnswerRequest {
    const context = profile ? `## User profile\n${profile}\n\n${contextIn}` : contextIn
    const prompt = pyFormat(this.readerTemplate, [], {
      context,
      question_date: q.questionDate,
      question: q.text,
    })
    return {
      messages: [
        { role: "system", content: READER_SYSTEM },
        { role: "user", content: prompt },
      ],
      params: { temperature: 0, max_tokens: 800 },
    }
  }

  hypothesis(_q: ProtocolQuestion, answerText: string): string {
    // The official judge is given the model's whole response, reasoning included.
    return pyStrip(answerText)
  }

  async judge(q: ProtocolQuestion, hypothesis: string, chat: JudgeChat): Promise<JudgeOutcome> {
    const prompt = anscheckPrompt(q.qtype, q.text, q.gold, hypothesis, q.qid.includes("_abs"))
    const model = this.judgeOverride || JUDGE_MODEL
    const params = { ...(this.judgeParamsOverride ?? JUDGE_PARAMS) }
    const res = await chat({ model, messages: [{ role: "user", content: prompt }], params })
    const label = pyStrip(res.text).toLowerCase().includes("yes")
    return {
      score: label ? 1 : 0,
      label,
      detail: { judge_model_requested: model },
      calls: [callToJudgeCall(res)],
    }
  }

  aggregate(rows: ScoreRow[]): Record<string, unknown> {
    const byType = new Map<string, number[]>()
    const abstention: number[] = []
    for (const r of rows) {
      if (!byType.has(r.qtype)) byType.set(r.qtype, [])
      byType.get(r.qtype)!.push(r.score)
      if (r.qid.includes("_abs")) abstention.push(r.score)
    }
    const present = QTYPES.filter((t) => byType.get(t)?.length)
    const perType: Record<string, { accuracy: number; correct: number; n: number }> = {}
    for (const t of present) {
      const s = byType.get(t)!
      perType[t] = { accuracy: pySum(s) / s.length, correct: Math.trunc(pySum(s)), n: s.length }
    }
    const all = present.flatMap((t) => byType.get(t)!)
    const typeAccuracies = Object.values(perType).map((v) => v.accuracy)
    return {
      overall_accuracy: all.length ? pySum(all) / all.length : null,
      task_averaged_accuracy: typeAccuracies.length
        ? pySum(typeAccuracies) / typeAccuracies.length
        : null,
      abstention_accuracy: abstention.length ? pySum(abstention) / abstention.length : null,
      n: all.length,
      n_correct: Math.trunc(pySum(all)),
      n_abstention: abstention.length,
      by_question_type: perType,
      headline: "overall_accuracy",
    }
  }

  /**
   * Write the run in the authors' own file formats so their scripts can re-check it.
   *
   * `official/hypotheses.jsonl` is the input format of evaluate_qa.py;
   * `official/hypotheses.jsonl.eval-results-gpt-4o` is its output format and is what print_qa_metrics.py reads.
   * The file keeps that name whatever model judged; each line records the model the provider reported.
   */
  exportOfficial(runDir: string, traces: Trace[]): Record<string, unknown> {
    const out = join(runDir, "official")
    mkdirSync(out, { recursive: true })
    const hyp = join(out, "hypotheses.jsonl")
    const res = join(out, "hypotheses.jsonl.eval-results-gpt-4o")
    const hypLines: string[] = []
    const resLines: string[] = []
    for (const t of traces) {
      const entry = { question_id: t.qid, hypothesis: t.hypothesis }
      hypLines.push(pyJsonDumps(entry) + "\n")
      const served = (t.judge.calls.length ? t.judge.calls[0].served_model : null) || JUDGE_MODEL
      resLines.push(
        pyJsonDumps({
          ...entry,
          autoeval_label: { model: served, label: t.judge.label === true },
        }) + "\n"
      )
    }
    writeFileSync(hyp, hypLines.join(""), "utf8")
    writeFileSync(res, resLines.join(""), "utf8")
    return {
      files: ["official/hypotheses.jsonl", "official/hypotheses.jsonl.eval-results-gpt-4o"],
      recheck: `python ${official.shellPath(official.localPath(...METRICS))} ${official.shellPath(res)} ${official.shellPath(this.dataPath)}`,
      recheck_note:
        "print_qa_metrics.py asserts that every label was produced by gpt-4o-2024-08-06 under that " +
        "exact name. It stops on a run whose judge was replaced, and on one whose judge was reached " +
        "through a router that reports the model under a prefixed name.",
    }
  }
}
