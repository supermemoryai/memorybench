/**
 * Python `re` patterns, run as JavaScript regular expressions that match the same text.
 *
 * The official evaluators' patterns are written for Python's `re` on str, which differs from JavaScript in
 * ways that change results on real text:
 *
 * - `\d` is any decimal digit (`str.isdecimal()`), `\w` any character for which `str.isalnum()` holds plus
 *   "_", and `\b` is a boundary between those and anything else. JavaScript's are ASCII only.
 * - `\s` is `str.isspace()`, which includes U+001C to U+001F and U+0085 and excludes U+FEFF.
 * - `.` excludes only "\n" (JavaScript also excludes "\r", U+2028 and U+2029).
 * - `$` also matches before a final "\n"; with MULTILINE, `^` matches after "\n" only.
 * - IGNORECASE also matches "İ" and "ı" for "i", "K" (Kelvin sign) for "k" and "ſ" (long s) for "s".
 *
 * `PyPattern` translates a pattern written in Python syntax, spelling each of these out, and offers the
 * `re` methods the ported code calls. It accepts the syntax those patterns use and throws on anything else.
 * The character tables come from pyctype.ts; the case variants were found by matching every code point
 * with CPython 3.12. The tests compare the translated patterns with Python's on recorded inputs.
 */

import { ALPHA, DECIMAL, NUMERIC, pyDecimalValue } from "./pyctype"
import { PY_WS } from "./pycompat"

const hex = (cp: number) => `\\u{${cp.toString(16)}}`

/** The ranges of `tables` within [lo, hi], as the body of a character class */
function rangesBody(tables: number[][], lo = 0, hi = 0x10ffff): string {
  let out = ""
  for (const ranges of tables) {
    for (let i = 0; i < ranges.length; i += 2) {
      const a = Math.max(ranges[i], lo)
      const b = Math.min(ranges[i + 1], hi)
      if (a <= b) out += a === b ? hex(a) : `${hex(a)}-${hex(b)}`
    }
  }
  return out
}

const DIGIT_BODY = rangesBody([DECIMAL])
const WORD_BODY = rangesBody([ALPHA, NUMERIC]) + "_"
const SPACE_BODY = PY_WS.slice(1, -1)
const WORD = `[${WORD_BODY}]`
/**
 * JavaScriptCore (Bun 1.3) misreads the character before the current position in a lookbehind whose class mixes
 * characters inside and outside the Basic Multilingual Plane: `/(?<=[0-9\u{1D7CE}-\u{1D7FF}])4/u` does not match
 * "\u{1D7D0}4". A class of only one kind works, so each lookbehind tests the two halves separately.
 */
const WORD_BMP = `[${rangesBody([ALPHA, NUMERIC], 0, 0xffff)}_]`
const WORD_ASTRAL = `[${rangesBody([ALPHA, NUMERIC], 0x10000)}]`
const AFTER_WORD = `(?<=${WORD_BMP}|${WORD_ASTRAL})`
const NOT_AFTER_WORD = `(?<!${WORD_BMP})(?<!${WORD_ASTRAL})`

/**
 * `(?<![body])` for a class body written as `\u{X}` and `\u{X}-\u{Y}` ranges, as two lookbehinds that each hold
 * characters of one kind (see the JavaScriptCore note above).
 */
export function notAfterClass(body: string): string {
  const ranges: number[] = []
  for (const m of body.matchAll(/\\u\{([0-9A-Fa-f]+)\}(?:-\\u\{([0-9A-Fa-f]+)\})?/g)) {
    ranges.push(parseInt(m[1], 16), parseInt(m[2] ?? m[1], 16))
  }
  if (rangesBody([ranges]).length === 0)
    throw new Error("notAfterClass: no ranges in the class body")
  const parts = [rangesBody([ranges], 0, 0xffff), rangesBody([ranges], 0x10000)].filter(
    (part) => part
  )
  return parts.map((part) => `(?<![${part}])`).join("")
}
const BOUNDARY = `(?:${AFTER_WORD}(?!${WORD})|${NOT_AFTER_WORD}(?=${WORD}))`

/** Characters other than a letter's ASCII upper and lower case that IGNORECASE matches for it (CPython 3.12) */
const EXTRA_CASES: Record<string, string> = { i: "İı", k: "K", s: "ſ" }

function caseVariants(ch: string): string {
  const lower = ch.toLowerCase()
  if (ch.length !== 1 || lower < "a" || lower > "z") return ch
  return lower + lower.toUpperCase() + (EXTRA_CASES[lower] ?? "")
}

/** Python treats these as literal when escaped; JavaScript's `u` mode accepts an escape only for syntax characters */
const SYNTAX = new Set("^$\\.*+?()[]{}|/")

function escapeLiteral(ch: string, inClass: boolean): string {
  if (SYNTAX.has(ch) || (inClass && ch === "-")) return `\\${ch}`
  return ch
}

export interface PyFlags {
  ignoreCase?: boolean
  multiline?: boolean
}

