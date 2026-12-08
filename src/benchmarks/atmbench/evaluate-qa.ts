/**
 * Port of the parts of the authors' `memqa/utils/evaluator/evaluate_qa.py` (pinned in pins.toml) that score
 * one question of a run: `run_atm` with the exact-match scorer of `number` questions, the Jaccard scorer of
 * `list_recall` questions and the LLM judge of `open_end` questions (`run_llm_judge`: prompt, the request their
 * OpenAI client builds, reading the reply, the retry and fallback-model rule), and `summarize_atm`.
 *
 * Function names follow the original, so the two can be read side by side. What the original does for
 * checkpoint files, worker threads and progress output is left out: the harness runs one question at a time
 * and records every call itself.
 */

import { truthy } from "../../protocol/context"
import {
  pyFloat,
  pyJsonLoads,
  pyLen,
  pySlice,
  pyStr,
  pyStrip,
  PyValueError,
} from "../../protocol/pycompat"
import { isPyAlnum } from "../../protocol/pyctype"
import { PyPattern } from "../../protocol/pyre"
import {
  aggressivePreprocess,
  extractCodes,
  extractCurrencyAmounts,
  extractDates,
  extractNumbers,
  extractReferenceDate,
  extractTimes,
  isAbstention,
  locationTokenMatch,
  normalizeBetweenToRange,
  normalizeCurrencyCodes,
  normalizeText,
  removeDateTimeText,
  resolveRelativeDates,
  semanticUnitsMatch,
  splitListItems,
  stripContextPhrases,
  stripCurrencyBreakdowns,
  stripLeadingArticles,
  stripParentheticalDetails,
  tokenSubsetMatch,
} from "./normalizer"
import { LLM_JUDGE_PROMPT } from "./protocol-prompts"

/** Question types, from the pinned memqa/utils/evaluator/qtype_utils.py */
export const QTYPE_NUMBER = "number"
export const QTYPE_LIST = "list_recall"
export const QTYPE_OPEN = "open_end"
export const QTYPES = [QTYPE_NUMBER, QTYPE_LIST, QTYPE_OPEN]

type Row = Record<string, unknown>

const RE_MEDIA_ID = new PyPattern(String.raw`\b(\d{8}_\d{6})\b`)
const RE_EMAIL_ID = new PyPattern(String.raw`\b(email\d+)\b`, { ignoreCase: true })
const CODE_LABEL = new PyPattern(String.raw`\b(?:CODE|ID|REFERENCE|REF|NUMBER|NUM|LABEL):\s*`)

export function extractListIdsFromText(text: string): string[] {
  if (!text) return []
  const ids: string[] = []
  const seen = new Set<string>()
  for (const m of RE_MEDIA_ID.finditer(text)) {
    if (!seen.has(m[1])) {
      seen.add(m[1])
      ids.push(m[1])
    }
  }
  for (const m of RE_EMAIL_ID.finditer(text)) {
    const v = m[1].toLowerCase()
    if (!seen.has(v)) {
      seen.add(v)
      ids.push(v)
    }
  }
  return ids
}

export function safeFilename(value: string): string {
  return Array.from(value, (ch) => (isPyAlnum(ch) || ch === "-" || ch === "_" ? ch : "_")).join("")
}

function dateComponentMatch(gt: string, pred: string): boolean {
  if (gt.length === 4 || pred.length === 4) return gt.slice(-4) === pred.slice(-4)
  return gt === pred
}

/** `str.split("-", 1)` */
function splitOnce(s: string): [string, string] {
  const i = s.indexOf("-")
  return [s.slice(0, i), s.slice(i + 1)]
}

function dateTokenMatch(gtToken: string, predToken: string): boolean {
  if (gtToken.includes("-")) {
    if (!predToken.includes("-")) return false
    const [gtStart, gtEnd] = splitOnce(gtToken)
    const [predStart, predEnd] = splitOnce(predToken)
    return dateComponentMatch(gtStart, predStart) && dateComponentMatch(gtEnd, predEnd)
  }
  return dateComponentMatch(gtToken, predToken)
}

