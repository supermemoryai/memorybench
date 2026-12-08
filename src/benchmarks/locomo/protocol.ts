/**
 * LoCoMo (Maharana et al., ACL 2024, arXiv 2402.17753), the `locomo10.json` release, under the protocol memory
 * vendors report it with. PROTOCOL.md beside this file is the reviewer's version of this text.
 *
 * It is NOT the authors' metric. It is the "J" score of Mem0's paper (arXiv 2504.19413): an LLM judge over
 * categories 1-4 only (1,540 questions; category 5 is not asked), with the prompt, model (gpt-4o-mini),
 * temperature 0, JSON response format and label parsing of Mem0's pinned `llm_judge.py` (Apache-2.0).
 * `[benchmark].judge_runs` repeats the judge call per question; the per-question score is the mean of its
 * labels. The reader prompt is this harness's own.
 *
 * The authors' own metric (token F1 over all 1,986 questions, with their prompts and scripts) is not implemented
 * here: their scripts are CC BY-NC 4.0, and nothing of them is ported into this repository. A run's manifest
 * cites them by commit and sha256 as the definition of the official metric it departs from.
 *
 * The dataset is read from the pinned file, which is downloaded at run time and not redistributed here.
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
import type { ChatResult } from "../../protocol/llm"
import { truthy } from "../../protocol/context"
import { sha256Text } from "../../protocol/ledger"
import * as official from "../../protocol/official"
import {
  pyFormat,
  pyJsonDumps,
  pyJsonLoads,
  pyLen,
  pyRepr,
  pyDict,
  PY_WS,
  pyStr,
  pyStrip,
  pySum,
} from "../../protocol/pycompat"
import {
  ACCURACY_PROMPT,
  JUDGE_READER_SYSTEM,
  JUDGE_READER_TEMPLATE,
  JUDGE_READER_TEMPLATE_NEUTRAL,
  SUPPORTING_CONTEXT,
} from "./protocol-prompts"

const DATA = ["locomo", "data/locomo10.json"] as const
const MEM0_JUDGE = ["mem0_locomo_judge", "evaluation/metrics/llm_judge.py"] as const
const MEM0_UTILS = ["mem0_locomo_support", "mem0/memory/utils.py"] as const
const MEM0_EVALS = ["mem0_locomo_support", "evaluation/evals.py"] as const
const MEM0_SCORES = ["mem0_locomo_support", "evaluation/generate_scores.py"] as const

/** The one protocol; settings files of the published runs name it in [benchmark].protocol */
const PROTOCOL = "llm_judge_mem0"

/**
 * The authors' evaluation scripts, cited as the definition of the official metric. They are not fetched, read or
 * ported; the manifests of the published runs record these commits and hashes, so a manifest keeps doing so.
 */
const OFFICIAL_SCRIPTS_COMMIT = "3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376"
const OFFICIAL_SCRIPTS: [string, Record<string, string>][] = [
  [
    "locomo",
    {
      "task_eval/evaluation.py": "8e3be5d57ff2ff9ec5cd05939592f468c5f3f1fd95d13e431932bdf6bf0fd6fd",
      "task_eval/gpt_utils.py": "5fc977375878199735acd28fba5ae6f4d657fa0e000c0d2918a90c07b6035793",
      "task_eval/evaluation_stats.py":
        "d36bf596de05ea6f1c355e433167a8cd704bea3a3745277c650ac0c464bba139",
    },
  ],
  [
    "locomo_driver",
    {
      "task_eval/evaluate_qa.py":
        "dde7c1c6b5501486f96ce31398d6e49de76abbfa656e980b137e54fc69e9f6ee",
      "global_methods.py": "d377f85e090b9fcea13b74bbd4016bb551371f2b98aa9cee43ddab301fcf2a3d",
      "scripts/evaluate_rag_gpts.sh":
        "7a066d13578e2793c00dc2850b2fb81caf34975763a8547bb3f09b99b6d544a2",
    },
  ],
]

function officialScripts(): Record<string, unknown>[] {
  const repo = "https://github.com/snap-research/locomo"
  const raw = `https://raw.githubusercontent.com/snap-research/locomo/${OFFICIAL_SCRIPTS_COMMIT}`
  return OFFICIAL_SCRIPTS.map(([source, files]) => ({
    source,
    repo,
    commit: OFFICIAL_SCRIPTS_COMMIT,
    license: "CC BY-NC 4.0",
    files: Object.fromEntries(
      Object.entries(files).map(([path, sha256]) => [path, { sha256, url: `${raw}/${path}` }])
    ),
  }))
}

/** Category ids are the dataset's; results are keyed by id, so nothing depends on the names. */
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