function classEscape(c: string): string | null {
  if (c === "d") return DIGIT_BODY
  if (c === "w") return WORD_BODY
  if (c === "s") return SPACE_BODY
  if (c === "n") return "\\n"
  if (c === "t") return "\\t"
  if (c === "r") return "\\r"
  return null
}

/** `\xXX`, `\uXXXX` or `\UXXXXXXXX` starting after the escape letter `e` at `chars[i]`: the character and the digits' length */
function hexEscape(chars: string[], i: number, e: string): { ch: string; length: number } | null {
  const length = e === "x" ? 2 : e === "u" ? 4 : e === "U" ? 8 : 0
  if (!length) return null
  const digits = chars.slice(i, i + length).join("")
  if (!/^[0-9a-fA-F]+$/.test(digits) || digits.length !== length)
    throw new Error(`pyre: bad escape \\${e}${digits}`)
  return { ch: String.fromCodePoint(parseInt(digits, 16)), length }
}

/** Translate a Python pattern into JavaScript regex source (for the `u` flag). */
export function translate(pattern: string, flags: PyFlags = {}): string {
  const chars = Array.from(pattern)
  const ci = flags.ignoreCase ?? false
  let out = ""
  let i = 0
  const fail = (what: string): never => {
    throw new Error(`pyre: unsupported ${what} in ${JSON.stringify(pattern)}`)
  }
  while (i < chars.length) {
    const c = chars[i]
    if (c === "\\") {
      const e = chars[i + 1]
      if (e === undefined) fail("trailing backslash")
      i += 2
      const code = hexEscape(chars, i, e)
      if (code !== null) {
        i += code.length
        out += escapeLiteral(code.ch, false)
        continue
      }
      if (e === "b") out += BOUNDARY
      else if (e === "D") out += `[^${DIGIT_BODY}]`
      else if (e === "W") out += `[^${WORD_BODY}]`
      else if (e === "S") out += `[^${SPACE_BODY}]`
      else if (classEscape(e) !== null) out += `[${classEscape(e)}]`
      else if (/[A-Za-z0-9]/.test(e)) fail(`escape \\${e}`)
      else out += escapeLiteral(e, false)
      continue
    }
    if (c === "[") {
      i += 1
      let body = ""
      let negate = false
      if (chars[i] === "^") {
        negate = true
        i += 1
      }
      let first = true
      while (i < chars.length && (chars[i] !== "]" || first)) {
        first = false
        let lo: string
        let loBody: string | null = null
        if (chars[i] === "\\") {
          const e = chars[i + 1]
          i += 2
          const code = hexEscape(chars, i, e)
          if (code !== null) {
            i += code.length
            body += escapeLiteral(code.ch, true)
            continue
          }
          const cls = classEscape(e)
          if (cls !== null && !["n", "t", "r"].includes(e)) {
            body += cls
            continue
          }
          if (/[A-Za-z0-9]/.test(e) && cls === null) fail(`escape \\${e} in a class`)
          lo = e === "n" ? "\n" : e === "t" ? "\t" : e === "r" ? "\r" : e
          loBody = cls
        } else {
          lo = chars[i]
          i += 1
        }
        if (chars[i] === "-" && chars[i + 1] !== undefined && chars[i + 1] !== "]") {
          const hi = chars[i + 1] === "\\" ? chars[i + 2] : chars[i + 1]
          i += chars[i + 1] === "\\" ? 3 : 2
          const a = lo.codePointAt(0)!
          const b = hi.codePointAt(0)!
          if (b < a) fail("reversed range")
          body += `${hex(a)}-${hex(b)}`
          if (ci) {
            for (let cp = Math.max(a, 0x41); cp <= Math.min(b, 0x7a); cp++) {
              const ch = String.fromCodePoint(cp)
              if (/[A-Za-z]/.test(ch))
                body += Array.from(caseVariants(ch))
                  .map((v) => escapeLiteral(v, true))
                  .join("")
            }
          }
          continue
        }
        body +=
          loBody ??
          (ci
            ? Array.from(caseVariants(lo))
                .map((v) => escapeLiteral(v, true))
                .join("")
            : escapeLiteral(lo, true))
      }
      if (chars[i] !== "]") fail("unterminated class")
      i += 1
      out += `[${negate ? "^" : ""}${body}]`
      continue
    }
    if (c === "(") {
      const rest = chars.slice(i, i + 4).join("")
      if (rest.startsWith("(?P<")) {
        const close = chars.indexOf(">", i)
        if (close < 0) fail("group name")
        out += `(?<${chars.slice(i + 4, close).join("")}>`
        i = close + 1
      } else if (rest.startsWith("(?:") || rest.startsWith("(?=") || rest.startsWith("(?!")) {
        out += rest.slice(0, 3)
        i += 3
      } else if (rest.startsWith("(?<=") || rest.startsWith("(?<!")) {
        // Not needed by the ported patterns, and unsafe with Unicode classes (see the JavaScriptCore note above)
        fail("lookbehind")
      } else if (rest.startsWith("(?")) {
        fail("group syntax")
      } else {
        out += "("
        i += 1
      }
      continue
    }
    i += 1
    if (c === ".") out += "[^\\n]"
    // Without the `m` flag, JavaScript's ^ and $ match only at the start and the end of the input
    else if (c === "^") out += flags.multiline ? "(?:^|(?<=\\n))" : "^"
    else if (c === "$") out += flags.multiline ? "(?=\\n|$)" : "(?=\\n?$)"
    else if ("*+?{}|)".includes(c)) out += c
    else if (ci && /[A-Za-z]/.test(c)) out += `[${caseVariants(c)}]`
    else out += escapeLiteral(c, false)
  }
  return out
}