function datesMatch(gtTokens: string[], predTokens: string[]): boolean {
  const remaining = [...predTokens]
  for (const gt of gtTokens) {
    const idx = remaining.findIndex((pred) => dateTokenMatch(gt, pred))
    if (idx < 0) return false
    remaining.splice(idx, 1)
  }
  return true
}

/** `Counter(expected) == Counter(actual)` */
function tokensMatch(expected: string[], actual: string[]): boolean {
  if (expected.length !== actual.length) return false
  const counts = new Map<string, number>()
  for (const t of expected) counts.set(t, (counts.get(t) ?? 0) + 1)
  for (const t of actual) {
    const n = counts.get(t)
    if (!n) return false
    counts.set(t, n - 1)
  }
  return true
}

/** The exact-match scorer of `number` questions: (correct, normalised prediction) */
export function deterministicAccuracyCore(
  groundTruth: string,
  prediction: string,
  question: string | null
): [boolean, string] {
  const isAbstGt = isAbstention(groundTruth)
  const isAbstPred = isAbstention(prediction)

  const referenceDate = extractReferenceDate(question || "")
  const gtResolved = resolveRelativeDates(groundTruth, referenceDate)
  const predResolved = resolveRelativeDates(prediction, referenceDate)

  const clean = (text: string) =>
    stripLeadingArticles(
      normalizeBetweenToRange(
        stripCurrencyBreakdowns(stripParentheticalDetails(aggressivePreprocess(text)))
      )
    )
  const gtClean = clean(gtResolved)
  const predClean = clean(predResolved)

  const gtNormalized = normalizeText(gtClean)
  const predNormalized = normalizeText(predClean)

  if (isAbstGt || isAbstPred) return [isAbstGt && isAbstPred, predNormalized]

  const gtCodes = extractCodes(gtClean)
  if (gtCodes.length) {
    const predStripped = CODE_LABEL.sub("", predClean.toUpperCase())
    if (!gtCodes.every((code) => predStripped.includes(code))) return [false, predNormalized]
  }

  const gtDates = extractDates(gtClean)
  const predDates = extractDates(predClean)
  if (gtDates.length) {
    if (!predDates.length) return [false, predNormalized]
    if (!datesMatch(gtDates, predDates)) return [false, predNormalized]
  }

  const gtTimes = extractTimes(gtClean)
  const predTimes = extractTimes(predClean)
  if (gtTimes.length && predTimes.length && !tokensMatch(gtTimes, predTimes))
    return [false, predNormalized]

  if (gtDates.length || gtTimes.length) {
    const gtRemainder = stripContextPhrases(normalizeText(removeDateTimeText(gtClean)))
    const predRemainder = stripContextPhrases(normalizeText(removeDateTimeText(predClean)))
    if (!gtRemainder) return [true, predNormalized]
    if (tokenSubsetMatch(gtRemainder, predRemainder)) return [true, predNormalized]
  }

  const gtCleanNoDates = removeDateTimeText(gtClean)
  const predCleanNoDates = removeDateTimeText(predClean)
  let [gtNumbers, gtCurrencies] = extractNumbers(gtCleanNoDates)
  let [predNumbers, predCurrencies] = extractNumbers(predCleanNoDates)
  const gtAmounts = extractCurrencyAmounts(gtCleanNoDates)
  const predAmounts = extractCurrencyAmounts(predCleanNoDates)

  if (gtCurrencies.length) {
    const gtNorm = normalizeCurrencyCodes(gtCurrencies)
    const predNorm = normalizeCurrencyCodes(predCurrencies)
    if (predNorm.length && !tokensMatch(gtNorm, predNorm)) return [false, predNormalized]
  }

  if (gtAmounts.length) {
    if (!predAmounts.length) return [false, predNormalized]
    if (!tokensMatch(gtAmounts, predAmounts)) return [false, predNormalized]
    gtNumbers = gtNumbers.filter((n) => !gtAmounts.includes(n))
    predNumbers = predNumbers.filter((n) => !predAmounts.includes(n))
  }

  if (gtNumbers.length) {
    if (!predNumbers.length) return [false, predNormalized]
    if (!tokensMatch(gtNumbers, predNumbers)) return [false, predNormalized]
  }

  const gtItems = splitListItems(gtClean)
  if (gtItems.length >= 2)
    return [gtItems.every((item) => predNormalized.includes(item)), predNormalized]

  if (gtNormalized.startsWith("yes") || gtNormalized.startsWith("no")) {
    if (predNormalized === "yes" || predNormalized === "no")
      return [gtNormalized.startsWith(predNormalized), predNormalized]
  }
  if (locationTokenMatch(gtClean, predClean)) return [true, predNormalized]
  if (pyLen(gtNormalized) >= 3 && predNormalized.includes(gtNormalized))
    return [true, predNormalized]
  if (pyLen(predNormalized) >= 3 && gtNormalized.includes(predNormalized))
    return [true, predNormalized]
  if (tokenSubsetMatch(gtClean, predClean)) return [true, predNormalized]
  if (semanticUnitsMatch(gtClean, predClean)) return [true, predNormalized]
  return [gtNormalized === predNormalized, predNormalized]
}

