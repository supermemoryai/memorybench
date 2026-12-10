export interface FoldHistoryTemporalContext {
  documentDate?: string
  eventDate?: string | string[]
}

export interface FoldHistoryMetadata {
  sessionDate?: string
  date?: string
  temporalContext?: FoldHistoryTemporalContext
  [key: string]: unknown
}

export interface FoldHistorySystemMeta {
  createdAt?: string
  updatedAt?: string
}

export interface FoldHistoryRelatedItem {
  id?: string
  relation?: "updates" | "extends" | "derives" | string
  version?: number | null
  memory?: string
  isLatest?: boolean
  metadata?: FoldHistoryMetadata | null
  system?: FoldHistorySystemMeta
  included?: {
    related?: FoldHistoryRelatedGroup
  }
}

export interface FoldHistoryRelatedGroup {
  parents?: FoldHistoryRelatedItem[]
  children?: FoldHistoryRelatedItem[]
  siblings?: FoldHistoryRelatedItem[]
}

export interface FoldHistoryDocument {
  id?: string
  title?: string | null
  type?: string | null
  metadata?: FoldHistoryMetadata | null
  summary?: string | null
  system?: FoldHistorySystemMeta
}

export interface FoldHistoryInputItem {
  id?: string
  memory?: string
  chunk?: string
  similarity?: number
  isLatest?: boolean
  isInference?: boolean
  version?: number | null
  metadata?: FoldHistoryMetadata | null
  system?: FoldHistorySystemMeta
  included?: {
    document?: FoldHistoryDocument
    related?: FoldHistoryRelatedGroup
  }
}

export interface FoldHistoryOptions {
  maxChars?: number
  limit?: number
}

export interface FoldHistoryResult {
  text: string
  body: string
  footer: string
  supersededCount: number
  hitResultCap: boolean
  truncated: boolean
}

interface ChainNode {
  key: string
  textKey: string
  memory: string
  date: string | undefined
  version: number | null | undefined
  isLatest: boolean | undefined
}

interface ExtraNode {
  relation: "EXTENDS" | "DERIVES"
  date: string | undefined
  memory: string
}

interface ChainBlock {
  kind: "chain"
  updates: ChainNode[]
  extras: ExtraNode[]
}

interface ExcerptBlock {
  kind: "excerpt"
  date: string | undefined
  chunk: string
}

type RenderedBlock = ChainBlock | ExcerptBlock

const DEFAULT_MAX_CHARS = 20_000

const MONTH_NAMES = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
]

function normalizeMemoryText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ")
}

function formatUtcYmd(date: Date): string {
  const y = date.getUTCFullYear()
  const m = String(date.getUTCMonth() + 1).padStart(2, "0")
  const d = String(date.getUTCDate()).padStart(2, "0")
  return `${y}-${m}-${d}`
}

/**
 * Normalize a date string to YYYY-MM-DD in UTC so local timezone never shifts a day.
 */
export function normalizeEventDate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined

  const isoPrefix = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (isoPrefix) {
    return `${isoPrefix[1]}-${isoPrefix[2]}-${isoPrefix[3]}`
  }

  const slashPrefix = trimmed.match(/^(\d{4})\/(\d{2})\/(\d{2})/)
  if (slashPrefix) {
    return `${slashPrefix[1]}-${slashPrefix[2]}-${slashPrefix[3]}`
  }

  // Handle "1:56 pm on 8 May, 2023" or "8 May, 2023"
  const onDayMonthYear = trimmed.match(/(?:on\s+)?(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})/)
  if (onDayMonthYear) {
    const day = parseInt(onDayMonthYear[1], 10)
    const monthName = onDayMonthYear[2].toLowerCase()
    const year = parseInt(onDayMonthYear[3], 10)
    const monthIdx = MONTH_NAMES.findIndex((m) => m.startsWith(monthName))
    if (monthIdx !== -1 && day >= 1 && day <= 31) {
      return formatUtcYmd(new Date(Date.UTC(year, monthIdx, day)))
    }
  }

  // Parse timezone-less strings in UTC to prevent local offset day shifts
  const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2}|GMT|UTC)$/i.test(trimmed)
  const parsed = Date.parse(hasTimezone ? trimmed : `${trimmed} UTC`)
  if (!Number.isNaN(parsed)) {
    return formatUtcYmd(new Date(parsed))
  }

  const fallback = Date.parse(trimmed)
  if (!Number.isNaN(fallback)) {
    return formatUtcYmd(new Date(fallback))
  }

  return undefined
}

