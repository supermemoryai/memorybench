/**
 * Port of the authors' answer normalisation, `memqa/utils/evaluator/normalizer.py` at the commit pinned in
 * pins.toml. The exact-match scorer of `number` questions and the list scorer of `list_recall` questions are
 * built on it (evaluate-qa.ts). Every pattern is the authors' Python pattern, compiled by pyre.ts so that it
 * matches what Python's `re` matches; every string method is the Python one (pycompat.ts).
 *
 * Python's Decimal stands in for numbers here: the scorers only compare values, so a number is represented by
 * a canonical string of its value after `Decimal.normalize()` (28 significant digits, rounded half to even).
 */

import { pyLen, pyRStrip, pyStrip, PyValueError } from "../../protocol/pycompat"
import { isPyAlpha, isPyDigit } from "../../protocol/pyctype"
import { pyInt, PyPattern } from "../../protocol/pyre"

/** ABSTENTION_PHRASES from the pinned memqa/utils/evaluator/config.py */
export const ABSTENTION_PHRASES = [
  "unknown",
  "abstention",
  "no information",
  "not available",
  "no evidence",
  "no evidnece",
  "insufficient information",
]

const MONTHS: Record<string, number> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sep: 9,
  sept: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
}

const MONTH_PATTERN = Object.keys(MONTHS).join("|")
const I = { ignoreCase: true }

const RE_ISO_DATE = new PyPattern(String.raw`\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b`)
const RE_COMPACT_DATE = new PyPattern(
  String.raw`\b((?:19|20)\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\b`
)
const RE_MONTH_DAY = new PyPattern(
  String.raw`\b(${MONTH_PATTERN})\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b`,
  I
)
const RE_DAY_MONTH = new PyPattern(
  String.raw`\b(\d{1,2})(?:st|nd|rd|th)?\s+(${MONTH_PATTERN})(?:,?\s*(\d{4}))?\b`,
  I
)
const RE_MONTH_RANGE = new PyPattern(
  String.raw`\b(${MONTH_PATTERN})\s+(\d{1,2})(?:st|nd|rd|th)?\s*(?:-|to|–)\s*(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b`,
  I
)
const RE_TIME_RANGE = new PyPattern(
  String.raw`\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:-|to|–|and)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b`,
  I
)
const RE_TIME_AMPM = new PyPattern(String.raw`\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b`, I)
const RE_TIME_24H = new PyPattern(String.raw`\b([01]?\d|2[0-3]):([0-5]\d)\b`)

const RE_CURRENCY_SYMBOL = new PyPattern(String.raw`[£$€]`)
const RE_CURRENCY_CODE = new PyPattern(String.raw`\b(USD|GBP|EUR|AUD|JOD)\b`, I)
const RE_CURRENCY_WORDS = new PyPattern(String.raw`\b(dollars?|usd|pounds?|gbp|euros?|eur)\b`, I)
const RE_NUMBER = new PyPattern(String.raw`\b\d{1,3}(?:,\d{3})*(?:\.\d+)?\b`)
const RE_CODE = new PyPattern(String.raw`\b[A-Z0-9]{4,}\b`, I)
const RE_TIME_AMPM_DOTS = new PyPattern(String.raw`\b(\d{1,2})(?::(\d{2}))?\s*(a\.m\.|p\.m\.)\b`, I)
const RE_CURRENCY_AMOUNT_PREFIX = new PyPattern(
  String.raw`(?P<symbol>[£$€])\s*(?P<number>\d{1,3}(?:,\d{3})*(?:\.\d+)?)`
)
const RE_CURRENCY_AMOUNT_SUFFIX = new PyPattern(
  String.raw`(?P<number>\d{1,3}(?:,\d{3})*(?:\.\d+)?)\s*(?P<code>USD|GBP|EUR|AUD|JOD|dollars?|pounds?|euros?)\b`,
  I
)

const LIST_SPLIT_PATTERN = new PyPattern(String.raw`\s*(?:,|;|\band\b|/)\s*`, I)
const TOKEN_PATTERN = new PyPattern(String.raw`[a-z0-9]+`, I)

