/**
 * The scoring path of BEAM's official `src/evaluation/compute_metrics.py` at the pinned commit: the ten
 * `evaluate_<ability>` functions that `run_evaluation.py` dispatches to, with the helpers they call
 * (`parse_json_response`, `llm_equivalence`, `align_with_llm`, `event_ordering_score`) and the two
 * libraries they depend on, json_repair (src/protocol/json-repair.ts) and scipy's `kendalltau`.
 *
 * Every judge call goes through `JudgeModel.invoke`, which stands in for the authors' langchain model
 * object: a string prompt is sent as one user message, a message list as given.
 */

import { jsonRepairLoads } from "../../protocol/json-repair"
import {
  PY_WS,
  PyKeyError,
  pyFloat,
  pyJsonLoads,
  PyTypeError,
  PyValueError,
  pyStrip,
  pyTypeName,
} from "../../protocol/pycompat"
import { EQUIVALENCE_SYSTEM, JUDGE_PROMPT, equivalenceUser } from "./protocol-prompts"

export interface JudgeModel {
  invoke(prompt: string | { role: string; content: string }[]): Promise<string>
}

export type OfficialResult = Record<string, unknown> & { llm_judge_responses: unknown[] }
type Evaluate = (
  rubric: string[],
  llmResponse: string,
  probingQuestion: string,
  model: JudgeModel
) => Promise<OfficialResult>

const FENCED = new RegExp(
  `\`\`\`(?:json)?${PY_WS}*(\\[[\\s\\S]*\\]|\\{[\\s\\S]*\\})${PY_WS}*\`\`\``
)
const FIRST_JSON = /(\{[\s\S]*?\}|\[[\s\S]*?\])/

/** parse_json_response */
export function parseJsonResponse(responseIn: string): unknown {
  let response = pyStrip(responseIn)
  if (response.startsWith("```")) {
    const m = FENCED.exec(response)
    if (m) response = pyStrip(m[1])
  }
  try {
    return pyJsonLoads(response)
  } catch (exc) {
    if (!(exc instanceof PyValueError)) throw exc
  }
  const m = FIRST_JSON.exec(response)
  if (m) {
    try {
      return pyJsonLoads(m[1])
    } catch (exc) {
      throw new PyValueError(
        `Found possible JSON but failed to parse it: ${(exc as Error).message}`
      )
    }
  }
  throw new PyValueError("No valid JSON found in response.")
}

/** `value['score']` on a parsed JSON value, raising what Python raises */
function subscript(value: unknown, key: string): unknown {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    if (!Object.hasOwn(value, key)) throw new PyKeyError(key)
    return (value as Record<string, unknown>)[key]
  }
  if (Array.isArray(value))
    throw new PyTypeError("list indices must be integers or slices, not str")
  if (typeof value === "string") throw new PyTypeError("string indices must be integers, not 'str'")
  throw new PyTypeError(`'${pyTypeName(value)}' object is not subscriptable`)
}

/** Python's str.replace(old, new): every occurrence, with no special replacement patterns */
function replaceAll(s: string, old: string, replacement: string): string {
  return s.split(old).join(replacement)
}

/**
 * The per-nugget loop every evaluate_<ability> function runs: one judge call per rubric item, the reply parsed
 * as JSON (json_repair when that fails), and the mean of the `score` fields.
 */
async function judgeNuggets(
  rubric: string[],
  llmResponse: string,
  model: JudgeModel
): Promise<{ score: number; responses: unknown[] }> {
  const responses: unknown[] = []
  let score = 0
  for (const item of rubric) {
    const prompt = replaceAll(
      replaceAll(JUDGE_PROMPT, "<rubric_item>", item),
      "<llm_response>",
      llmResponse
    )
    const text = pyStrip(await model.invoke(prompt))
    let response: unknown
    try {
      response = parseJsonResponse(text)
    } catch {
      response = jsonRepairLoads(text)
    }
    score += pyFloat(subscript(response, "score"))
    responses.push(response)
  }
  return { score: score / rubric.length, responses }
}

const evaluateNuggets: Evaluate = async (rubric, llmResponse, _probingQuestion, model) => {
  const { score, responses } = await judgeNuggets(rubric, llmResponse, model)
  return { llm_judge_score: score, llm_judge_responses: responses }
}

/** llm_equivalence */
async function llmEquivalence(
  firstParagraph: string,
  secondParagraph: string,
  llm: JudgeModel
): Promise<boolean> {
  const messages = [
    { role: "system", content: EQUIVALENCE_SYSTEM },
    { role: "user", content: equivalenceUser(firstParagraph, secondParagraph) },
  ]
  const response = (await llm.invoke(messages)).toLowerCase()
  return response.includes("yes")
}