function resolveTopLevelDate(item: FoldHistoryInputItem): string | undefined {
  const candidates: unknown[] = [
    item.included?.document?.metadata?.sessionDate,
    item.included?.document?.metadata?.date,
    item.metadata?.sessionDate,
    item.metadata?.date,
    item.metadata?.temporalContext?.documentDate,
    item.included?.document?.system?.createdAt,
    item.system?.updatedAt,
    item.system?.createdAt,
  ]
  for (const c of candidates) {
    const normalized = normalizeEventDate(c)
    if (normalized) return normalized
  }
  return undefined
}

function resolveRelatedDate(item: FoldHistoryRelatedItem): string | undefined {
  const candidates: unknown[] = [
    item.metadata?.sessionDate,
    item.metadata?.date,
    item.metadata?.temporalContext?.documentDate,
    item.system?.updatedAt,
    item.system?.createdAt,
  ]
  for (const c of candidates) {
    const normalized = normalizeEventDate(c)
    if (normalized) return normalized
  }
  return undefined
}

function makeNodeKey(id: string | undefined, text: string): { key: string; textKey: string } {
  const textKey = `mem:${normalizeMemoryText(text)}`
  return {
    key: id ? `id:${id}` : textKey,
    textKey,
  }
}

function compareChainNodes(a: ChainNode, b: ChainNode): number {
  if (a.date && b.date && a.date !== b.date) {
    return a.date.localeCompare(b.date)
  }
  if (a.date && !b.date) return -1
  if (!a.date && b.date) return 1

  const aVer = typeof a.version === "number" ? a.version : null
  const bVer = typeof b.version === "number" ? b.version : null
  if (aVer !== null && bVer !== null && aVer !== bVer) {
    return aVer - bVer
  }

  const aLatestRank = a.isLatest === false ? 0 : 1
  const bLatestRank = b.isLatest === false ? 0 : 1
  return aLatestRank - bLatestRank
}

function getChainTags(nodes: ChainNode[]): ("SUPERSEDED" | "CURRENT")[] {
  return nodes.map((node, idx) => {
    const isLast = idx === nodes.length - 1
    if (node.isLatest === false || !isLast) {
      return "SUPERSEDED"
    }
    return "CURRENT"
  })
}

function formatChainBlock(block: ChainBlock): { text: string; supersededCount: number } {
  const sorted = [...block.updates].sort(compareChainNodes)
  const tags = getChainTags(sorted)
  let supersededCount = 0

  const lines = sorted.map((node, idx) => {
    const tag = tags[idx]
    if (tag === "SUPERSEDED") supersededCount++
    const dateLabel = node.date ?? "unknown"
    const prefix = idx === 0 ? "" : "  -> "
    return `${prefix}[${dateLabel} | ${tag}] ${node.memory}`
  })

  for (const extra of block.extras) {
    const dateLabel = extra.date ?? "unknown"
    lines.push(`  + [${dateLabel} | ${extra.relation}] ${extra.memory}`)
  }

  return { text: lines.join("\n"), supersededCount }
}

function formatBlock(block: RenderedBlock): { text: string; supersededCount: number } {
  if (block.kind === "excerpt") {
    const dateLabel = block.date ?? "unknown"
    return { text: `[${dateLabel} | EXCERPT] ${block.chunk}`, supersededCount: 0 }
  }
  return formatChainBlock(block)
}

function buildFooter(supersededCount: number, hitResultCap: boolean): string {
  const parts: string[] = []
  if (supersededCount > 0) {
    parts.push(`${supersededCount} superseded version(s) shown`)
  }
  if (hitResultCap) {
    parts.push("result cap hit")
  }
  return parts.join(" · ")
}

function renderAll(
  blocks: RenderedBlock[],
  hitResultCap: boolean
): { text: string; body: string; footer: string; supersededCount: number } {
  let supersededCount = 0
  const renderedParts: string[] = []

  for (const block of blocks) {
    const formatted = formatBlock(block)
    if (formatted.text) {
      renderedParts.push(formatted.text)
      supersededCount += formatted.supersededCount
    }
  }

  const body = renderedParts.join("\n\n")
  const footer = buildFooter(supersededCount, hitResultCap)
  const text = footer ? (body ? `${body}\n\n${footer}` : footer) : body

  return { text, body, footer, supersededCount }
}

