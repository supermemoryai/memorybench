/**
 * `json.loads(json_repair.repair_json(text))` with json_repair 0.44.1, the version BEAM's requirements.txt
 * pins and the reported runs used. BEAM's official evaluator falls back to it when a judge reply is not
 * valid JSON, so its heuristics decide published scores and are reproduced here as they are, quirks
 * included. This is a line-by-line port of `json_repair/json_parser.py` with the defaults `repair_json`
 * uses (no logging, `stream_stable=False`); comments mark where Python behaviour is emulated.
 *
 * Strings are indexed by code point, as Python indexes them. Numbers keep Python's int/float distinction
 * while parsing, because `ObjectComparer.is_same_object` compares types.
 */

import { isPyAlnum, isPyAlpha, isPyDigit } from "./pyctype"
import { isPySpace, pyDict, pyFloat, pyJsonLoads, PyValueError, pyRStrip } from "./pycompat"

class PyInt {
  constructor(readonly text: string) {}
}
class PyFloatValue {
  constructor(readonly value: number) {}
}
type Value = string | boolean | null | PyInt | PyFloatValue | Value[] | Map<string, Value>

type Ctx = "OBJECT_KEY" | "OBJECT_VALUE" | "ARRAY"

class JsonContext {
  context: Ctx[] = []
  current: Ctx | null = null
  empty = true

  set(value: Ctx): void {
    this.context.push(value)
    this.current = value
    this.empty = false
  }

  reset(): void {
    this.context.pop()
    if (this.context.length) {
      this.current = this.context[this.context.length - 1]
    } else {
      this.current = null
      this.empty = true
    }
  }
}

function typeOf(v: Value): string {
  if (v === null) return "NoneType"
  if (typeof v === "string") return "str"
  if (typeof v === "boolean") return "bool"
  if (v instanceof PyInt) return "int"
  if (v instanceof PyFloatValue) return "float"
  if (Array.isArray(v)) return "list"
  return "dict"
}

/** ObjectComparer.is_same_object: same type and, for containers, the same keys / length, recursively */
function isSameObject(a: Value, b: Value): boolean {
  if (typeOf(a) !== typeOf(b)) return false
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size || [...a.keys()].some((k) => !b.has(k))) return false
    for (const k of a.keys()) if (!isSameObject(a.get(k)!, b.get(k)!)) return false
  } else if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!isSameObject(a[i], b[i])) return false
  }
  return true
}

/** Python's str() of a parse_string result */
function strOf(v: Value): string {
  if (v === true) return "True"
  if (v === false) return "False"
  if (v === null) return "None"
  return v as string
}

const STRING_DELIMITERS = ['"', "'", "“", "”"]
const NUMBER_CHARS = new Set("0123456789-.eE/,")
/** CPython's default int max_str_digits: int() of a longer digit string raises ValueError */
const MAX_INT_DIGITS = 4300

/** `False` in Python's get_char_at is `undefined` here */
type Char = string | undefined

class JSONParser {
  private s: string[]
  private index = 0
  private readonly context = new JsonContext()

  constructor(text: string) {
    this.s = Array.from(text)
  }

  /** self.json_str[i], with Python's negative indexing; undefined where Python raises IndexError */
  private at(i: number): Char {
    const j = i < 0 ? i + this.s.length : i
    return j >= 0 && j < this.s.length ? this.s[j] : undefined
  }

  private getCharAt(count = 0): Char {
    return this.at(this.index + count)
  }

  private skipWhitespacesAt(idxIn = 0, moveMainIndex = true): number {
    let idx = idxIn
    let char = this.at(this.index + idx)
    if (char === undefined) return idx
    while (isPySpace(char!)) {
      if (moveMainIndex) this.index += 1
      else idx += 1
      char = this.at(this.index + idx)
      if (char === undefined) return idx
    }
    return idx
  }

  private skipToCharacter(character: string, idxIn = 0): number {
    let idx = idxIn
    let char = this.at(this.index + idx)
    if (char === undefined) return idx
    while (char !== character) {
      idx += 1
      char = this.at(this.index + idx)
      if (char === undefined) return idx
    }
    if (this.index + idx > 0 && this.at(this.index + idx - 1) === "\\") {
      // An escaped character: look for the next one
      return this.skipToCharacter(character, idx + 1)
    }
    return idx
  }