function predictionListItems(prediction: string): string[] {
  const ids = extractListIdsFromText(prediction)
  if (ids.length) return ids
  return splitListItems(prediction).filter((item) => item)
}

/** The scorer of `list_recall` questions: (Jaccard similarity, the prediction's items) */
export function listJaccardCore(groundTruth: string, prediction: string): [number, string[]] {
  const gtItems = new Set(splitListItems(groundTruth).filter((item) => item))
  const predList = predictionListItems(prediction)
  const predItems = new Set(predList)
  if (gtItems.size === 0 && predItems.size === 0) return [1, predList]
  if (gtItems.size === 0) return [0, predList]
  const union = new Set([...gtItems, ...predItems])
  const intersection = [...gtItems].filter((item) => predItems.has(item)).length
  return [intersection / union.size, predList]
}

export class JudgeResponseError extends Error {
  constructor(
    message: string,
    readonly retryable = true
  ) {
    super(message)
  }
}

export class OpenAIEmptyResponseError extends JudgeResponseError {
  override name = "OpenAIEmptyResponseError"
  constructor() {
    super("Empty OpenAI response output_text", true)
  }
}

export class OpenAIRefusalError extends JudgeResponseError {
  override name = "OpenAIRefusalError"
  constructor(refusalText: string) {
    super(pyStrip(refusalText) || "OpenAI judge refused to answer", false)
  }
}

type Obj = Record<string, unknown>

/** `_coerce_openai_obj` for the JSON values of a recorded response: a dict as it is, anything else as {} */
function coerceOpenaiObj(value: unknown): Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {}
}

/** `d.get(key)`: JSON null and a missing key are both None */
const get = (d: Obj, key: string): unknown => d[key] ?? null
/** `a or b or c` */
const or = (...values: unknown[]): unknown => values.find(truthy) ?? values[values.length - 1]

/** What the authors' client reads from a Responses API reply: its text, or failing that a refusal */
export interface JudgeResponse {
  output_text: string
  output: unknown[]
}

