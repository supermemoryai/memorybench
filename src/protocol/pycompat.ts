/**
 * Python semantics the protocol depends on, where JavaScript's built-ins differ.
 *
 * The reported runs were made by a Python implementation, and parts of each benchmark's official
 * scoring are Python by definition. Every request, prompt and score has to come out exactly as it did
 * there, so string stripping, whitespace splitting, `float()`, `json.loads`, `json.dumps` and float
 * formatting follow CPython here, not the closest JavaScript equivalent.
 */

/** Characters for which CPython's `str.isspace()` is true. */
const PY_SPACE = new Set(
  [
    0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001,
    0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f,
    0x205f, 0x3000,
  ].map((c) => String.fromCharCode(c))
)

/** Python's regex `\s` for str patterns (the str.isspace() characters), as a JavaScript character class */
export const PY_WS =
  "[\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]"

export function isPySpace(ch: string): boolean {
  return PY_SPACE.has(ch)
}

/** `s.strip()`, or `s.strip(chars)` */
export function pyStrip(s: string, chars?: string): string {
  return pyRStrip(pyLStrip(s, chars), chars)
}

export function pyLStrip(s: string, chars?: string): string {
  const drop = chars === undefined ? isPySpace : (c: string) => chars.includes(c)
  let i = 0
  while (i < s.length && drop(s[i])) i++
  return s.slice(i)
}

export function pyRStrip(s: string, chars?: string): string {
  const drop = chars === undefined ? isPySpace : (c: string) => chars.includes(c)
  let j = s.length
  while (j > 0 && drop(s[j - 1])) j--
  return s.slice(0, j)
}

/** `s.split()` with no separator: runs of whitespace separate, empty pieces dropped. */
export function pySplit(s: string): string[] {
  const out: string[] = []
  let cur = ""
  for (const ch of s) {
    if (isPySpace(ch)) {
      if (cur) out.push(cur)
      cur = ""
    } else {
      cur += ch
    }
  }
  if (cur) out.push(cur)
  return out
}

/** Length in code points, as Python's `len()` counts a string. */
export function pyLen(s: string): number {
  let pairs = 0
  for (let i = 0; i < s.length - 1; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1)
      if (d >= 0xdc00 && d <= 0xdfff) {
        pairs++
        i++
      }
    }
  }
  return s.length - pairs
}

/** `s[start:end]` in code points (non-negative bounds). */
export function pySlice(s: string, start: number, end?: number): string {
  const cps = Array.from(s)
  return cps.slice(start, end).join("")
}

export class PyValueError extends Error {
  override name = "ValueError"
}
export class PyTypeError extends Error {
  override name = "TypeError"
}
export class PyKeyError extends Error {
  override name = "KeyError"
}

const FLOAT_LITERAL =
  /^[+-]?(?:(?:\d(?:_?\d)*)?\.?\d(?:_?\d)*(?:[eE][+-]?\d(?:_?\d)*)?|\d(?:_?\d)*\.(?:[eE][+-]?\d(?:_?\d)*)?)$/

/**
 * `float(value)`. Strings follow CPython's grammar (surrounding whitespace, underscores between digits,
 * nan/inf/infinity in any case); booleans are 0/1; None and containers raise TypeError.
 */
export function pyFloat(value: unknown): number {
  if (typeof value === "number") return value
  if (typeof value === "boolean") return value ? 1 : 0
  if (typeof value === "string") {
    const s = pyStrip(value)
    const lower = s.toLowerCase()
    const sign = lower.startsWith("-") ? -1 : 1
    const bare = lower.replace(/^[+-]/, "")
    if (bare === "nan") return NaN
    if (bare === "inf" || bare === "infinity") return sign * Infinity
    if (!FLOAT_LITERAL.test(s) || !/\d/.test(s)) {
      throw new PyValueError(`could not convert string to float: ${pyRepr(value)}`)
    }
    return Number(s.replace(/_/g, ""))
  }
  if (value === null || value === undefined) {
    throw new PyTypeError("float() argument must be a string or a real number, not 'NoneType'")
  }
  throw new PyTypeError(
    `float() argument must be a string or a real number, not '${pyTypeName(value)}'`
  )
}

export function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return "NoneType"
  if (typeof value === "string") return "str"
  if (typeof value === "boolean") return "bool"
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float"
  if (Array.isArray(value)) return "list"
  return "dict"
}

