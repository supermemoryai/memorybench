/**
 * The Porter stemmer as NLTK implements it (`nltk.stem.PorterStemmer()`, default mode NLTK_EXTENSIONS),
 * which LoCoMo's official evaluation.py uses to normalise tokens before computing F1.
 *
 * Ported rule for rule from nltk/stem/porter.py (NLTK 3.10). Words are handled as arrays of code points,
 * as Python indexes strings. The protocol tests compare it with NLTK on every token of the dataset
 * (semantics.test.ts).
 */

const VOWELS = new Set(["a", "e", "i", "o", "u"])

/** Words with irregular forms, NLTK_EXTENSIONS mode */
const POOL: Record<string, string> = {}
for (const [key, forms] of Object.entries({
  sky: ["sky", "skies"],
  die: ["dying"],
  lie: ["lying"],
  tie: ["tying"],
  news: ["news"],
  inning: ["innings", "inning"],
  outing: ["outings", "outing"],
  canning: ["cannings", "canning"],
  howe: ["howe"],
  proceed: ["proceed"],
  exceed: ["exceed"],
  succeed: ["succeed"],
})) {
  for (const form of forms) POOL[form] = key
}

type Word = string[]
type Rule = [suffix: string, replacement: string, condition: ((stem: Word) => boolean) | null]

const chars = (s: string): Word => Array.from(s)
const endsWith = (w: Word, suffix: string): boolean => w.join("").endsWith(suffix)
const drop = (w: Word, suffix: string): Word =>
  suffix === "" ? w : w.slice(0, w.length - chars(suffix).length)
const plus = (w: Word, s: string): Word => [...w, ...chars(s)]

function isConsonant(word: Word, iIn: number): boolean {
  let i = iIn
  if (VOWELS.has(word[i])) return false
  if (word[i] === "y") {
    let negate = false
    while (i > 0 && word[i] === "y") {
      negate = !negate
      i -= 1
    }
    return !VOWELS.has(word[i]) !== negate
  }
  return true
}

function consonantFlags(word: Word): boolean[] {
  const flags: boolean[] = []
  word.forEach((ch, i) => {
    if (VOWELS.has(ch)) flags.push(false)
    else if (ch === "y") flags.push(i === 0 ? true : !flags[i - 1])
    else flags.push(true)
  })
  return flags
}

function measure(stem: Word): number {
  const cv = consonantFlags(stem)
    .map((c) => (c ? "c" : "v"))
    .join("")
  return cv.split("vc").length - 1
}

const hasPositiveMeasure = (stem: Word): boolean => measure(stem) > 0
const containsVowel = (stem: Word): boolean => !consonantFlags(stem).every(Boolean)

function endsDoubleConsonant(word: Word): boolean {
  const n = word.length
  return n >= 2 && word[n - 1] === word[n - 2] && isConsonant(word, n - 1)
}

function endsCvc(word: Word): boolean {
  const n = word.length
  return (
    (n >= 3 &&
      isConsonant(word, n - 3) &&
      !isConsonant(word, n - 2) &&
      isConsonant(word, n - 1) &&
      !["w", "x", "y"].includes(word[n - 1])) ||
    (n === 2 && !isConsonant(word, 0) && isConsonant(word, 1))
  )
}

function applyRuleList(word: Word, rules: Rule[]): Word {
  for (const [suffix, replacement, condition] of rules) {
    if (suffix === "*d" && endsDoubleConsonant(word)) {
      const stem = word.slice(0, -2)
      return condition === null || condition(stem) ? plus(stem, replacement) : word
    }
    if (endsWith(word, suffix)) {
      const stem = drop(word, suffix)
      return condition === null || condition(stem) ? plus(stem, replacement) : word
    }
  }
  return word
}

function step1a(word: Word): Word {
  if (endsWith(word, "ies") && word.length === 4) return plus(drop(word, "ies"), "ie")
  return applyRuleList(word, [
    ["sses", "ss", null],
    ["ies", "i", null],
    ["ss", "ss", null],
    ["s", "", null],
  ])
}