export function extractOpenaiResponseTextAndRefusal(response: JudgeResponse): [string, string] {
  if (response.output_text) {
    const text = pyStrip(response.output_text)
    if (text) return [text, ""]
  }
  const texts: string[] = []
  const refusals: string[] = []
  const collectRefusal = (value: unknown): void => {
    if (typeof value === "string") {
      const refusal = pyStrip(value)
      if (refusal) refusals.push(refusal)
    } else if (Array.isArray(value)) {
      value.forEach(collectRefusal)
    } else if (value !== null && value !== undefined) {
      const refusal = pyStrip(pyStr(value))
      if (refusal) refusals.push(refusal)
    }
  }
  for (const item of response.output) {
    const itemDict = coerceOpenaiObj(item)
    if (Object.keys(itemDict).length === 0) continue
    if (get(itemDict, "type") === "refusal")
      collectRefusal(or(get(itemDict, "refusal"), get(itemDict, "text"), get(itemDict, "content")))
    const content = get(itemDict, "content")
    if (typeof content === "string" && pyStrip(content)) {
      texts.push(pyStrip(content))
    } else if (Array.isArray(content)) {
      for (const part of content) {
        const partDict = coerceOpenaiObj(part)
        if (Object.keys(partDict).length === 0) continue
        const partType = pyStr(partDict.type === undefined ? "" : partDict.type)
        const partText = get(partDict, "text")
        if ((partType === "output_text" || partType === "text") && truthy(partText))
          texts.push(pyStrip(pyStr(partText)))
        if (partType === "refusal")
          collectRefusal(
            or(get(partDict, "refusal"), get(partDict, "text"), get(partDict, "content"))
          )
        else if (get(partDict, "refusal") !== null) collectRefusal(get(partDict, "refusal"))
      }
    }
    if (get(itemDict, "refusal") !== null) collectRefusal(get(itemDict, "refusal"))
  }
  if (texts.length) return [pyStrip(texts.filter((t) => t).join("\n")), ""]
  return ["", pyStrip(refusals.filter((t) => t).join("\n"))]
}

/** The judge configuration `build_judge_config` returns for the flags of the authors' common_eval.sh */
export interface JudgeConfig {
  model: string
  max_tokens: number
  temperature: number | null
  reasoning_effort: string
  fallback_model: string
  fallback_after_retries: number
}

/** `responses.create(**kwargs)`: sends the body and returns the reply */
export type ResponsesCreate = (body: Obj) => Promise<JudgeResponse>

/** The keyword arguments `EvaluatorLLM._chat_openai` passes to `responses.create` for one user message */
export function judgeRequestBody(config: JudgeConfig, prompt: string): Obj {
  const model = config.model
  if (!model) throw new Error("ValueError: Model is required for OpenAI provider")
  const lower = model.toLowerCase()
  const isNewerModel = ["gpt-5", "o1", "o3", "o4"].some((x) => lower.includes(x))
  // A single user message is sent as its text; an empty one falls through to the transcript form
  const input = prompt || `USER: ${prompt}\nASSISTANT:`
  const kwargs: Obj = { model, input }
  if (config.reasoning_effort) kwargs.reasoning = { effort: config.reasoning_effort }
  if (config.max_tokens) kwargs.max_output_tokens = config.max_tokens
  if (config.temperature !== null && !isNewerModel) kwargs.temperature = config.temperature
  return kwargs
}

async function chatOpenai(
  config: JudgeConfig,
  prompt: string,
  create: ResponsesCreate
): Promise<string> {
  const response = await create(judgeRequestBody(config, prompt))
  const [outputText, refusalText] = extractOpenaiResponseTextAndRefusal(response)
  if (outputText) return outputText
  if (refusalText) throw new OpenAIRefusalError(refusalText)
  throw new OpenAIEmptyResponseError()
}

export function buildJudgePrompt(question: string, answer: string, prediction: string): string {
  return LLM_JUDGE_PROMPT.split("{{question}}")
    .join(question)
    .split("{{answer}}")
    .join(answer)
    .split("{{prediction}}")
    .join(prediction)
}