/** Python's `repr()` of a float. */
export function pyFloatRepr(x: number): string {
  if (Number.isNaN(x)) return "nan"
  if (x === Infinity) return "inf"
  if (x === -Infinity) return "-inf"
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0"
  const [mant, expPart] = x.toExponential().split("e")
  const exp = Number(expPart)
  const negative = mant.startsWith("-")
  const digits = mant.replace("-", "").replace(".", "")
  let body: string
  if (exp < -4 || exp >= 16) {
    const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits
    const e = Math.abs(exp).toString().padStart(2, "0")
    body = `${m}e${exp < 0 ? "-" : "+"}${e}`
  } else if (exp < 0) {
    body = `0.${"0".repeat(-exp - 1)}${digits}`
  } else if (digits.length > exp + 1) {
    body = `${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`
  } else {
    body = `${digits}${"0".repeat(exp + 1 - digits.length)}.0`
  }
  return negative ? `-${body}` : body
}

/** `str(x)` for the JSON-shaped values the adapters handle. Integral numbers print as ints. */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return "None"
  if (typeof value === "boolean") return value ? "True" : "False"
  if (typeof value === "number")
    return Number.isInteger(value) && Math.abs(value) < 1e16 ? String(value) : pyFloatRepr(value)
  if (typeof value === "string") return value
  return pyRepr(value)
}