/** A compiled Python pattern with the `re` methods the ported evaluators use. */
/**
 * The first match of `sticky` (a regex with the `y` flag) at or after `from`, trying each code point position in
 * turn, as Python's `re` does. JavaScriptCore (Bun 1.3) can skip the position of a match when it scans for one
 * itself: `/([0-9\u{1D7CE}-\u{1D7FF}]),([0-9])/u` finds nothing in "1\u{1D7D3},25". Matching anchored at each
 * position does not have that fault.
 */
export function scan(sticky: RegExp, text: string, from = 0): RegExpExecArray | null {
  for (let i = from; i <= text.length; i += (text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1) {
    sticky.lastIndex = i
    const m = sticky.exec(text)
    if (m) return m
  }
  return null
}

export class PyPattern {
  readonly source: string
  private readonly sticky: RegExp
  private readonly whole: RegExp

  constructor(
    readonly pattern: string,
    flags: PyFlags = {}
  ) {
    this.source = translate(pattern, flags)
    this.sticky = new RegExp(this.source, "uy")
    this.whole = new RegExp(`^(?:${this.source})$`, "u")
  }

  /** `pattern.search(text)` */
  search(text: string): RegExpExecArray | null {
    return scan(this.sticky, text)
  }

  /** `pattern.fullmatch(text)` */
  fullmatch(text: string): RegExpExecArray | null {
    return this.whole.exec(text)
  }

  /** `pattern.finditer(text)` */
  finditer(text: string): RegExpExecArray[] {
    const out: RegExpExecArray[] = []
    for (
      let m = scan(this.sticky, text);
      m !== null;
      m = scan(this.sticky, text, m.index + m[0].length)
    ) {
      if (m[0] === "")
        throw new Error(`pyre: empty match of ${JSON.stringify(this.pattern)} is not supported`)
      out.push(m)
    }
    return out
  }

  /** `pattern.findall(text)` for a pattern with at most one group */
  findall(text: string): string[] {
    return this.finditer(text).map((m) => {
      if (m.length > 2) throw new Error("pyre: findall with several groups is not supported")
      return m.length === 2 ? (m[1] ?? "") : m[0]
    })
  }

  /** `pattern.sub(repl, text)`. A string `repl` is a Python template: `\1`, `\g<name>`, `\\`, `\n`. */
  sub(repl: string | ((m: RegExpExecArray) => string), text: string): string {
    const render = typeof repl === "string" ? template(repl) : repl
    let out = ""
    let last = 0
    for (const m of this.finditer(text)) {
      out += text.slice(last, m.index) + render(m)
      last = m.index + m[0].length
    }
    return out + text.slice(last)
  }

  /** `pattern.split(text)` for a pattern without groups */
  split(text: string): string[] {
    const out: string[] = []
    let last = 0
    for (const m of this.finditer(text)) {
      if (m.length > 1) throw new Error("pyre: split with groups is not supported")
      out.push(text.slice(last, m.index))
      last = m.index + m[0].length
    }
    out.push(text.slice(last))
    return out
  }
}

function template(repl: string): (m: RegExpExecArray) => string {
  const parts: (string | number)[] = []
  let lit = ""
  for (let i = 0; i < repl.length; i++) {
    if (repl[i] !== "\\") {
      lit += repl[i]
      continue
    }
    const e = repl[++i]
    if (/[0-9]/.test(e)) {
      let n = e
      if (/[0-9]/.test(repl[i + 1] ?? "")) n += repl[++i]
      parts.push(lit, Number(n))
      lit = ""
    } else if (e === "\\") lit += "\\"
    else if (e === "n") lit += "\n"
    else if (e === "t") lit += "\t"
    else throw new Error(`pyre: unsupported replacement escape \\${e}`)
  }
  parts.push(lit)
  return (m) => parts.map((p) => (typeof p === "number" ? (m[p] ?? "") : p)).join("")
}

/** `int(s)` of a string of decimal digits (any script), as `re`'s `\d+` matches them */
export function pyInt(s: string): number {
  let n = 0
  for (const ch of s) {
    const d = pyDecimalValue(ch)
    if (d < 0) throw new Error(`pyInt: not a decimal digit: ${JSON.stringify(ch)}`)
    n = n * 10 + d
  }
  if (s === "") throw new Error("pyInt: empty string")
  return n
}