export function parseJudgeResponse(rawText: string): Obj {
  const start = rawText.indexOf("{")
  const end = rawText.lastIndexOf("}")
  if (start !== -1 && end !== -1 && end > start) {
    try {
      const payload = pyJsonLoads(rawText.slice(start, end + 1)) as Obj
      if (Object.hasOwn(payload, "accuracy")) return payload
    } catch (exc) {
      // json.JSONDecodeError, a ValueError
      if (!(exc instanceof PyValueError)) throw exc
    }
  }
  const rawLower = rawText.toLowerCase()
  let accuracy: boolean
  if (rawLower.includes('"accuracy": true') || rawLower.includes('"accuracy":true')) accuracy = true
  else if (rawLower.includes('"accuracy": false') || rawLower.includes('"accuracy":false'))
    accuracy = false
  else
    accuracy = ["accurate", "correct", "matches", "true", "yes"].some((phrase) =>
      rawLower.includes(phrase)
    )
  const explanation = pyLen(rawText) < 500 ? rawText : pySlice(rawText, 0, 500) + "..."
  return { accuracy, explanation, parse_fallback: true }
}

export interface QA {
  id: string
  question: string
  answer: string
  qtype: string
}

/**
 * `run_llm_judge` for one question. `transportError` tells whether an error came from the harness's call
 * (an HTTP failure after the transport's retries): such an error ends the question at once and is re-raised,
 * where the authors' loop would count it as a failed attempt (see protocol.ts).
 */
export async function runLlmJudge(
  qa: QA,
  prediction: string,
  qtype: string,
  config: JudgeConfig,
  maxRetries: number,
  create: ResponsesCreate,
  transportError: (exc: unknown) => boolean
): Promise<Row> {
  const question = qa.question
  const groundTruth = qa.answer
  let retryCount = 0
  let lastError: string | null = null
  let maxRetriesEffective = maxRetries
  let currentModel = config.model
  let fallbackModel = pyStrip(config.fallback_model || "")
  if (fallbackModel === currentModel) fallbackModel = ""
  const fallbackAfterRetries = Math.max(0, config.fallback_after_retries || 0)
  let fallbackUsed = false
  let fallbackTrigger = ""

  const maybeSwitchToFallback = (reason: string, forced: boolean): boolean => {
    if (!fallbackModel || fallbackUsed || currentModel === fallbackModel) return false
    if (!forced && retryCount < fallbackAfterRetries) return false
    fallbackUsed = true
    fallbackTrigger = reason
    currentModel = fallbackModel
    return true
  }
  const fallbackFields = (): Row =>
    fallbackUsed
      ? {
          fallback_model_used: true,
          fallback_model: fallbackModel,
          fallback_trigger: fallbackTrigger,
        }
      : {}

  while (retryCount < maxRetriesEffective) {
    try {
      const prompt = buildJudgePrompt(question, groundTruth, prediction)
      const responseText = await chatOpenai({ ...config, model: currentModel }, prompt, create)
      const parsed = parseJudgeResponse(responseText)
      const accuracy =
        pyStr(Object.hasOwn(parsed, "accuracy") ? parsed.accuracy : "false").toLowerCase() ===
        "true"
      const result: Row = {
        id: qa.id,
        question,
        ground_truth: groundTruth,
        prediction,
        qtype,
        accuracy,
        explanation: Object.hasOwn(parsed, "explanation") ? parsed.explanation : "",
        raw_response: responseText,
        judge_model: currentModel,
      }
      if (truthy(parsed.parse_fallback)) result.parse_fallback = true
      if (retryCount > 0) result.retry_count = retryCount
      return { ...result, ...fallbackFields() }
    } catch (exc) {
      if (transportError(exc)) throw exc
      lastError = exc instanceof Error ? exc.message : String(exc)
      retryCount += 1
      const rateLimited = lastError.includes("429")
      const nonRetryable = exc instanceof JudgeResponseError && !exc.retryable
      if (rateLimited && maxRetriesEffective < 10) maxRetriesEffective = 10
      if (maybeSwitchToFallback(lastError, nonRetryable)) continue
      if (nonRetryable) break
    }
  }
  return {
    id: qa.id,
    question,
    ground_truth: groundTruth,
    prediction,
    accuracy: false,
    explanation: `Failed after ${retryCount} retries: ${lastError}`,
    raw_response: `ERROR after ${retryCount} retries: ${lastError}`,
    error: lastError,
    retry_count: retryCount,
    failed: true,
    judge_model: currentModel,
    ...fallbackFields(),
    // run_llm_judge adds the question type to a row that lacks it
    qtype,
  }
}