/** align_with_llm: each system item is replaced by the first unused reference item the judge calls equivalent */
async function alignWithLlm(
  reference: string[],
  system: string[],
  llm: JudgeModel
): Promise<[string[], string[]]> {
  const used = new Set<number>()
  const systemOut: string[] = []
  for (const s of system) {
    let matchedIndex: number | null = null
    for (let index = 0; index < reference.length; index++) {
      if (used.has(index)) continue
      if (await llmEquivalence(reference[index], s, llm)) {
        matchedIndex = index
        break
      }
    }
    if (matchedIndex !== null) {
      systemOut.push(reference[matchedIndex])
      used.add(matchedIndex)
    } else {
      systemOut.push(s)
    }
  }
  return [reference, systemOut]
}

/**
 * scipy.stats.kendalltau(x, y, variant="b") (scipy 1.18.1), the statistic only. Returns NaN where scipy
 * does: fewer than two observations, or all pairs tied in x or in y. The pair counts are exact integers, and
 * tau is formed from them with the same floating-point operations as scipy, so the result is bit-identical.
 */
export function kendallTauB(x: number[], y: number[]): number {
  const size = x.length
  if (size !== y.length) throw new PyValueError("Array shapes are incompatible for broadcasting.")
  if (size <= 1) return NaN
  let xtie = 0
  let ytie = 0
  let ntie = 0
  let dis = 0
  for (let i = 0; i < size; i++) {
    for (let j = i + 1; j < size; j++) {
      const dx = Math.sign(x[i] - x[j])
      const dy = Math.sign(y[i] - y[j])
      if (dx === 0) xtie++
      if (dy === 0) ytie++
      if (dx === 0 && dy === 0) ntie++
      if (dx * dy < 0) dis++
    }
  }
  const tot = (size * (size - 1)) / 2
  if (xtie === tot || ytie === tot) return NaN
  const conMinusDis = tot - xtie - ytie + ntie - 2 * dis
  const tau = conMinusDis / Math.sqrt(tot - xtie) / Math.sqrt(tot - ytie)
  return Math.min(1, Math.max(-1, tau))
}

/** event_ordering_score(..., align_type="llm") */
async function eventOrderingScore(
  referenceList: string[],
  systemList: string[],
  llm: JudgeModel
): Promise<Record<string, number>> {
  const [referenceCanon, systemCanon] = await alignWithLlm(referenceList, systemList, llm)
  const refSet = new Set(referenceCanon)
  const sysSet = new Set(systemCanon)
  const tp = [...refSet].filter((x) => sysSet.has(x)).length
  const fp = systemCanon.filter((x) => !refSet.has(x)).length
  const fn = referenceCanon.filter((x) => !sysSet.has(x)).length

  const precision = tp + fp ? tp / (tp + fp) : 0
  const recall = tp + fn ? tp / (tp + fn) : 0
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0

  const union = [...new Set([...referenceCanon, ...systemCanon])]
  const tieRank = union.length + 1
  const toRank = (seq: string[]) => {
    const r = new Map<string, number>()
    seq.forEach((item, i) => r.set(item, i + 1))
    return union.map((u) => r.get(u) ?? tieRank)
  }
  const tauB = kendallTauB(toRank(referenceCanon), toRank(systemCanon))
  const tauBNorm = (tauB + 1) / 2
  const finalScore = tauBNorm * f1
  return { precision, recall, f1, tau_norm: tauBNorm, final_score: finalScore }
}

/** evaluate_event_ordering: the alignment score, then the same per-nugget judge as the other abilities */
const evaluateEventOrdering: Evaluate = async (rubric, llmResponse, _probingQuestion, model) => {
  const systemList = llmResponse.split("\n")
  const score = await eventOrderingScore(rubric, systemList, model)
  const { score: judgeScore, responses } = await judgeNuggets(rubric, llmResponse, model)
  return { ...score, llm_judge_score: judgeScore, llm_judge_responses: responses }
}

/**
 * ability -> scoring function, as run_evaluation.run_evaluation dispatches (the if/elif chain on `key`).
 * Nine of the ten functions are the same per-nugget judge; the tests check the names against those the Python
 * adapter read from the pinned file.
 */
export const DISPATCH: Record<string, string> = {
  abstention: "evaluate_abstention",
  contradiction_resolution: "evaluate_contradiction_resolution",
  event_ordering: "evaluate_event_ordering",
  information_extraction: "evaluate_information_extraction",
  instruction_following: "evaluate_instruction_following",
  knowledge_update: "evaluate_knowledge_update",
  multi_session_reasoning: "evaluate_multi_session_reasoning",
  preference_following: "evaluate_preference_following",
  summarization: "evaluate_summarization",
  temporal_reasoning: "evaluate_temporal_reasoning",
}

export const EVALUATE: Record<string, Evaluate> = Object.fromEntries(
  Object.entries(DISPATCH).map(([ability, fn]) => [
    ability,
    fn === "evaluate_event_ordering" ? evaluateEventOrdering : evaluateNuggets,
  ])
)
