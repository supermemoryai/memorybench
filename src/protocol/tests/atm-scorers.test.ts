/**
 * The ATM-Bench scorers against what the authors' Python functions returned on adversarial inputs
 * (fixtures/atm_scorers.json, recorded by scripts/protocol/atm_scorer_fixtures.py before the Python runner was
 * removed; outputs are stored as digests): gold answers crossed with perturbed predictions, and every character
 * class the ported patterns use, checked code point by code point against Python's `re`.
 *
 * The inputs are made of the dataset's questions and answers, which this repository does not redistribute. They
 * are stored enciphered with a keystream taken from the pinned question files, so reading them needs the dataset
 * (`protocol fetch`).
 */

import { describe, expect, test } from "bun:test"
import { createHash } from "crypto"
import { readFileSync } from "fs"
import { join } from "path"
import { ensure } from "../official"
import { pyJsonLoads } from "../pycompat"
import { PyPattern } from "../pyre"
import * as N from "../../benchmarks/atmbench/normalizer"
import {
  deterministicAccuracyCore,
  extractListIdsFromText,
  listJaccardCore,
  parseJudgeResponse,
  safeFilename,
} from "../../benchmarks/atmbench/evaluate-qa"
import { documentId, extractFinalAnswer, statedToday } from "../../benchmarks/atmbench/protocol"
import { digest, FIXTURES } from "./parity"

/** One row per input, in the order of `inputs`, with one output digest per function of the header lists */
interface Recorded {
  classes: { pattern: string; ignore_case: boolean; ranges: number[] }[]
  text_functions: string[]
  question_functions: string[]
  pair_functions: string[]
  reference_dates: (string | null)[]
  /** base64 of the enciphered JSON `{texts, questions}` */
  inputs: string
  inputs_sha256: string
  texts: string[][]
  questions: string[][]
  /** [gold text index, prediction text index, question index, ...digests] */
  pairs: (number | string)[][]
}

const QUESTION_FILES = ["data/atm-bench/atm-bench.json", "data/atm-bench/atm-bench-hard.json"]

/** The recorded inputs: XOR with SHAKE-256 of the pinned question files, as the generator enciphered them */
function inputs(recorded: Recorded): { texts: string[]; questions: string[] } {
  const data = Buffer.from(recorded.inputs, "base64")
  const seed = createHash("shake256", { outputLength: data.length }).update(
    "memorybench atm_scorers fixture\0"
  )
  for (const path of QUESTION_FILES) seed.update(readFileSync(ensure("atm_data", path)))
  const stream = seed.digest()
  const plain = Buffer.from(data.map((byte, i) => byte ^ stream[i]))
  if (createHash("sha256").update(plain).digest("hex") !== recorded.inputs_sha256)
    throw new Error("atm_scorers.json was recorded with other question files than the pinned ones")
  return JSON.parse(plain.toString("utf8"))
}

const recorded = pyJsonLoads(
  readFileSync(process.env.ATM_SCORERS ?? join(FIXTURES, "atm_scorers.json"), "utf8")
) as Recorded
const plain = inputs(recorded)
/** Rows with their input first, then the digests */
const fixture = {
  ...recorded,
  texts: recorded.texts.map((digests, i) => [plain.texts[i], ...digests]),
  questions: recorded.questions.map((digests, i) => [plain.questions[i], ...digests]),
}

/** A thrown error as the generator recorded a Python exception */
function call(fn: () => unknown): unknown {
  try {
    return fn()
  } catch (exc) {
    const err = exc as Error
    return { error: `${err.name}: ${err.message}` }
  }
}

const dateText = (d: N.PyDate | null) =>
  d &&
  `${String(d.year).padStart(4, "0")}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`