  parse(): Value {
    let json = this.parseJson()
    if (this.index < this.s.length) {
      const items: Value[] = [json]
      let lastIndex = this.index
      while (this.index < this.s.length) {
        const j = this.parseJson()
        if (j !== "") {
          if (isSameObject(items[items.length - 1], j)) items.pop()
          items.push(j)
        }
        if (this.index === lastIndex) this.index += 1
        lastIndex = this.index
      }
      json = items.length === 1 ? items[0] : items
    }
    return json
  }

  private parseJson(): Value {
    for (;;) {
      const char = this.getCharAt()
      if (char === undefined) return ""
      if (char === "{") {
        this.index += 1
        return this.parseObject()
      }
      if (char === "[") {
        this.index += 1
        return this.parseArray()
      }
      if (this.context.current === "OBJECT_VALUE" && char === "}") return ""
      if (!this.context.empty && (STRING_DELIMITERS.includes(char) || isPyAlpha(char)))
        return this.parseString()
      if (!this.context.empty && (isPyDigit(char) || char === "-" || char === "."))
        return this.parseNumber()
      if (char === "#" || char === "/") return this.parseComment()
      this.index += 1
    }
  }

  private parseObject(): Map<string, Value> {
    const obj = new Map<string, Value>()
    while ((this.getCharAt() ?? "}") !== "}") {
      this.skipWhitespacesAt()
      if ((this.getCharAt() ?? "") === ":") this.index += 1
      this.context.set("OBJECT_KEY")
      let rollbackIndex = this.index
      let key = ""
      while (this.getCharAt() !== undefined) {
        rollbackIndex = this.index
        if (this.getCharAt() === "[" && key === "") {
          const keys = [...obj.keys()]
          const prevKey = keys.length ? keys[keys.length - 1] : null
          if (prevKey && Array.isArray(obj.get(prevKey))) {
            // A second array right after an array value: merge it into the previous one
            this.index += 1
            const newArray = this.parseArray()
            const prevValue = obj.get(prevKey) as Value[]
            prevValue.push(
              ...(newArray.length === 1 && Array.isArray(newArray[0]) ? newArray[0] : newArray)
            )
            this.skipWhitespacesAt()
            if (this.getCharAt() === ",") this.index += 1
            this.skipWhitespacesAt()
            continue
          }
        }
        key = strOf(this.parseString())
        if (key === "") this.skipWhitespacesAt()
        const next = this.getCharAt()
        if (key !== "" || (key === "" && (next === ":" || next === "}"))) break
      }
      if (this.context.context.includes("ARRAY") && obj.has(key)) {
        // A duplicate key inside an array: close this object and start a new one
        this.index = rollbackIndex - 1
        this.s.splice(this.index + 1, 0, "{")
        break
      }
      this.skipWhitespacesAt()
      if ((this.getCharAt() ?? "}") === "}") continue
      this.skipWhitespacesAt()
      this.index += 1
      this.context.reset()
      this.context.set("OBJECT_VALUE")
      const value = this.parseJson()
      this.context.reset()
      obj.set(key, value)
      const after = this.getCharAt() ?? ""
      if (after === "," || after === "'" || after === '"') this.index += 1
      this.skipWhitespacesAt()
    }
    this.index += 1
    return obj
  }

  private parseArray(): Value[] {
    const arr: Value[] = []
    this.context.set("ARRAY")
    let char = this.getCharAt()
    while (char !== undefined && char !== "]" && char !== "}") {
      this.skipWhitespacesAt()
      const value = this.parseJson()
      if (value === "") {
        this.index += 1
      } else if (value === "..." && this.getCharAt(-1) === ".") {
        // a stray "..." is dropped
      } else {
        arr.push(value)
      }
      char = this.getCharAt()
      while (char !== undefined && char !== "]" && (isPySpace(char) || char === ",")) {
        this.index += 1
        char = this.getCharAt()
      }
    }
    this.index += 1
    this.context.reset()
    return arr
  }