export const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "of",
  "in",
  "at",
  "on",
  "for",
  "to",
  "and",
  "or",
  "by",
  "from",
  "with",
  "into",
  "is",
  "was",
  "were",
  "be",
  "been",
  "being",
])

export const ADDRESS_KEYWORDS = new Set([
  "street",
  "st",
  "road",
  "rd",
  "lane",
  "ln",
  "avenue",
  "ave",
  "drive",
  "dr",
  "place",
  "pl",
  "square",
  "sq",
  "close",
  "court",
  "ct",
  "way",
  "high",
  "highstreet",
  "boulevard",
  "blvd",
  "city",
  "town",
  "village",
  "county",
  "country",
  "oxford",
  "cambridge",
])

const NUMBER_WORDS: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
}

/**
 * DAYS_OF_WEEK is a set in the original, so its alternation order varies between Python processes. That
 * cannot change a match: every alternative is a whole word between two `\b`, so at most one can match.
 */
const DAYS_OF_WEEK = [
  "monday",
  "mon",
  "tuesday",
  "tue",
  "tues",
  "wednesday",
  "wed",
  "thursday",
  "thu",
  "thurs",
  "friday",
  "fri",
  "saturday",
  "sat",
  "sunday",
  "sun",
]

export const DAY_PATTERN = new PyPattern(
  String.raw`\b(` + DAYS_OF_WEEK.join("|") + String.raw`)\b`,
  I
)

const re = (pattern: string, ignoreCase = false) => new PyPattern(pattern, { ignoreCase })

const COMMA_IN_NUMBER = re(String.raw`(\d),(\d)`)
const UNIT_WORDS = re(String.raw`\b(\d+)\s+(spots?|hours?|sessions?|days?)\b`, true)
const WHITESPACE = re(String.raw`\s+`)
const ORDINAL = re(String.raw`\b(\d+)(st|nd|rd|th)\b`)
const PARENTHESES = re(String.raw`\([^)]+\)`)
const TOTALING = re(String.raw`,?\s*totaling\s+[£$€]\d+(?:\.\d+)?\s+for\s+\w+\s+sessions?`, true)
const COMPRISING = re(String.raw`,?\s*comprising\s+.*$`, true)
const PER_SESSION = re(String.raw`per\s+\d+[- ]minute\s+session`, true)
const BETWEEN = re(String.raw`\bbetween\s+`, true)
const AND = re(String.raw`\s+and\s+`, true)
const LEADING_ARTICLE = re(String.raw`^\s*(a|an|the)\s+`, true)
const CONTEXT_PATTERNS = [
  String.raw`\bit happened on\b`,
  String.raw`\bstarting at\b`,
  String.raw`\bfrom\s+\d`,
  String.raw`\bonwards\b`,
  String.raw`\btotaling\b`,
  String.raw`\bcomprising\b`,
  String.raw`\bwith pre-drinks at\b`,
  String.raw`\bwith pre-\w+\b`,
  String.raw`\band dinner at\b`,
  String.raw`\bdress code is\b`,
  String.raw`\bthe total cost was\b`,
  String.raw`\bcode:\s*`,
  String.raw`\bexpires?\s*`,
].map((p) => re(p, true))
const ORDINAL_SUFFIX_CODE = re(String.raw`^\d{1,2}(ST|ND|RD|TH)$`)
const RELATIVE_DATE_EXPLAINED = re(String.raw`(today|tonight|tomorrow|yesterday)\s*\([^)]+\)`, true)

/** The text value of a DateToken / TimeToken (frozen dataclasses compared by value) */
export type Token = string
/** A number, as the canonical string of its Decimal value */
export type DecimalKey = string

export function aggressivePreprocess(text: string): string {
  let cleaned = text
  cleaned = pyRStrip(cleaned, ".")
  cleaned = COMMA_IN_NUMBER.sub(String.raw`\1\2`, cleaned)
  cleaned = UNIT_WORDS.sub(String.raw`\1`, cleaned)
  return cleaned
}

export function normalizeText(text: string): string {
  let cleaned = WHITESPACE.sub(" ", pyStrip(text).toLowerCase())
  cleaned = ORDINAL.sub(String.raw`\1`, cleaned)
  cleaned = PARENTHESES.sub("", cleaned)
  cleaned = WHITESPACE.sub(" ", cleaned)
  cleaned = COMMA_IN_NUMBER.sub(String.raw`\1\2`, cleaned)
  return pyStrip(cleaned, "\t\n\r \"'`.,;:!?()[]{}")
}