/** `normalize_qtype_value`. The answer-based detection of the original is never reached: the adapter admits only the three types. */
export function normalizeQtypeValue(raw: string | null): string {
  if (raw) {
    const value = pyStrip(String(raw)).toLowerCase()
    if (["number", "num", "numeric"].includes(value)) return QTYPE_NUMBER
    if (["list_recall", "list-recall", "list", "listrecall"].includes(value)) return QTYPE_LIST
    if (["open_end", "open-end", "open", "openended", "open-ended", "open_ended"].includes(value))
      return QTYPE_OPEN
  }
  throw new Error(
    `question type ${JSON.stringify(raw)} would need detect_qtype(), which this port does not include`
  )
}

function mergeAtmRow(base: Row, qa: QA, prediction: string, qtype: string, metric: string): Row {
  const merged: Row = { ...base }
  if (!("id" in merged)) merged.id = qa.id
  if (!("question" in merged)) merged.question = qa.question
  if (!("ground_truth" in merged)) merged.ground_truth = qa.answer
  if (!("prediction" in merged)) merged.prediction = prediction
  merged.qtype = qtype
  merged.metric = metric
  return merged
}

export function coerceAccuracy(value: unknown): number {
  if (typeof value === "boolean") return value ? 1 : 0
  let score: number
  try {
    score = pyFloat(value)
  } catch {
    return 0
  }
  if (score < 0) return 0
  if (score > 1) return 1
  return score
}

/** `run_atm` on one question, with no checkpoint files: the authors' result row for it */
export async function runAtm(
  qa: QA,
  prediction: string,
  config: JudgeConfig,
  maxRetries: number,
  create: ResponsesCreate,
  transportError: (exc: unknown) => boolean
): Promise<Row> {
  const qtype = normalizeQtypeValue(qa.qtype)
  if (qtype === QTYPE_NUMBER) {
    const [isCorrect, normalizedPrediction] = deterministicAccuracyCore(
      qa.answer,
      prediction,
      qa.question
    )
    return {
      id: qa.id,
      question: qa.question,
      ground_truth: qa.answer,
      prediction,
      normalized_prediction: normalizedPrediction,
      qtype,
      metric: "em",
      accuracy: isCorrect,
    }
  }
  if (qtype === QTYPE_LIST) {
    const [score, items] = listJaccardCore(qa.answer, prediction)
    return {
      id: qa.id,
      question: qa.question,
      ground_truth: qa.answer,
      prediction,
      normalized_prediction: items.join(", "),
      qtype,
      metric: "jaccard",
      accuracy: score,
    }
  }
  const row = await runLlmJudge(qa, prediction, qtype, config, maxRetries, create, transportError)
  return mergeAtmRow(row, qa, prediction, QTYPE_OPEN, "llm")
}

export interface AtmSummary {
  count: number
  correct: number
  accuracy: number
  by_qtype: Record<string, { count: number; correct: number; accuracy: number }>
}

export function summarizeAtm(rows: { qtype: string; accuracy: unknown }[]): AtmSummary {
  const totals: Record<string, { count: number; correct: number }> = {
    [QTYPE_NUMBER]: { count: 0, correct: 0 },
    [QTYPE_LIST]: { count: 0, correct: 0 },
    [QTYPE_OPEN]: { count: 0, correct: 0 },
  }
  let totalScore = 0
  for (const row of rows) {
    let qtype = String(row.qtype || QTYPE_OPEN).toLowerCase()
    if (!(qtype in totals)) qtype = QTYPE_OPEN
    totals[qtype].count += 1
    const score = coerceAccuracy(row.accuracy)
    totals[qtype].correct += score
    totalScore += score
  }
  const byQtype: AtmSummary["by_qtype"] = {}
  for (const [qtype, { count, correct }] of Object.entries(totals)) {
    byQtype[qtype] = { count, correct, accuracy: count ? correct / count : 0 }
  }
  return {
    count: rows.length,
    correct: totalScore,
    accuracy: rows.length ? totalScore / rows.length : 0,
    by_qtype: byQtype,
  }
}