const SINGLE: Record<string, (text: string) => unknown> = {
  normalize_text: N.normalizeText,
  aggressive_preprocess: N.aggressivePreprocess,
  strip_parenthetical_details: N.stripParentheticalDetails,
  strip_currency_breakdowns: N.stripCurrencyBreakdowns,
  normalize_between_to_range: N.normalizeBetweenToRange,
  strip_leading_articles: N.stripLeadingArticles,
  strip_context_phrases: N.stripContextPhrases,
  is_abstention: N.isAbstention,
  extract_dates: N.extractDates,
  extract_times: N.extractTimes,
  remove_date_time_text: N.removeDateTimeText,
  extract_numbers: N.extractNumbers,
  extract_currency_amounts: N.extractCurrencyAmounts,
  extract_codes: N.extractCodes,
  tokenize: N.tokenize,
  split_list_items: N.splitListItems,
  extract_reference_date: (t) => dateText(N.extractReferenceDate(t)),
  extract_list_ids: extractListIdsFromText,
  parse_judge_response: parseJudgeResponse,
  safe_filename: safeFilename,
  extract_final_answer: extractFinalAnswer,
  stated_today: statedToday,
  document_id: documentId,
}

const DOUBLE: Record<string, (a: string, b: string) => unknown> = {
  token_subset_match: N.tokenSubsetMatch,
  location_token_match: N.locationTokenMatch,
  semantic_units_match: N.semanticUnitsMatch,
  list_jaccard: listJaccardCore,
  normalize_currency_codes: (a, b) =>
    N.normalizeCurrencyCodes(
      [...a.split(/[\s\x1c-\x1f\x85]+/u), ...b.split(/[\s\x1c-\x1f\x85]+/u)].filter(Boolean)
    ),
}

function parseRef(ref: string | null): N.PyDate | null {
  return ref === null
    ? null
    : N.pyDate(Number(ref.slice(0, 4)), Number(ref.slice(5, 7)), Number(ref.slice(8, 10)))
}

describe("ATM-Bench scorers match the authors' Python functions", () => {
  test("character classes, code point by code point", () => {
    const wrong: string[] = []
    for (const c of fixture.classes) {
      const re = new PyPattern(c.pattern, { ignoreCase: c.ignore_case })
      const expected = new Set<number>()
      for (let i = 0; i < c.ranges.length; i += 2)
        for (let cp = c.ranges[i]; cp <= c.ranges[i + 1]; cp++) expected.add(cp)
      for (let cp = 0; cp <= 0x10ffff; cp++) {
        if (cp >= 0xd800 && cp <= 0xdfff) continue
        if ((re.fullmatch(String.fromCodePoint(cp)) !== null) !== expected.has(cp))
          wrong.push(`${c.pattern} U+${cp.toString(16)}`)
      }
    }
    expect(wrong.slice(0, 20)).toEqual([])
  }, 120_000)

  test(`single-text functions on ${fixture.texts.length} answers and ${fixture.questions.length} questions`, () => {
    const wrong: string[] = []
    for (const [rows, names] of [
      [fixture.texts, fixture.text_functions],
      [fixture.questions, fixture.question_functions],
    ] as const) {
      for (const [text, ...digests] of rows) {
        names.forEach((name, i) => {
          if (digest(call(() => SINGLE[name](text))) !== digests[i])
            wrong.push(`${name}(${JSON.stringify(text)})`)
        })
      }
    }
    expect(wrong.slice(0, 20)).toEqual([])
  }, 300_000)

  test(`scorers on ${fixture.pairs.length} (gold, prediction) pairs`, () => {
    const refs = fixture.reference_dates
    const wrong: string[] = []
    fixture.pairs.forEach(([g, p, q, ...digests], n) => {
      const gold = fixture.texts[g as number][0]
      const pred = fixture.texts[p as number][0]
      const question = fixture.questions[q as number][0]
      const pairFunctions: Record<string, () => unknown> = {
        core: () => deterministicAccuracyCore(gold, pred, question),
        ...Object.fromEntries(
          Object.entries(DOUBLE).map(([name, fn]) => [name, () => fn(gold, pred)])
        ),
        // The generator used reference dates n and n + 1 (cyclically) for pair n
        resolve_0: () => N.resolveRelativeDates(pred, parseRef(refs[n % refs.length])),
        resolve_1: () => N.resolveRelativeDates(pred, parseRef(refs[(n + 1) % refs.length])),
      }
      fixture.pair_functions.forEach((name, i) => {
        if (digest(call(pairFunctions[name])) !== digests[i])
          wrong.push(`${name} ${JSON.stringify([gold, pred, question])}`)
      })
    })
    expect(wrong.slice(0, 20)).toEqual([])
  }, 300_000)
})