export function stripParentheticalDetails(text: string): string {
  return pyStrip(WHITESPACE.sub(" ", PARENTHESES.sub("", text)))
}

export function stripCurrencyBreakdowns(text: string): string {
  let cleaned = TOTALING.sub("", text)
  cleaned = COMPRISING.sub("", cleaned)
  cleaned = PER_SESSION.sub("per session", cleaned)
  return pyStrip(WHITESPACE.sub(" ", cleaned))
}

export function normalizeBetweenToRange(text: string): string {
  return AND.sub(" to ", BETWEEN.sub("", text))
}

export function stripLeadingArticles(text: string): string {
  return LEADING_ARTICLE.sub("", text)
}

export function stripContextPhrases(text: string): string {
  let cleaned = text.toLowerCase()
  for (const pattern of CONTEXT_PATTERNS) cleaned = pattern.sub(" ", cleaned)
  cleaned = DAY_PATTERN.sub(" ", cleaned)
  return pyStrip(WHITESPACE.sub(" ", cleaned))
}

export function isAbstention(text: string): boolean {
  const normalized = normalizeText(text)
  return ABSTENTION_PHRASES.some((phrase) => normalized.includes(phrase))
}

function monthToNumber(name: string): number | null {
  return MONTHS[name.toLowerCase()] ?? null
}

const pad = (n: number, width: number) => String(n).padStart(width, "0")

function formatDate(year: number | null, month: number, day: number): string {
  if (year) return `${pad(year, 4)}${pad(month, 2)}${pad(day, 2)}`
  return `${pad(month, 2)}${pad(day, 2)}`
}

function formatRange(year: number | null, month: number, startDay: number, endDay: number): string {
  return `${formatDate(year, month, startDay)}-${formatDate(year, month, endDay)}`
}

const optInt = (s: string | undefined): number | null => (s ? pyInt(s) : null)

export function extractDates(text: string): Token[] {
  const tokens: Token[] = []
  for (const m of RE_ISO_DATE.finditer(text))
    tokens.push(formatDate(pyInt(m[1]), pyInt(m[2]), pyInt(m[3])))
  for (const m of RE_COMPACT_DATE.finditer(text))
    tokens.push(formatDate(pyInt(m[1]), pyInt(m[2]), pyInt(m[3])))
  for (const m of RE_MONTH_RANGE.finditer(text)) {
    const month = monthToNumber(m[1])
    if (!month) continue
    tokens.push(formatRange(optInt(m[4]), month, pyInt(m[2]), pyInt(m[3])))
  }
  const withoutRanges = RE_MONTH_RANGE.sub(" ", text)
  for (const m of RE_MONTH_DAY.finditer(withoutRanges)) {
    const month = monthToNumber(m[1])
    if (!month) continue
    tokens.push(formatDate(optInt(m[3]), month, pyInt(m[2])))
  }
  for (const m of RE_DAY_MONTH.finditer(withoutRanges)) {
    const day = pyInt(m[1])
    const month = monthToNumber(m[2])
    if (!month) continue
    tokens.push(formatDate(optInt(m[3]), month, day))
  }
  return dedupe(tokens)
}

function normalizeTime(hourIn: number, minute: number, ampmIn: string | null | undefined): string {
  let hour = hourIn
  if (ampmIn) {
    const ampm = ampmIn.toLowerCase()
    if (hour === 12) hour = 0
    if (ampm === "pm") hour += 12
  }
  return `${pad(hour, 2)}:${pad(minute, 2)}`
}

