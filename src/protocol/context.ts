/**
 * Turns a Supermemory search response into the text block the reader model sees.
 *
 * It prints what the search response contains, laid out the way Supermemory's own formatter for language
 * models lays it out: each result with its dates, its flags, and the memories Supermemory linked to it.
 *
 * Fields read from each result:
 *   memory / chunk              the text
 *   metadata                    the flat metadata attached to the document at ingestion (session date,
 *                               item id), which Supermemory copies onto results
 *   metadata.temporalContext    {documentDate, eventDate}: the date Supermemory worked out for the event a
 *                               memory describes
 *   isInference, isLatest       whether a memory was inferred rather than stated; whether it is current
 *   included.related            parents (earlier memories this one updates or derives from), children
 *                               (newer memories that update or extend it), siblings (other linked memories);
 *                               present when the search asks for `include.related`
 *   included.document           the source document's summary; present when the search asks for
 *                               `include.documents`
 *
 * Nothing is filtered out or re-ranked by a model here; the reader sees what search returned.
 */

import { pySplit, pyStr, pyStrip } from "./pycompat"

type Obj = Record<string, any>

/** Python truthiness of a JSON-shaped value. */
export function truthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === "") return false
  if (Array.isArray(v)) return v.length > 0
  if (typeof v === "object") return Object.keys(v).length > 0
  return true
}

/** `a or b` */
const or = (a: unknown, b: unknown): any => (truthy(a) ? a : b)

function dateOf(result: Obj): string {
  const meta = or(result.metadata, {})
  const docMeta = or(or(or(result.included, {}).document, {}).metadata, {})
  return pyStr(or(or(meta.sessionDate, docMeta.sessionDate), ""))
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

/** `sorted(items, key=key)` for string keys (stable, code point order). */
export function sortedBy<T>(items: T[], key: (item: T) => string): T[] {
  return items
    .map((item, i) => ({ item, k: key(item), i }))
    .sort((a, b) => codePointCompare(a.k, b.k) || a.i - b.i)
    .map((x) => x.item)
}

const DAY_MS = 86400000

/** Python's `date.fromisoformat` (3.12): calendar dates and ISO week dates. Returns days since the epoch. */
export function isoDay(s: string): number {
  let m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(s) ?? /^([0-9]{4})([0-9]{2})([0-9]{2})$/.exec(s)
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
    if (y < 1) throw new Error(`year ${y} is out of range`)
    if (mo < 1 || mo > 12) throw new Error("month must be in 1..12")
    const day = utcDay(y, mo - 1, d)
    const back = new Date(day * DAY_MS)
    if (d < 1 || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d)
      throw new Error("day is out of range for month")
    return day
  }
  m = /^([0-9]{4})-W([0-9]{2})(?:-([0-9]))?$/.exec(s) ?? /^([0-9]{4})W([0-9]{2})([0-9])?$/.exec(s)
  if (m) {
    const [y, w, d] = [Number(m[1]), Number(m[2]), m[3] === undefined ? 1 : Number(m[3])]
    if (y < 1) throw new Error(`year ${y} is out of range`)
    const jan4 = utcDay(y, 0, 4)
    const weekday = (new Date(jan4 * DAY_MS).getUTCDay() + 6) % 7
    const week1 = jan4 - weekday
    const jan1weekday = (new Date(utcDay(y, 0, 1) * DAY_MS).getUTCDay() + 6) % 7
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
    const weeks = jan1weekday === 3 || (leap && jan1weekday === 2) ? 53 : 52
    if (w < 1 || w > weeks || d < 1 || d > 7) throw new Error(`Invalid isoformat string: '${s}'`)
    return week1 + (w - 1) * 7 + (d - 1)
  }
  throw new Error(`Invalid isoformat string: '${s}'`)
}

function utcDay(y: number, monthIndex: number, d: number): number {
  const dt = new Date(0)
  dt.setUTCFullYear(y, monthIndex, d)
  dt.setUTCHours(0, 0, 0, 0)
  return Math.round(dt.getTime() / DAY_MS)
}

/**
 * The event date(s) Supermemory attached to a result, when they say more than the document date does.
 *
 * `metadata.temporalContext` is {"documentDate": "YYYY-MM-DD", "eventDate": ["YYYY-MM-DD", ...] | null}. An
 * event date equal to the document date adds nothing to the session date already shown, so it is left out.
 * A run of consecutive days is written as a range.
 */
function eventDates(result: Obj): string {
  const temporal = or(or(result.metadata, {}).temporalContext, {})
  let dates = temporal.eventDate
  if (typeof dates === "string") dates = [dates]
  if (!Array.isArray(dates)) return ""
  const unique = [
    ...new Set(dates.filter((d): d is string => typeof d === "string" && d !== "")),
  ].sort(codePointCompare)
  if (!unique.length || (unique.length === 1 && unique[0] === temporal.documentDate)) return ""
  if (unique.length > 2) {
    try {
      const days = unique.map(isoDay)
      if (days.every((d, i) => i === 0 || d - days[i - 1] === 1)) {
        return `event dates: ${unique[0]} to ${unique[unique.length - 1]}`
      }
    } catch {
      // not all ISO dates: listed one by one below
    }
  }
  return (unique.length === 1 ? "event date: " : "event dates: ") + unique.join(", ")
}

function sortKey(result: Obj): string {
  const meta = or(result.metadata, {})
  return pyStr(or(or(meta.sessionDateISO, meta.sessionDate), ""))
}

const RELATION_LABELS: Record<string, string> = {
  "parents/updates": "version of this that the memory above replaced",
  "parents/extends": "earlier memory that the one above adds to",
  "parents/derives": "earlier memory that the one above was inferred from",
  "children/updates": "version of this that replaces the memory above",
  "children/extends": "later memory that adds to the one above",
  "children/derives": "later memory inferred from the one above",
}