/** The model and parameters of the one `client.chat.completions.create(...)` call in Mem0's evaluate_llm_judge */
export const MEM0_JUDGE_MODEL = "gpt-4o-mini"
const MEM0_JUDGE_PARAMS = { response_format: { type: "json_object" }, temperature: 0 }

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
 * One session as sent to the memory system: a 'DATE: ...' line, a 'CONVERSATION:' line, then one
 * '<speaker>: <text>' line per turn, and '[<speaker> shared <caption>]' after a turn that has a `blip_caption`.
 * The layout follows the one LoCoMo's own script gives a conversation, and is what the published runs ingested.
 * Only `speaker`, `text` and `blip_caption` are used; in particular not `dia_id`, which is what the gold
 * `evidence` lists point at.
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

/** Mem0's extract_json: the content of a ```json fenced block, or the stripped text. */
export function extractJson(textIn: string): string {
  const text = pyStrip(textIn)
  const m = CODE_BLOCK.exec(text)
  return m ? m[1] : text
}

export class LoCoMoProtocol implements BenchmarkProtocol {
  readonly name = "locomo"
  readonly protocol = PROTOCOL
  private readonly judgeRuns: number
  private readonly judgeOverride: string | null
  private readonly readerPrompt: string
  private readonly readerTemplate: string
  private readonly dataPath: string

  constructor(settings: Record<string, any>) {
    const named = settings.protocol ?? PROTOCOL
    if (named === "official_f1") {
      throw new Error(
        "[benchmark].protocol 'official_f1' is no longer implemented: LoCoMo's own scripts are CC BY-NC 4.0 " +
          "and are not ported here. Remove the setting to run the LLM-judge protocol."
      )
    }
    if (named !== PROTOCOL) {
      throw new Error(`[benchmark].protocol must be '${PROTOCOL}' or absent, got ${pyRepr(named)}`)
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
    for (const [source, path] of [MEM0_JUDGE, MEM0_UTILS, MEM0_EVALS, MEM0_SCORES])
      official.ensure(source, path)
    this.dataPath = official.ensure(...DATA)
  }

  // ---------------------------------------------------------------------------------------- provenance

  provenance(): Record<string, unknown> {
    return {
      paper: "arXiv:2402.17753 (ACL 2024)",
      protocol: this.protocol,
      dataset: official.provenance(DATA[0], [DATA[1]]),
      official_evaluation: officialScripts(),
      official_protocol: {
        metric:
          "token F1 (categories 1-4) and 'not mentioned' selection (category 5); no judge model",
        questions: "all 1,986; categories 1-5",
        status:
          "not implemented here: the authors' scripts are CC BY-NC 4.0 and nothing of them is ported; " +
          "they are cited above, by commit and sha256, as the definition of the official metric",
      },
      necessities: [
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
        reader_system_prompt: JUDGE_READER_SYSTEM,
        reader_prompt: this.readerPrompt,
        reader_prompt_template: this.readerTemplate,
        reader_prompt_sha256: sha256Text(JUDGE_READER_SYSTEM + "\n" + this.readerTemplate),
        reader_params: JUDGE_READER_PARAMS,
        hypothesis:
          "the text after the last line-initial 'Answer:' (the whole response if absent); the " +
          "judge is not shown the reader's reasoning",
      },
      community_protocol: {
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
      },
    }
  }

  /** The wording is that of the published runs' manifests, which name the authors' metric as it was configured then. */
  deviations(): string[] {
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
        if (cat === 5) return
        // Position in the dataset's qa list
        const qid = `${key}-q${String(index).padStart(4, "0")}`
        const meta: Record<string, unknown> = {
          category: cat,
          sample_id: key,
          qa_index: index,
          speakers,
        }
        questions.push({
          qid,
          unit: key,
          text: qa.question,
          gold: qa.answer,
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
    return q.text
  }

  answerRequest(q: ProtocolQuestion, contextIn: string, profile: string | null): AnswerRequest {
    const context = profile ? `## Profile\n${profile}\n\n${contextIn}` : contextIn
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

  hypothesis(_q: ProtocolQuestion, answerText: string): string {
    return finalAnswer(answerText)
  }

  // --------------------------------------------------------------------------------------------- score

  /** Mem0's evaluate_llm_judge, repeated `judge_runs` times. */
  async judge(q: ProtocolQuestion, hypothesis: string, chat: JudgeChat): Promise<JudgeOutcome> {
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
      protocol: PROTOCOL,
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
   * Write the run as `official/mem0_llm_judge_input.json`, the --input_file of Mem0's llm_judge.py, so that
   * script can re-check it.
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
}