export function extractTimes(text: string): Token[] {
  const tokens: Token[] = []
  let normalized = text.toLowerCase()
  normalized = normalized.replaceAll("noon", "12:00")
  normalized = normalized.replaceAll("midday", "12:00")
  normalized = normalized.replaceAll("midnight", "00:00")
  normalized = normalized.replaceAll("a.m.", "am").replaceAll("p.m.", "pm")
  normalized = normalized.replaceAll("a. m.", "am").replaceAll("p. m.", "pm")
  normalized = RE_TIME_AMPM_DOTS.sub(
    (m) => `${m[1]}:${m[2] || "00"}${Array.from(m[3])[0]}m`,
    normalized
  )

  for (const m of RE_TIME_RANGE.finditer(normalized)) {
    let startAmpm = m[3]
    const endAmpm = m[6]
    if (startAmpm === undefined && endAmpm !== undefined) startAmpm = endAmpm
    const start = normalizeTime(pyInt(m[1]), m[2] ? pyInt(m[2]) : 0, startAmpm)
    const end = normalizeTime(pyInt(m[4]), m[5] ? pyInt(m[5]) : 0, endAmpm)
    tokens.push(`${start}-${end}`)
  }
  const withoutRanges = RE_TIME_RANGE.sub(" ", normalized)
  for (const m of RE_TIME_24H.finditer(withoutRanges))
    tokens.push(normalizeTime(pyInt(m[1]), pyInt(m[2]), null))
  for (const m of RE_TIME_AMPM.finditer(withoutRanges))
    tokens.push(normalizeTime(pyInt(m[1]), m[2] ? pyInt(m[2]) : 0, m[3]))
  return dedupe(tokens)
}

export function removeDateTimeText(text: string): string {
  let cleaned = RE_ISO_DATE.sub(" ", text)
  for (const pattern of [
    RE_COMPACT_DATE,
    RE_MONTH_RANGE,
    RE_MONTH_DAY,
    RE_DAY_MONTH,
    RE_TIME_RANGE,
    RE_TIME_24H,
    RE_TIME_AMPM,
    RE_TIME_AMPM_DOTS,
  ]) {
    cleaned = pattern.sub(" ", cleaned)
  }
  cleaned = cleaned.replaceAll("noon", " ").replaceAll("midday", " ").replaceAll("midnight", " ")
  cleaned = cleaned.replaceAll("a.m.", " ").replaceAll("p.m.", " ")
  cleaned = cleaned.replaceAll("a. m.", " ").replaceAll("p. m.", " ")
  return cleaned
}

/**
 * `Decimal(value.replace(",", "")).normalize()` for what the number patterns match (decimal digits of any
 * script, at most one "."), as a canonical string of the value: the significant digits, "e" and the exponent.
 * Decimal's default context keeps 28 significant digits and rounds half to even.
 */
export function normalizedDecimal(value: string): DecimalKey {
  let digits = ""
  let exponent = 0
  let seenPoint = false
  for (const ch of value.replaceAll(",", "")) {
    if (ch === ".") {
      if (seenPoint) throw new Error(`not a decimal: ${JSON.stringify(value)}`)
      seenPoint = true
      continue
    }
    digits += String(pyInt(ch))
    if (seenPoint) exponent -= 1
  }
  digits = digits.replace(/^0+/, "")
  if (digits === "") return "0"
  const PRECISION = 28
  if (digits.length > PRECISION) {
    const dropped = digits.slice(PRECISION)
    let kept = digits.slice(0, PRECISION)
    exponent += dropped.length
    const half =
      dropped[0] > "5" ||
      (dropped[0] === "5" && (/[1-9]/.test(dropped.slice(1)) || Number(kept.at(-1)) % 2 === 1))
    if (half) {
      kept = (BigInt(kept) + 1n).toString()
      if (kept.length > PRECISION) {
        kept = kept.slice(0, PRECISION)
        exponent += 1
      }
    }
    digits = kept
  }
  const trimmed = digits.replace(/0+$/, "")
  exponent += digits.length - trimmed.length
  return `${trimmed}e${exponent}`
}

function replaceNumberWords(textIn: string): string {
  let text = textIn
  for (const token of TOKEN_PATTERN.findall(textIn)) {
    const lower = token.toLowerCase()
    if (Object.hasOwn(NUMBER_WORDS, lower)) {
      text = new PyPattern(String.raw`\b${token}\b`).sub(String(NUMBER_WORDS[lower]), text)
    }
  }
  return text
}