interface RetrievalDetail {
  id: string
  gt_evidence_ids: string[]
  retrieval_ids: string[]
}

/** `compute_metrics` of the pinned evaluate_retrieval/comprehensive_eval.py */
export function computeMetrics(
  details: RetrievalDetail[],
  kValues: number[]
): Record<string, unknown> {
  const totals: Record<string, number> = Object.fromEntries(kValues.map((k) => [`recall@${k}`, 0]))
  totals["recall@gt"] = 0
  totals["hit@1"] = 0
  let countWithGt = 0
  let emptyGt = 0
  const gtCounts: number[] = []
  for (const item of details) {
    const gtIds = item.gt_evidence_ids ?? []
    const retrievalIds = item.retrieval_ids ?? []
    if (!gtIds.length) {
      emptyGt += 1
      continue
    }
    const gtSet = new Set(gtIds)
    const gtCount = gtSet.size
    countWithGt += 1
    gtCounts.push(gtCount)
    for (const k of kValues)
      totals[`recall@${k}`] += overlap(gtSet, retrievalIds.slice(0, k)) / gtCount
    totals["recall@gt"] +=
      overlap(gtSet, retrievalIds.slice(0, Math.min(gtCount, retrievalIds.length))) / gtCount
    totals["hit@1"] += retrievalIds.length && gtSet.has(retrievalIds[0]) ? 1 : 0
  }
  const denom = countWithGt || 1
  const metrics = Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, v / denom]))
  const gtStats: Record<string, number> = { count_with_gt: countWithGt, count_empty_gt: emptyGt }
  if (gtCounts.length) {
    gtStats.gt_count_avg = gtCounts.reduce((a, b) => a + b, 0) / gtCounts.length
    gtStats.gt_count_min = Math.min(...gtCounts)
    gtStats.gt_count_max = Math.max(...gtCounts)
  }
  return { count: details.length, metrics, gt_stats: gtStats }
}

function overlap(gtSet: Set<string>, ids: string[]): number {
  return [...new Set(ids)].filter((id) => gtSet.has(id)).length
}

/** `compute_joint_accuracy` of the pinned evaluate_retrieval/joint_accuracy.py */
export function computeJointAccuracy(
  details: RetrievalDetail[],
  atmResults: Record<string, { accuracy: number }>,
  kValues: number[]
): Record<string, unknown> {
  const totals: Record<string, number> = {
    ...Object.fromEntries(kValues.map((k) => [`joint_strict@${k}`, 0])),
    ...Object.fromEntries(kValues.map((k) => [`joint_partial@${k}`, 0])),
  }
  let countWithGt = 0
  let emptyGt = 0
  let missingAnswer = 0
  for (const item of details) {
    const gtIds = item.gt_evidence_ids ?? []
    const retrievalIds = item.retrieval_ids ?? []
    if (!gtIds.length) {
      emptyGt += 1
      continue
    }
    if (!Object.hasOwn(atmResults, item.id)) {
      missingAnswer += 1
      continue
    }
    const answerCorrect = truthy(atmResults[item.id].accuracy)
    const gtSet = new Set(gtIds)
    countWithGt += 1
    for (const k of kValues) {
      const topk = new Set(retrievalIds.slice(0, k))
      const recall = overlap(gtSet, [...topk]) / gtSet.size
      totals[`joint_strict@${k}`] += answerCorrect && [...gtSet].every((id) => topk.has(id)) ? 1 : 0
      totals[`joint_partial@${k}`] += (answerCorrect ? 1 : 0) * recall
    }
  }
  const denom = countWithGt || 1
  return {
    count: details.length,
    metrics: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, v / denom])),
    counts: { count_with_gt: countWithGt, count_empty_gt: emptyGt, missing_answer: missingAnswer },
  }
}