function cloneBlocks(blocks: RenderedBlock[]): RenderedBlock[] {
  return blocks.map((b) =>
    b.kind === "chain"
      ? { kind: "chain", updates: [...b.updates], extras: [...b.extras] }
      : { ...b }
  )
}

function applyBudget(
  initialBlocks: RenderedBlock[],
  maxChars: number,
  hitResultCap: boolean
): FoldHistoryResult {
  const blocks = cloneBlocks(initialBlocks)
  let rendered = renderAll(blocks, hitResultCap)

  if (rendered.text.length <= maxChars) {
    return { ...rendered, hitResultCap, truncated: false }
  }

  // 1. Drop EXTENDS/DERIVES extras from lowest-ranked blocks first
  for (let i = blocks.length - 1; i >= 0 && rendered.text.length > maxChars; i--) {
    const block = blocks[i]
    if (block.kind !== "chain") continue
    while (block.extras.length > 0 && rendered.text.length > maxChars) {
      block.extras.pop()
      rendered = renderAll(blocks, hitResultCap)
    }
  }

  // 2. Drop oldest SUPERSEDED nodes from lowest-ranked blocks first, keeping CURRENT intact
  for (let i = blocks.length - 1; i >= 0 && rendered.text.length > maxChars; i--) {
    const block = blocks[i]
    if (block.kind !== "chain") continue
    block.updates.sort(compareChainNodes)
    while (block.updates.length > 1 && rendered.text.length > maxChars) {
      const tags = getChainTags(block.updates)
      const oldestSupersededIdx = tags.indexOf("SUPERSEDED")
      if (oldestSupersededIdx === -1) break
      block.updates.splice(oldestSupersededIdx, 1)
      rendered = renderAll(blocks, hitResultCap)
    }
  }

  // 3. Drop lowest-ranked blocks if still over budget
  while (blocks.length > 1 && rendered.text.length > maxChars) {
    blocks.pop()
    rendered = renderAll(blocks, hitResultCap)
  }

  // 4. Hard-slice body if even a single block + footer exceeds maxChars
  if (rendered.text.length > maxChars) {
    const footerSuffix = rendered.footer ? `\n\n${rendered.footer}` : ""
    const bodyBudget = Math.max(0, maxChars - footerSuffix.length)
    const slicedBody =
      bodyBudget > 3
        ? `${rendered.body.slice(0, bodyBudget - 3)}...`
        : rendered.body.slice(0, bodyBudget)
    const text = rendered.footer
      ? slicedBody
        ? `${slicedBody}\n\n${rendered.footer}`
        : rendered.footer.slice(0, maxChars)
      : slicedBody
    return {
      text: text.slice(0, maxChars),
      body: slicedBody,
      footer: rendered.footer,
      supersededCount: rendered.supersededCount,
      hitResultCap,
      truncated: true,
    }
  }

  return { ...rendered, hitResultCap, truncated: true }
}

/**
 * Fold v5 Supermemory search results with `included.related` into compact,
 * cycle-safe, chronologically ordered version chains within a hard char budget.
 */