  private parseString(): Value {
    let missingQuotes = false
    let doubledQuotes = false
    let lDelim = '"'
    let rDelim = '"'

    let char = this.getCharAt()
    if (char === "#" || char === "/") return this.parseComment()
    while (char !== undefined && !STRING_DELIMITERS.includes(char) && !isPyAlnum(char)) {
      this.index += 1
      char = this.getCharAt()
    }
    if (char === undefined) return ""

    if (char === "'") {
      lDelim = rDelim = "'"
    } else if (char === "“") {
      lDelim = "“"
      rDelim = "”"
    } else if (isPyAlnum(char)) {
      const lower = char.toLowerCase()
      if (
        (lower === "t" || lower === "f" || lower === "n") &&
        this.context.current !== "OBJECT_KEY"
      ) {
        const value = this.parseBooleanOrNull()
        if (value !== "") return value
      }
      missingQuotes = true
    }

    if (!missingQuotes) this.index += 1

    const first = this.getCharAt()
    if (first !== undefined && STRING_DELIMITERS.includes(first)) {
      if (first === lDelim) {
        if (this.context.current === "OBJECT_KEY" && this.getCharAt(1) === ":") {
          this.index += 1
          return ""
        }
        if (this.getCharAt(1) === lDelim) return ""
        let i = this.skipToCharacter(rDelim, 1)
        let nextC = this.getCharAt(i)
        if (nextC !== undefined && (this.getCharAt(i + 1) ?? "") === rDelim) {
          doubledQuotes = true
          this.index += 1
        } else {
          i = this.skipWhitespacesAt(1, false)
          nextC = this.getCharAt(i)
          if (nextC !== undefined && [...STRING_DELIMITERS, "{", "["].includes(nextC)) {
            this.index += 1
            return ""
          } else if (nextC === undefined || ![",", "]", "}"].includes(nextC)) {
            this.index += 1
          }
        }
      } else {
        const i = this.skipToCharacter(rDelim, 1)
        if (this.getCharAt(i) === undefined) return ""
      }
    }

    let acc = ""
    char = this.getCharAt()
    let unmatchedDelimiter = false
    while (char !== undefined && char !== rDelim) {
      if (
        missingQuotes &&
        this.context.current === "OBJECT_KEY" &&
        (char === ":" || isPySpace(char))
      )
        break
      if (this.context.current === "OBJECT_VALUE" && (char === "," || char === "}")) {
        let rDelimMissing = true
        let i = this.skipToCharacter(rDelim, 1)
        let nextC = this.getCharAt(i)
        if (nextC !== undefined) {
          i += 1
          i = this.skipWhitespacesAt(i, false)
          nextC = this.getCharAt(i)
          if (nextC === undefined || nextC === "," || nextC === "}") {
            rDelimMissing = false
          } else {
            i = this.skipToCharacter(lDelim, i)
            if (doubledQuotes) i = this.skipToCharacter(lDelim, i)
            nextC = this.getCharAt(i)
            if (nextC === undefined) {
              rDelimMissing = false
            } else {
              i = this.skipWhitespacesAt(i + 1, false)
              nextC = this.getCharAt(i)
              if (nextC !== undefined && nextC !== ":") rDelimMissing = false
            }
          }
        } else {
          i = this.skipToCharacter(":", 1)
          nextC = this.getCharAt(i)
          if (nextC !== undefined) {
            break
          } else {
            i = this.skipWhitespacesAt(1, false)
            const j = this.skipToCharacter("}", i)
            if (j - i > 1) {
              rDelimMissing = false
            } else if (this.getCharAt(j) !== undefined) {
              for (const c of Array.from(acc).reverse()) {
                if (c === "{") {
                  rDelimMissing = false
                  break
                } else if (c === "}") {
                  break
                }
              }
            }
          }
        }
        if (rDelimMissing) break
      }
      if (char === "]" && this.context.context.includes("ARRAY")) {
        const i = this.skipToCharacter(rDelim)
        if (this.getCharAt(i) === undefined) break
      }
      acc += char
      this.index += 1
      char = this.getCharAt()
      if (char !== undefined && acc.endsWith("\\")) {
        // A stray escape sequence
        if ([rDelim, "t", "n", "r", "b", "\\"].includes(char)) {
          acc = acc.slice(0, -1)
          const escapes: Record<string, string> = { t: "\t", n: "\n", r: "\r", b: "\b" }
          acc += escapes[char] ?? char
          this.index += 1
          char = this.getCharAt()
        }
      }
      if (char === ":" && !missingQuotes && this.context.current === "OBJECT_KEY") {
        let i = this.skipToCharacter(lDelim, 1)
        let nextC = this.getCharAt(i)
        if (nextC !== undefined) {
          i += 1
          i = this.skipToCharacter(rDelim, i)
          nextC = this.getCharAt(i)
          if (nextC !== undefined) {
            i += 1
            i = this.skipWhitespacesAt(i, false)
            nextC = this.getCharAt(i)
            if (nextC !== undefined && (nextC === "," || nextC === "}")) break
          }
        } else {
          break
        }
      }
      if (char === rDelim) {
        if (doubledQuotes && this.getCharAt(1) === rDelim) {
          this.index += 1
        } else if (missingQuotes && this.context.current === "OBJECT_VALUE") {
          let i = 1
          let nextC = this.getCharAt(i)
          while (nextC !== undefined && nextC !== rDelim && nextC !== lDelim) {
            i += 1
            nextC = this.getCharAt(i)
          }
          if (nextC !== undefined) {
            i += 1
            i = this.skipWhitespacesAt(i, false)
            nextC = this.getCharAt(i)
            if (nextC !== undefined && nextC === ":") {
              this.index -= 1
              char = this.getCharAt()
              break
            }
          }
        } else if (unmatchedDelimiter) {
          unmatchedDelimiter = false
          acc += char
          this.index += 1
          char = this.getCharAt()
        } else {
          let i = 1
          let nextC = this.getCharAt(i)
          let checkCommaInObjectValue = true
          while (nextC !== undefined && nextC !== rDelim && nextC !== lDelim) {
            if (checkCommaInObjectValue && isPyAlpha(nextC)) checkCommaInObjectValue = false
            const ctx = this.context.context
            if (
              (ctx.includes("OBJECT_KEY") && (nextC === ":" || nextC === "}")) ||
              (ctx.includes("OBJECT_VALUE") && nextC === "}") ||
              (ctx.includes("ARRAY") && (nextC === "]" || nextC === ",")) ||
              (checkCommaInObjectValue && this.context.current === "OBJECT_VALUE" && nextC === ",")
            ) {
              break
            }
            i += 1
            nextC = this.getCharAt(i)
          }
          if (nextC === "," && this.context.current === "OBJECT_VALUE") {
            i += 1
            i = this.skipToCharacter(rDelim, i)
            nextC = this.getCharAt(i)
            i += 1
            i = this.skipWhitespacesAt(i, false)
            nextC = this.getCharAt(i)
            if (nextC === "}") {
              unmatchedDelimiter = !unmatchedDelimiter
              acc += char
              this.index += 1
              char = this.getCharAt()
            }
          } else if (nextC === rDelim && this.getCharAt(i - 1) !== "\\") {
            let onlySpaces = true
            for (let j = 1; j < i; j++) {
              const c = this.getCharAt(j)
              if (c !== undefined && !isPySpace(c)) {
                onlySpaces = false
                break
              }
            }
            if (onlySpaces) break
            if (this.context.current === "OBJECT_VALUE") {
              // Perhaps only a missing comma: look for a key (a delimited string followed by ':')
              i = this.skipToCharacter(rDelim, i + 1)
              i += 1
              nextC = this.getCharAt(i)
              while (nextC !== undefined && nextC !== ":") {
                if (
                  nextC === "," ||
                  nextC === "]" ||
                  nextC === "}" ||
                  (nextC === rDelim && this.getCharAt(i - 1) !== "\\")
                )
                  break
                i += 1
                nextC = this.getCharAt(i)
              }
              if (nextC !== ":") {
                unmatchedDelimiter = !unmatchedDelimiter
                acc += char
                this.index += 1
                char = this.getCharAt()
              }
            } else if (this.context.current === "ARRAY") {
              unmatchedDelimiter = !unmatchedDelimiter
              acc += char
              this.index += 1
              char = this.getCharAt()
            } else if (this.context.current === "OBJECT_KEY") {
              acc += char
              this.index += 1
              char = this.getCharAt()
            }
          }
        }
      }
    }
    if (
      char !== undefined &&
      missingQuotes &&
      this.context.current === "OBJECT_KEY" &&
      isPySpace(char)
    ) {
      this.skipWhitespacesAt()
      const next = this.getCharAt()
      if (next !== ":" && next !== ",") return ""
    }
    if (char !== rDelim) {
      acc = pyRStrip(acc)
    } else {
      this.index += 1
    }
    if (missingQuotes || acc.endsWith("\n")) acc = pyRStrip(acc)
    return acc
  }