function step1b(word: Word): Word {
  if (endsWith(word, "ied")) return plus(drop(word, "ied"), word.length === 4 ? "ie" : "i")
  if (endsWith(word, "eed")) {
    const stem = drop(word, "eed")
    return measure(stem) > 0 ? plus(stem, "ee") : word
  }
  let intermediate: Word | null = null
  for (const suffix of ["ed", "ing"]) {
    if (endsWith(word, suffix)) {
      const candidate = drop(word, suffix)
      if (containsVowel(candidate)) {
        intermediate = candidate
        break
      }
    }
  }
  if (intermediate === null) return word
  const last = intermediate[intermediate.length - 1]
  return applyRuleList(intermediate, [
    ["at", "ate", null],
    ["bl", "ble", null],
    ["iz", "ize", null],
    ["*d", last, () => !["l", "s", "z"].includes(last)],
    ["", "e", (stem) => measure(stem) === 1 && endsCvc(stem)],
  ])
}

function step1c(word: Word): Word {
  return applyRuleList(word, [
    ["y", "i", (stem) => stem.length > 1 && isConsonant(stem, stem.length - 1)],
  ])
}

function step2(word: Word): Word {
  if (endsWith(word, "alli") && hasPositiveMeasure(drop(word, "alli")))
    return step2(plus(drop(word, "alli"), "al"))
  const p = hasPositiveMeasure
  return applyRuleList(word, [
    ["ational", "ate", p],
    ["tional", "tion", p],
    ["enci", "ence", p],
    ["anci", "ance", p],
    ["izer", "ize", p],
    ["bli", "ble", p],
    ["alli", "al", p],
    ["entli", "ent", p],
    ["eli", "e", p],
    ["ousli", "ous", p],
    ["ization", "ize", p],
    ["ation", "ate", p],
    ["ator", "ate", p],
    ["alism", "al", p],
    ["iveness", "ive", p],
    ["fulness", "ful", p],
    ["ousness", "ous", p],
    ["aliti", "al", p],
    ["iviti", "ive", p],
    ["biliti", "ble", p],
    ["fulli", "ful", p],
    ["logi", "log", () => p(word.slice(0, -3))],
  ])
}

function step3(word: Word): Word {
  const p = hasPositiveMeasure
  return applyRuleList(word, [
    ["icate", "ic", p],
    ["ative", "", p],
    ["alize", "al", p],
    ["iciti", "ic", p],
    ["ical", "ic", p],
    ["ful", "", p],
    ["ness", "", p],
  ])
}

function step4(word: Word): Word {
  const gt1 = (stem: Word) => measure(stem) > 1
  return applyRuleList(word, [
    ["al", "", gt1],
    ["ance", "", gt1],
    ["ence", "", gt1],
    ["er", "", gt1],
    ["ic", "", gt1],
    ["able", "", gt1],
    ["ible", "", gt1],
    ["ant", "", gt1],
    ["ement", "", gt1],
    ["ment", "", gt1],
    ["ent", "", gt1],
    ["ion", "", (stem) => measure(stem) > 1 && ["s", "t"].includes(stem[stem.length - 1])],
    ["ou", "", gt1],
    ["ism", "", gt1],
    ["ate", "", gt1],
    ["iti", "", gt1],
    ["ous", "", gt1],
    ["ive", "", gt1],
    ["ize", "", gt1],
  ])
}

function step5a(word: Word): Word {
  if (endsWith(word, "e")) {
    const stem = drop(word, "e")
    if (measure(stem) > 1) return stem
    if (measure(stem) === 1 && !endsCvc(stem)) return stem
  }
  return word
}

function step5b(word: Word): Word {
  return applyRuleList(word, [["ll", "l", () => measure(word.slice(0, -1)) > 1]])
}

/** `PorterStemmer().stem(word)` */
export function porterStem(word: string): string {
  const lowered = word.toLowerCase()
  if (Object.hasOwn(POOL, lowered)) return POOL[lowered]
  if (chars(word).length <= 2) return lowered
  let w = chars(lowered)
  w = step1a(w)
  w = step1b(w)
  w = step1c(w)
  w = step2(w)
  w = step3(w)
  w = step4(w)
  w = step5a(w)
  w = step5b(w)
  return w.join("")
}