export function extractCurrencyAmounts(text: string): DecimalKey[] {
  const amounts: DecimalKey[] = []
  const normalized = COMMA_IN_NUMBER.sub(String.raw`\1\2`, replaceNumberWords(text))
  for (const m of RE_CURRENCY_AMOUNT_PREFIX.finditer(normalized))
    amounts.push(normalizedDecimal(m.groups!.number))
  for (const m of RE_CURRENCY_AMOUNT_SUFFIX.finditer(normalized))
    amounts.push(normalizedDecimal(m.groups!.number))
  return dedupe(amounts)
}

export function extractNumbers(text: string): [DecimalKey[], string[]] {
  const values: DecimalKey[] = []
  const currencies: string[] = []
  for (const m of RE_CURRENCY_CODE.finditer(text)) currencies.push(m[1].toUpperCase())
  for (const m of RE_CURRENCY_WORDS.finditer(text)) {
    const word = m[1].toLowerCase()
    if (word.includes("usd") || word.includes("dollar")) currencies.push("USD")
    else if (word.includes("gbp") || word.includes("pound")) currencies.push("GBP")
    else if (word.includes("eur") || word.includes("euro")) currencies.push("EUR")
  }
  const symbolMap: Record<string, string> = { "£": "GBP", $: "USD", "€": "EUR" }
  for (const m of RE_CURRENCY_SYMBOL.finditer(text)) {
    const mapped = symbolMap[m[0]]
    if (mapped) currencies.push(mapped)
  }
  for (const m of RE_NUMBER.finditer(replaceNumberWords(text))) values.push(normalizedDecimal(m[0]))
  return [values, currencies]
}

export function extractCodes(text: string): string[] {
  const tokens: string[] = []
  for (const m of RE_CODE.finditer(text)) {
    const value = m[0]
    if (ORDINAL_SUFFIX_CODE.search(value.toUpperCase())) continue
    const chars = Array.from(value)
    if (chars.some(isPyAlpha) && chars.some(isPyDigit)) tokens.push(value.toUpperCase())
  }
  return dedupe(tokens)
}

export function normalizeCurrencyCodes(currencies: string[]): string[] {
  const normalized = new Set<string>()
  for (const curr of currencies) {
    const upper = curr.toUpperCase()
    if (["GBP", "POUNDS", "POUND", "£"].includes(upper)) normalized.add("GBP")
    else if (["USD", "DOLLARS", "DOLLAR", "$"].includes(upper)) normalized.add("USD")
    else if (["EUR", "EUROS", "EURO", "€"].includes(upper)) normalized.add("EUR")
    else if (upper === "AUD") normalized.add("AUD")
    else if (upper === "JOD") normalized.add("JOD")
    else normalized.add(upper)
  }
  return pySorted([...normalized])
}

/** `sorted()` of strings: by code point */
export function pySorted(values: string[]): string[] {
  return [...values].sort((a, b) => {
    const x = Array.from(a)
    const y = Array.from(b)
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!
      if (d !== 0) return d
    }
    return x.length - y.length
  })
}

export function tokenize(text: string): string[] {
  return TOKEN_PATTERN.findall(text).map((t) => t.toLowerCase())
}

export function splitListItems(text: string): string[] {
  const items = LIST_SPLIT_PATTERN.split(text)
    .filter((item) => pyStrip(item))
    .map((item) => pyStrip(item))
  return items.filter((item) => item).map(normalizeText)
}

export function tokenSubsetMatch(groundTruth: string, prediction: string): boolean {
  const gtTokens = tokenize(groundTruth).filter((t) => !STOPWORDS.has(t))
  const predTokens = new Set(tokenize(prediction))
  if (gtTokens.length === 0) return true
  if (gtTokens.length === 1) return predTokens.has(gtTokens[0])
  return gtTokens.every((t) => predTokens.has(t))
}

const isDigitString = (s: string) => s.length > 0 && Array.from(s).every(isPyDigit)

export function locationTokenMatch(groundTruth: string, prediction: string): boolean {
  const gtTokens = tokenize(groundTruth)
  if (!gtTokens.some((t) => ADDRESS_KEYWORDS.has(t))) return false
  const filtered = gtTokens.filter((t) => !STOPWORDS.has(t) && !isDigitString(t))
  const predTokens = new Set(tokenize(prediction))
  if (filtered.length === 0) return false
  return filtered.every((t) => predTokens.has(t))
}