  private parseNumber(): Value {
    let numberStr = ""
    let char = this.getCharAt()
    const isArray = this.context.current === "ARRAY"
    while (char !== undefined && NUMBER_CHARS.has(char) && (!isArray || char !== ",")) {
      numberStr += char
      this.index += 1
      char = this.getCharAt()
    }
    if (numberStr && "-eE/,".includes(numberStr[numberStr.length - 1])) {
      numberStr = numberStr.slice(0, -1)
      this.index -= 1
    } else {
      const next = this.getCharAt()
      if (next !== undefined && isPyAlpha(next)) {
        // a string after all
        this.index -= numberStr.length
        return this.parseString()
      }
    }
    if (numberStr.includes(",")) return numberStr
    if (/[.eE]/.test(numberStr)) {
      try {
        return new PyFloatValue(pyFloat(numberStr))
      } catch (exc) {
        if (exc instanceof PyValueError) return numberStr
        throw exc
      }
    }
    if (numberStr === "-") return this.parseJson()
    const m = /^(-?)([0-9]+)$/.exec(numberStr)
    if (!m || m[2].length > MAX_INT_DIGITS) return numberStr
    return new PyInt(BigInt(numberStr).toString())
  }

  private parseBooleanOrNull(): Value {
    const start = this.index
    let char = (this.getCharAt() ?? "").toLowerCase()
    const value: [string, boolean | null] =
      char === "t" ? ["true", true] : char === "f" ? ["false", false] : ["null", null]
    let i = 0
    while (char && i < value[0].length && char === value[0][i]) {
      i += 1
      this.index += 1
      char = (this.getCharAt() ?? "").toLowerCase()
    }
    if (i === value[0].length) return value[1]
    this.index = start
    return ""
  }