export interface ContextOptions {
  /** "rank" (default: as returned) | "chronological" */
  order?: string
  /** Label for an item's date (default "session date") */
  date_label?: string
  /** Name of a document-metadata field to print as each entry's id (default: none) */
  id_field?: string
  /**
   * true (default): also print the event date(s) Supermemory returned for an item when they differ from its
   * document date; false: print only the session date
   */
  event_dates?: boolean
  /** Related memories printed under one memory, per group (default 4, as in Supermemory's own formatter) */
  max_related?: number
  memory_title?: string
  excerpt_title?: string
  document_title?: string
  /**
   * Analysis runs only: give the reader part of what search returned, to measure what each part
   * contributes. Reported runs do not set it.
   */
  only?: "memories" | "chunks" | "none"
  [key: string]: unknown
}

export function formatContext(resultsIn: Obj[], opts: ContextOptions = {}): string {
  let results = resultsIn
  const only = opts.only ?? null
  if (only === "none") return "(The memory system returned nothing for this question.)"
  if (only === "memories") results = results.filter((r) => truthy(r.memory))
  else if (only === "chunks") results = results.filter((r) => !truthy(r.memory))
  else if (only !== null) throw new Error(`unknown [context] only value '${only}'`)
  const order = opts.order ?? "rank"
  const dateLabel = opts.date_label ?? "session date"
  const idField = opts.id_field
  const maxRelated = Math.trunc(Number(opts.max_related ?? 4))

  const tail = (result: Obj): string => {
    const bits: string[] = []
    if (idField) {
      const meta = or(result.metadata, {})
      const docMeta = or(or(or(result.included, {}).document, {}).metadata, {})
      const ident = or(meta[idField], docMeta[idField])
      if (truthy(ident)) bits.push(`id: ${pyStr(ident)}`)
    }
    const date = dateOf(result)
    if (date) bits.push(`${dateLabel}: ${date}`)
    if (truthy(opts.event_dates ?? true)) {
      const event = eventDates(result)
      if (event) bits.push(event)
    }
    if (result.isInference === true) bits.push("inferred")
    if (result.isLatest === false) bits.push("not the latest version")
    return bits.length ? ` (${bits.join("; ")})` : ""
  }

  let memories = results.filter((r) => typeof r.memory === "string")
  let chunks = results.filter((r) => typeof r.chunk === "string" && typeof r.memory !== "string")
  if (order === "chronological") {
    memories = sortedBy(memories, sortKey)
    chunks = sortedBy(chunks, sortKey)
  } else if (order !== "rank") {
    throw new Error(`unknown context order '${order}'`)
  }

  const lines: string[] = []
  if (memories.length) {
    lines.push("## " + (opts.memory_title ?? "Memories"))
    memories.forEach((r, idx) => {
      const root = pyStrip(r.memory)
      lines.push(`[M${idx + 1}]${tail(r)} ${root}`)
      const related = or(or(r.included, {}).related, {})
      for (const group of ["parents", "children", "siblings"]) {
        const seen = new Set([root])
        let shown = 0
        for (const rel of or(related[group], []) as Obj[]) {
          const text = pyStrip(or(rel.memory, ""))
          if (!text || seen.has(text)) continue
          seen.add(text)
          if (shown === maxRelated) continue
          shown += 1
          const label = RELATION_LABELS[`${group}/${rel.relation}`] ?? "related memory"
          lines.push(`    - ${label}${tail(rel)}: ${text}`)
        }
      }
    })
    lines.push("")
  }
  if (chunks.length) {
    lines.push("## " + (opts.excerpt_title ?? "Conversation excerpts"))
    chunks.forEach((r, idx) => {
      lines.push(`[E${idx + 1}]${tail(r)}`)
      lines.push(pyStrip(r.chunk))
      lines.push("")
    })
  }
  // Summaries of the source documents, each once, when the search was asked to include documents.
  const documents = new Map<unknown, Obj>()
  for (const r of results) {
    const doc = or(or(r.included, {}).document, {})
    if (truthy(doc.id) && pyStrip(or(doc.summary, ""))) {
      if (!documents.has(doc.id)) documents.set(doc.id, doc)
    }
  }
  if (documents.size) {
    lines.push("## " + (opts.document_title ?? "Summaries of the sessions these items come from"))
    const ordered = sortedBy([...documents.values()], (d) =>
      pyStr(or(or(d.metadata, {}).sessionDateISO, ""))
    )
    ordered.forEach((doc, idx) => {
      lines.push(`[S${idx + 1}]${tail(doc)} ${pySplit(doc.summary).join(" ")}`)
    })
    lines.push("")
  }
  if (!lines.length) return "(no memories were retrieved)"
  return pyStrip(lines.join("\n"))
}

/** Documented shape: {profile: {static: [{id, memory}], dynamic: [{id, memory}], buckets: {...}}}. */
export function formatProfile(profileBody: Obj | null | undefined): string | null {
  if (!truthy(profileBody)) return null
  const profile = or(profileBody!.profile, {})
  const parts: string[] = []
  for (const [key, title] of [
    ["static", "Long-term facts"],
    ["dynamic", "Recent context"],
  ]) {
    const items = (or(profile[key], []) as Obj[])
      .filter((i) => truthy(i.memory))
      .map((i) => pyStrip(i.memory ?? ""))
    if (items.length) parts.push(`### ${title}\n` + items.map((t) => `- ${t}`).join("\n"))
  }
  return parts.join("\n\n") || null
}