class PyOverflowError extends Error {
  override name = "OverflowError"
}

/** A calendar date, as Python's `date`: validated, with day arithmetic */
export interface PyDate {
  year: number
  month: number
  day: number
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
const isLeap = (y: number) => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)

/** `date(year, month, day)`, which raises ValueError for a date that does not exist */
export function pyDate(year: number, month: number, day: number): PyDate {
  if (year < 1 || year > 9999) throw new PyValueError(`year ${year} is out of range`)
  if (month < 1 || month > 12) throw new PyValueError("month must be in 1..12")
  const dim = month === 2 && isLeap(year) ? 29 : DAYS_IN_MONTH[month - 1]
  if (day < 1 || day > dim) throw new PyValueError("day is out of range for month")
  return { year, month, day }
}

/** `d + timedelta(days=n)`, which raises OverflowError outside years 1 to 9999 */
export function addDays(d: PyDate, n: number): PyDate {
  const t = new Date(0)
  t.setUTCFullYear(d.year, d.month - 1, d.day + n)
  const year = t.getUTCFullYear()
  if (year < 1 || year > 9999) throw new PyOverflowError("date value out of range")
  return { year, month: t.getUTCMonth() + 1, day: t.getUTCDate() }
}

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

export function extractReferenceDate(text: string): PyDate | null {
  for (const value of extractDates(text)) {
    if (value.length === 8)
      return pyDate(Number(value.slice(0, 4)), Number(value.slice(4, 6)), Number(value.slice(6, 8)))
  }
  return null
}

const capitalize = (s: string) => {
  const [first = "", ...rest] = Array.from(s)
  return first.toUpperCase() + rest.join("").toLowerCase()
}

export function resolveRelativeDates(text: string, reference: PyDate | null): string {
  if (!reference) return text
  const mapping: [string, PyDate][] = [
    ["today", reference],
    ["tonight", reference],
    ["tomorrow", addDays(reference, 1)],
    ["yesterday", addDays(reference, -1)],
  ]
  let resolved = text
  for (const [key, value] of mapping) {
    // strftime("%B %d")
    const monthDay = `${MONTH_NAMES[value.month - 1]} ${pad(value.day, 2)}`
    if (resolved.toLowerCase().includes(key)) {
      for (const pattern of [key, capitalize(key), key.toUpperCase()]) {
        if (resolved.includes(pattern)) {
          resolved = resolved.replaceAll(pattern, monthDay)
          break
        }
      }
    }
  }
  return RELATIVE_DATE_EXPLAINED.sub(String.raw`\1`, resolved)
}

export function semanticUnitsMatch(groundTruth: string, prediction: string): boolean {
  const gtDates = extractDates(groundTruth)
  const prDates = extractDates(prediction)
  const gtTimes = extractTimes(groundTruth)
  const prTimes = extractTimes(prediction)
  const gtAmounts = extractCurrencyAmounts(groundTruth)
  const prAmounts = extractCurrencyAmounts(prediction)

  if (gtDates.length) {
    if (!prDates.length) return false
    if (!gtDates.some((g) => prDates.some((p) => g.slice(-4) === p.slice(-4)))) return false
  }
  if (gtTimes.length && prTimes.length) {
    const pr = new Set(prTimes)
    if (!gtTimes.some((t) => pr.has(t))) return false
  }
  if (gtAmounts.length) {
    if (!prAmounts.length) return false
    if (!sameSet(gtAmounts, prAmounts)) return false
  }
  const gtContent = new Set(tokenize(groundTruth).filter((t) => !STOPWORDS.has(t) && pyLen(t) > 2))
  const prContent = new Set(tokenize(prediction).filter((t) => !STOPWORDS.has(t) && pyLen(t) > 2))
  if (gtContent.size === 0) return true
  const overlap = [...gtContent].filter((t) => prContent.has(t)).length
  return overlap / gtContent.size >= 0.8
}

function sameSet(a: string[], b: string[]): boolean {
  const x = new Set(a)
  const y = new Set(b)
  return x.size === y.size && [...x].every((v) => y.has(v))
}

export function dedupe<T>(tokens: T[]): T[] {
  return [...new Set(tokens)]
}