/** `repr(x)` for JSON-shaped values. */
export function pyRepr(value: unknown): string {
  if (typeof value === "string") return pyStrRepr(value)
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`
  if (value !== null && typeof value === "object") {
    return `{${pyItems(value as Record<string, unknown>)
      .map(([k, v]) => `${pyStrRepr(k)}: ${pyRepr(v)}`)
      .join(", ")}}`
  }
  return pyStr(value)
}

function pyStrRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'"
  let out = quote
  for (const ch of s) {
    const c = ch.codePointAt(0)!
    if (ch === quote || ch === "\\") out += `\\${ch}`
    else if (ch === "\n") out += "\\n"
    else if (ch === "\r") out += "\\r"
    else if (ch === "\t") out += "\\t"
    else if (c < 0x20 || c === 0x7f) out += `\\x${c.toString(16).padStart(2, "0")}`
    else out += ch
  }
  return out + quote
}

/**
 * `template.format(*args, **kwargs)` for replacement fields without a format spec: `{}`, `{0}`, `{name}`,
 * optional `!s` / `!r`, and the `{{` / `}}` escapes. Raises the errors Python raises for anything else, so
 * text that Python would reject (a stray brace in a question, say) fails here too.
 */
export function pyFormat(
  template: string,
  args: unknown[] = [],
  kwargs: Record<string, unknown> = {}
): string {
  let out = ""
  let auto = 0
  let mode: "auto" | "manual" | null = null
  let i = 0
  while (i < template.length) {
    const c = template[i]
    if (c === "}") {
      if (template[i + 1] === "}") {
        out += "}"
        i += 2
        continue
      }
      throw new PyValueError("Single '}' encountered in format string")
    }
    if (c !== "{") {
      out += c
      i++
      continue
    }
    if (template[i + 1] === "{") {
      out += "{"
      i += 2
      continue
    }
    let depth = 1
    let j = i + 1
    while (j < template.length && depth) {
      if (template[j] === "{") depth++
      else if (template[j] === "}") depth--
      if (depth) j++
    }
    if (depth) throw new PyValueError("Single '{' encountered in format string")
    const field = template.slice(i + 1, j)
    i = j + 1
    const m = /^([^!:]*)(?:!([^:]*))?(?::(.*))?$/s.exec(field)!
    const [, name, conversion, spec] = m
    if (spec) throw new PyValueError(`format spec '${spec}' is not supported here`)
    if (/[.[]/.test(name)) throw new PyValueError(`field '${name}' is not supported here`)
    let value: unknown
    if (name === "") {
      if (mode === "manual")
        throw new PyValueError(
          "cannot switch from manual field specification to automatic field numbering"
        )
      mode = "auto"
      if (auto >= args.length)
        throw new PyIndexError(`Replacement index ${auto} out of range for positional args tuple`)
      value = args[auto++]
    } else if (/^\d+$/.test(name)) {
      if (mode === "auto")
        throw new PyValueError(
          "cannot switch from automatic field numbering to manual field specification"
        )
      mode = "manual"
      const k = Number(name)
      if (k >= args.length)
        throw new PyIndexError(`Replacement index ${k} out of range for positional args tuple`)
      value = args[k]
    } else {
      if (!Object.hasOwn(kwargs, name)) throw new PyKeyError(pyRepr(name))
      value = kwargs[name]
    }
    if (conversion === undefined || conversion === "s") out += pyStr(value)
    else if (conversion === "r") out += pyRepr(value)
    else throw new PyValueError(`Unknown conversion specifier ${conversion}`)
  }
  return out
}

export class PyIndexError extends Error {
  override name = "IndexError"
}

// ---------------------------------------------------------------------------------------------- JSON

/**
 * Python dicts keep every key in insertion order; JavaScript objects list integer-like keys ("0", "17") first, in
 * ascending order. A dict whose keys include integer-like ones carries its Python order under this symbol, and
 * `pyKeys`, `pyJsonDumps` and `pyRepr` follow it. Build such dicts with `pyDict`; a spread or `structuredClone`
 * loses the order.
 */
export const KEY_ORDER: unique symbol = Symbol("pyKeyOrder")

function isIndexKey(k: string): boolean {
  return /^(?:0|[1-9]\d*)$/.test(k) && Number(k) < 4294967295
}

/** `dict(pairs)`: later values replace earlier ones and keep the first position, as in Python. */
export function pyDict<T>(entries: Iterable<[string, T]>): Record<string, T> {
  const out: Record<string, T> = {}
  const order: string[] = []
  for (const [k, v] of entries) {
    if (!Object.hasOwn(out, k)) order.push(k)
    out[k] = v
  }
  if (order.some(isIndexKey))
    Object.defineProperty(out, KEY_ORDER, { value: order, enumerable: false })
  return out
}

/** The keys of a dict in Python's order. Keys added after `pyDict` built it come last. */
export function pyKeys(obj: object): string[] {
  const keys = Object.keys(obj)
  const order = (obj as { [KEY_ORDER]?: string[] })[KEY_ORDER]
  if (!order) return keys
  const present = new Set(keys)
  const known = new Set(order)
  return [...order.filter((k) => present.has(k)), ...keys.filter((k) => !known.has(k))]
}

/** `dict.items()` in Python's order. */
export function pyItems<T>(obj: Record<string, T>): [string, T][] {
  return pyKeys(obj).map((k) => [k, obj[k]])
}

/** A parsed JSON number that keeps the text it was written as, for re-serializing as Python would. */
type Tok =
  | { kind: "num"; text: string }
  | { kind: "str"; value: string }
  | { kind: "lit"; text: string }
type Node = Tok | { kind: "arr"; items: Node[] } | { kind: "obj"; entries: Map<string, Node> }

class JsonReader {
  private i = 0
  constructor(private readonly s: string) {}

  fail(what: string): never {
    throw new PyValueError(`${what} at char ${this.i}`)
  }

  ws(): void {
    for (;;) {
      const c = this.s.charCodeAt(this.i)
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return
      this.i++
    }
  }

  document(): Node {
    this.ws()
    const node = this.value()
    this.ws()
    if (this.i !== this.s.length) this.fail("Extra data")
    return node
  }

  value(): Node {
    const c = this.s[this.i]
    if (c === "{") return this.object()
    if (c === "[") return this.array()
    if (c === '"') return { kind: "str", value: this.string() }
    for (const lit of ["true", "false", "null", "NaN", "Infinity", "-Infinity"]) {
      if (this.s.startsWith(lit, this.i)) {
        this.i += lit.length
        return lit === "true" || lit === "false" || lit === "null"
          ? { kind: "lit", text: lit }
          : { kind: "num", text: lit }
      }
    }
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?/.exec(
      this.s.slice(this.i, this.i + 400)
    )
    if (!m) this.fail("Expecting value")
    this.i += m[0].length
    return { kind: "num", text: m[0] }
  }

  object(): Node {
    this.i++
    const entries = new Map<string, Node>()
    this.ws()
    if (this.s[this.i] === "}") {
      this.i++
      return { kind: "obj", entries }
    }
    for (;;) {
      this.ws()
      if (this.s[this.i] !== '"') this.fail("Expecting property name enclosed in double quotes")
      const key = this.string()
      this.ws()
      if (this.s[this.i] !== ":") this.fail("Expecting ':' delimiter")
      this.i++
      this.ws()
      entries.set(key, this.value())
      this.ws()
      const c = this.s[this.i++]
      if (c === "}") return { kind: "obj", entries }
      if (c !== ",") this.fail("Expecting ',' delimiter")
    }
  }

  array(): Node {
    this.i++
    const items: Node[] = []
    this.ws()
    if (this.s[this.i] === "]") {
      this.i++
      return { kind: "arr", items }
    }
    for (;;) {
      this.ws()
      items.push(this.value())
      this.ws()
      const c = this.s[this.i++]
      if (c === "]") return { kind: "arr", items }
      if (c !== ",") this.fail("Expecting ',' delimiter")
    }
  }

  string(): string {
    this.i++
    let out = ""
    for (;;) {
      // Copy the run of characters that need no decoding in one slice.
      let j = this.i
      while (j < this.s.length) {
        const code = this.s.charCodeAt(j)
        if (code === 0x22 || code === 0x5c || code < 0x20) break
        j++
      }
      if (j > this.i) {
        out += this.s.slice(this.i, j)
        this.i = j
      }
      const c = this.s[this.i++]
      if (c === undefined) this.fail("Unterminated string")
      if (c === '"') return out
      if (c === "\\") {
        const e = this.s[this.i++]
        const simple: Record<string, string> = {
          '"': '"',
          "\\": "\\",
          "/": "/",
          b: "\b",
          f: "\f",
          n: "\n",
          r: "\r",
          t: "\t",
        }
        if (e in simple) out += simple[e]
        else if (e === "u") {
          const hex = this.s.slice(this.i, this.i + 4)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail("Invalid \\uXXXX escape")
          out += String.fromCharCode(parseInt(hex, 16))
          this.i += 4
        } else this.fail("Invalid \\escape")
      } else if (c.charCodeAt(0) < 0x20) {
        this.fail("Invalid control character")
      } else out += c
    }
  }
}

function toValue(node: Node): unknown {
  switch (node.kind) {
    case "num":
      return node.text === "NaN"
        ? NaN
        : node.text === "Infinity"
          ? Infinity
          : node.text === "-Infinity"
            ? -Infinity
            : Number(node.text)
    case "str":
      return node.value
    case "lit":
      return node.text === "true" ? true : node.text === "false" ? false : null
    case "arr":
      return node.items.map(toValue)
    case "obj":
      return pyDict([...node.entries].map(([k, v]) => [k, toValue(v)]))
  }
}

/** `json.loads(text)`: also accepts NaN, Infinity and -Infinity, as Python does. Raises PyValueError. */
export function pyJsonLoads(text: string): unknown {
  return toValue(new JsonReader(text).document())
}

/** A JSON number as `json.dumps` writes the Python value `json.loads` makes of it. */
function pyNumberText(text: string): string {
  if (text === "NaN" || text === "Infinity" || text === "-Infinity") return text
  if (/[.eE]/.test(text)) return pyFloatRepr(Number(text))
  return text === "-0" ? "0" : text
}

function codePointCompare(a: string, b: string): number {
  const x = Array.from(a)
  const y = Array.from(b)
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!
    if (d !== 0) return d
  }
  return x.length - y.length
}

const ESCAPE = /["\\\u0000-\u001f]/g
const ESCAPE_ASCII = /["\\\u0000-\u001f\u007f-￿]/g
const SHORT_ESCAPES: Record<string, string> = {
  '"': '\\"',
  "\\": "\\\\",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\b": "\\b",
  "\f": "\\f",
}

/** A JSON string literal as Python's json.dumps writes it (with or without ensure_ascii). */
function escapeString(s: string, ensureAscii: boolean): string {
  const escaped = s.replace(
    ensureAscii ? ESCAPE_ASCII : ESCAPE,
    (ch) => SHORT_ESCAPES[ch] ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
  )
  return `"${escaped}"`
}

export interface PyDumpsOptions {
  sortKeys?: boolean
  ensureAscii?: boolean
  indent?: number
  /** [item separator, key separator]; defaults as json.dumps: (", ", ": "), or (",", ": ") with an indent */
  separators?: [string, string]
}

function dumpNode(
  node: Node,
  o: Required<Omit<PyDumpsOptions, "indent">> & { indent?: number },
  depth: number
): string {
  const [itemSep, keySep] = o.separators
  const nl = o.indent === undefined ? "" : "\n" + " ".repeat(o.indent * (depth + 1))
  const close = o.indent === undefined ? "" : "\n" + " ".repeat(o.indent * depth)
  switch (node.kind) {
    case "num":
      return pyNumberText(node.text)
    case "lit":
      return node.text
    case "str":
      return escapeString(node.value, o.ensureAscii)
    case "arr":
      if (!node.items.length) return "[]"
      return `[${nl}${node.items.map((n) => dumpNode(n, o, depth + 1)).join(itemSep + nl)}${close}]`
    case "obj": {
      if (!node.entries.size) return "{}"
      let keys = [...node.entries.keys()]
      if (o.sortKeys) keys = keys.sort(codePointCompare)
      const parts = keys.map(
        (k) =>
          `${escapeString(k, o.ensureAscii)}${keySep}${dumpNode(node.entries.get(k)!, o, depth + 1)}`
      )
      return `{${nl}${parts.join(itemSep + nl)}${close}}`
    }
  }
}

function resolveOptions(opts: PyDumpsOptions) {
  return {
    sortKeys: opts.sortKeys ?? false,
    ensureAscii: opts.ensureAscii ?? true,
    indent: opts.indent,
    separators: opts.separators ?? (opts.indent === undefined ? [", ", ": "] : [",", ": "]),
  } as Required<Omit<PyDumpsOptions, "indent">> & { indent?: number }
}

/**
 * `json.dumps(json.loads(text), **opts)`: JSON text re-serialized exactly as Python would write the value
 * Python reads from it. Numbers keep Python's int/float distinction, which a JavaScript number cannot.
 */
export function pyDumpsText(text: string, opts: PyDumpsOptions = {}): string {
  return dumpNode(new JsonReader(text).document(), resolveOptions(opts), 0)
}

/** `json.dumps(value, **opts)` for a JavaScript value. Non-integral numbers are written as Python floats. */
export function pyJsonDumps(value: unknown, opts: PyDumpsOptions = {}): string {
  return pyDumpsText(jsonText(value), opts)
}

/**
 * JSON text of a JavaScript value, as JSON.stringify writes it except that NaN and ±Infinity are written as Python
 * writes them (not as null) and dict keys follow Python's order (see KEY_ORDER).
 */
export function jsonText(value: unknown): string {
  return writeJson(value) ?? "null"
}

function writeJson(v: unknown): string | undefined {
  if (
    v !== null &&
    typeof v === "object" &&
    typeof (v as { toJSON?: unknown }).toJSON === "function"
  ) {
    v = (v as { toJSON: () => unknown }).toJSON()
  }
  if (v === null) return "null"
  switch (typeof v) {
    case "number":
      return Number.isFinite(v)
        ? JSON.stringify(v)
        : Number.isNaN(v)
          ? "NaN"
          : v > 0
            ? "Infinity"
            : "-Infinity"
    case "string":
    case "boolean":
      return JSON.stringify(v)
    case "object":
      if (Array.isArray(v)) return `[${v.map((x) => writeJson(x) ?? "null").join(",")}]`
      return `{${pyKeys(v)
        .flatMap((k) => {
          const text = writeJson((v as Record<string, unknown>)[k])
          return text === undefined ? [] : [`${JSON.stringify(k)}:${text}`]
        })
        .join(",")}}`
    default:
      return undefined
  }
}

/** The stable form hashed throughout the runner: `json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":"))`. */
export function canonical(value: unknown): string {
  return pyJsonDumps(value, { sortKeys: true, ensureAscii: false, separators: [",", ":"] })
}

/**
 * `canonical` applied to JSON text, keeping the int/float distinction of what was written. `omit` drops one
 * key of the top-level object first (a ledger record is hashed without its own hash).
 */
export function canonicalText(text: string, omit?: string): string {
  const node = new JsonReader(text).document()
  if (omit !== undefined && node.kind === "obj") node.entries.delete(omit)
  return dumpNode(
    node,
    resolveOptions({ sortKeys: true, ensureAscii: false, separators: [",", ":"] }),
    0
  )
}

/**
 * Python equality of two JSON-shaped values (`a == b`): numbers by value, so 1 == 1.0; dicts regardless of
 * key order; NaN never equal.
 */
export function pyEqual(a: unknown, b: unknown): boolean {
  if (
    typeof a === "number" ||
    typeof b === "number" ||
    typeof a === "boolean" ||
    typeof b === "boolean"
  ) {
    const num = (v: unknown) => (typeof v === "boolean" ? Number(v) : v)
    return typeof num(a) === "number" && num(a) === num(b)
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) {
    const bb = b as unknown[]
    return a.length === bb.length && a.every((v, i) => pyEqual(v, bb[i]))
  }
  const ka = Object.keys(a)
  const kb = Object.keys(b as object)
  if (ka.length !== kb.length) return false
  return ka.every(
    (k) =>
      Object.hasOwn(b as object, k) &&
      pyEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])
  )
}

// --------------------------------------------------------------------------------------------- misc

/** `sum(xs) / len(xs)`. */
export function pyMean(xs: number[]): number {
  return pySum(xs) / xs.length
}

/**
 * `sum(xs)` as CPython 3.12+ computes it: floats are added with Neumaier's compensated summation and the
 * compensation is added once at the end. Ints are summed exactly and added without compensation, which for
 * ints below 2**53 gives the same result as treating them as floats, so the element types need not be known.
 */
export function pySum(xs: number[]): number {
  let total = 0
  let c = 0
  for (const x of xs) {
    const t = total + x
    if (Math.abs(total) >= Math.abs(x)) c += total - t + x
    else c += x - t + total
    total = t
  }
  return c && Number.isFinite(c) ? total + c : total
}

/** Python's `round(x, n)` for floats: round half to even on the exact binary value. */
export function pyRound(x: number, n = 0): number {
  if (!Number.isFinite(x)) return x
  if (n === 0) {
    const r = Math.round(x)
    return Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : r
  }
  // CPython formats the exact value with `n` decimals (correctly rounded, half-even on exact ties) and parses it back.
  return Number(exactToFixed(x, n))
}

/** `np.rint`: round half to even. */
export function npRint(y: number): number {
  if (!Number.isFinite(y)) return y
  const r = Math.round(y)
  return Math.abs(y - Math.trunc(y)) === 0.5 ? 2 * Math.round(y / 2) : r
}

/** `round(np.float64(x), n)`, which NumPy computes as rint(x * 10**n) / 10**n, unlike Python's `round`. */
export function npRound(x: number, n: number): number {
  const scale = 10 ** n
  return npRint(x * scale) / scale
}

/** NumPy's pairwise summation of a float64 array (blocks of 8 accumulators, split above 128). */
function npPairwise(a: number[], start: number, n: number): number {
  if (n < 8) {
    let res = -0
    for (let i = 0; i < n; i++) res += a[start + i]
    return res
  }
  if (n <= 128) {
    const r = a.slice(start, start + 8)
    let i = 8
    for (; i < n - (n % 8); i += 8) for (let j = 0; j < 8; j++) r[j] += a[start + i + j]
    let res = r[0] + r[1] + (r[2] + r[3]) + (r[4] + r[5] + (r[6] + r[7]))
    for (; i < n; i++) res += a[start + i]
    return res
  }
  let n2 = Math.floor(n / 2)
  n2 -= n2 % 8
  return npPairwise(a, start, n2) + npPairwise(a, start + n2, n - n2)
}

/** `np.sum` of a 1-D float64 array (NumPy 2.x): the identity 0.0 plus the pairwise sum of all elements. */
export function npSum(xs: number[]): number {
  return 0 + npPairwise(xs, 0, xs.length)
}

/** `np.mean` of a 1-D float64 array. */
export function npMean(xs: number[]): number {
  return npSum(xs) / xs.length
}

/** `f"{x:.{n}f}"` for a float. */
export function pyFormatFixed(x: number, n: number): string {
  if (Number.isNaN(x)) return "nan"
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf"
  return exactToFixed(x, n)
}

/** The exact decimal expansion of a double, rounded half-even to `n` decimals. */
function exactToFixed(x: number, n: number): string {
  const negative = x < 0 || Object.is(x, -0)
  const abs = Math.abs(x)
  // abs = mantissa * 2^exp exactly
  const buf = new DataView(new ArrayBuffer(8))
  buf.setFloat64(0, abs)
  const hi = buf.getUint32(0)
  const lo = buf.getUint32(4)
  const biased = (hi >>> 20) & 0x7ff
  let mantissa = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo)
  let exp: number
  if (biased === 0) exp = -1074
  else {
    mantissa |= 1n << 52n
    exp = biased - 1075
  }
  // value * 10^n = mantissa * 2^exp * 10^n; round half-even to an integer
  let num = mantissa * 10n ** BigInt(n)
  let den = 1n
  if (exp >= 0) num <<= BigInt(exp)
  else den <<= BigInt(-exp)
  let q = num / den
  const r = num % den
  if (r * 2n > den || (r * 2n === den && q % 2n === 1n)) q += 1n
  const s = q.toString().padStart(n + 1, "0")
  const out = n === 0 ? s : `${s.slice(0, s.length - n)}.${s.slice(s.length - n)}`
  return negative ? `-${out}` : out
}