export function foldHistory(
  results: FoldHistoryInputItem[],
  options?: FoldHistoryOptions
): FoldHistoryResult {
  const maxChars = options?.maxChars ?? DEFAULT_MAX_CHARS
  const hitResultCap = options?.limit !== undefined && results.length >= options.limit

  if (!results || results.length === 0) {
    const footer = buildFooter(0, hitResultCap)
    const text = footer.slice(0, maxChars)
    return {
      text,
      body: "",
      footer,
      supersededCount: 0,
      hitResultCap,
      truncated: text.length < footer.length,
    }
  }

  // Pre-index top-level memory hits so related traversal never duplicates them
  const topLevelByKey = new Map<string, number>()
  const topLevelByText = new Map<string, number>()

  results.forEach((item, idx) => {
    if (!item.memory) return
    const { key, textKey } = makeNodeKey(item.id, item.memory)
    if (!topLevelByKey.has(key)) topLevelByKey.set(key, idx)
    if (!topLevelByText.has(textKey)) topLevelByText.set(textKey, idx)
  })

  const consumedTopLevel = new Set<number>()
  const globalVisitedKeys = new Set<string>()
  const globalVisitedTexts = new Set<string>()
  const blocks: RenderedBlock[] = []

  const isVisited = (key: string, textKey: string): boolean =>
    globalVisitedKeys.has(key) || globalVisitedTexts.has(textKey)

  const markVisited = (key: string, textKey: string): void => {
    globalVisitedKeys.add(key)
    globalVisitedTexts.add(textKey)
  }

  for (let idx = 0; idx < results.length; idx++) {
    const item = results[idx]

    if (item.memory) {
      if (consumedTopLevel.has(idx)) continue

      const anchorKeys = makeNodeKey(item.id, item.memory)
      if (isVisited(anchorKeys.key, anchorKeys.textKey)) {
        consumedTopLevel.add(idx)
        continue
      }

      markVisited(anchorKeys.key, anchorKeys.textKey)
      consumedTopLevel.add(idx)

      const updates: ChainNode[] = [
        {
          key: anchorKeys.key,
          textKey: anchorKeys.textKey,
          memory: item.memory,
          date: resolveTopLevelDate(item),
          version: item.version,
          isLatest: item.isLatest,
        },
      ]
      const extras: ExtraNode[] = []

      interface QueueEntry {
        rel: FoldHistoryRelatedItem
      }
      const queue: QueueEntry[] = []

      const enqueueGroup = (group: FoldHistoryRelatedGroup | undefined) => {
        if (!group) return
        for (const rel of group.parents ?? []) queue.push({ rel })
        for (const rel of group.children ?? []) queue.push({ rel })
        for (const rel of group.siblings ?? []) queue.push({ rel })
      }

      enqueueGroup(item.included?.related)

      while (queue.length > 0) {
        const { rel } = queue.shift()!
        if (!rel.memory) continue

        const relKeys = makeNodeKey(rel.id, rel.memory)
        const matchingTopIdx = topLevelByKey.get(relKeys.key) ?? topLevelByText.get(relKeys.textKey)

        // Never repeat a related memory that is already a top-level hit (for extends/derives, let it render at its own rank)
        if (rel.relation === "extends" || rel.relation === "derives") {
          if (matchingTopIdx !== undefined || isVisited(relKeys.key, relKeys.textKey)) {
            continue
          }
          markVisited(relKeys.key, relKeys.textKey)
          extras.push({
            relation: rel.relation === "extends" ? "EXTENDS" : "DERIVES",
            date: resolveRelatedDate(rel),
            memory: rel.memory,
          })
          enqueueGroup(rel.included?.related)
          continue
        }

        // Default / "updates" relation: fold into this version chain
        if (isVisited(relKeys.key, relKeys.textKey)) continue
        markVisited(relKeys.key, relKeys.textKey)

        let nodeDate = resolveRelatedDate(rel)
        let nodeIsLatest = rel.isLatest
        let nodeVersion = rel.version

        if (matchingTopIdx !== undefined) {
          consumedTopLevel.add(matchingTopIdx)
          const topItem = results[matchingTopIdx]
          nodeDate = resolveTopLevelDate(topItem) ?? nodeDate
          nodeIsLatest = topItem.isLatest ?? nodeIsLatest
          nodeVersion = topItem.version ?? nodeVersion
          enqueueGroup(topItem.included?.related)
        }

        updates.push({
          key: relKeys.key,
          textKey: relKeys.textKey,
          memory: rel.memory,
          date: nodeDate,
          version: nodeVersion,
          isLatest: nodeIsLatest,
        })
        enqueueGroup(rel.included?.related)
      }

      blocks.push({ kind: "chain", updates, extras })
    } else if (item.chunk) {
      const chunkKeys = makeNodeKey(item.id, item.chunk)
      if (isVisited(chunkKeys.key, chunkKeys.textKey)) continue
      markVisited(chunkKeys.key, chunkKeys.textKey)
      blocks.push({
        kind: "excerpt",
        date: resolveTopLevelDate(item),
        chunk: item.chunk,
      })
    }
  }

  return applyBudget(blocks, maxChars, hitResultCap)
}