  /** Skips a `#`, `//` or `/* *\/` comment and returns "" */
  private parseComment(): Value {
    let char = this.getCharAt()
    const terminators = ["\n", "\r"]
    if (this.context.context.includes("ARRAY")) terminators.push("]")
    if (this.context.context.includes("OBJECT_VALUE")) terminators.push("}")
    if (this.context.context.includes("OBJECT_KEY")) terminators.push(":")
    if (char === "#") {
      while (char !== undefined && !terminators.includes(char)) {
        this.index += 1
        char = this.getCharAt()
      }
      return ""
    }
    if (char === "/") {
      const next = this.getCharAt(1)
      if (next === "/") {
        this.index += 2
        char = this.getCharAt()
        while (char !== undefined && !terminators.includes(char)) {
          this.index += 1
          char = this.getCharAt()
        }
        return ""
      }
      if (next === "*") {
        let comment = "/*"
        this.index += 2
        for (;;) {
          char = this.getCharAt()
          if (char === undefined) break
          comment += char
          this.index += 1
          if (comment.endsWith("*/")) break
        }
        return ""
      }
      this.index += 1
      return ""
    }
    this.index += 1
    return ""
  }
}

/** The value as Python's json.loads(json.dumps(value)) returns it */
function toPlain(v: Value): unknown {
  if (v instanceof PyInt) return Number(v.text)
  if (v instanceof PyFloatValue) return v.value
  if (Array.isArray(v)) return v.map(toPlain)
  if (v instanceof Map) return pyDict([...v].map(([k, x]) => [k, toPlain(x)]))
  return v
}

/**
 * `json.loads(repair_json(text))`. repair_json returns json.loads(text) when that succeeds and otherwise the
 * repaired parse, dumped to JSON; loading that dump again gives back the parsed value.
 */
export function jsonRepairLoads(text: string): unknown {
  try {
    return pyJsonLoads(text)
  } catch (exc) {
    if (!(exc instanceof PyValueError)) throw exc
  }
  return toPlain(new JSONParser(text).parse())
}
