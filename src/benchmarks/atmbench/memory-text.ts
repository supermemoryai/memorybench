/**
 * How the authors render one memory item as text: `format_media_text` and `format_email_text` of the pinned
 * memqa/retrieve/utils.py, with their default field sets (`MediaTextConfig`, `EmailTextConfig`). Every
 * memory-system baseline of the paper is given these records, and so is the memory system here.
 */

import { truthy } from "../../protocol/context"
import { pyStr } from "../../protocol/pycompat"

export const MEDIA_FIELDS = [
  "include_id",
  "include_type",
  "include_timestamp",
  "include_location",
  "include_short_caption",
  "include_caption",
  "include_ocr_text",
  "include_tags",
] as const
export const EMAIL_FIELDS = [
  "include_id",
  "include_timestamp",
  "include_summary",
  "include_detail",
] as const

export type MediaTextConfig = Record<(typeof MEDIA_FIELDS)[number], boolean>
export type EmailTextConfig = Record<(typeof EMAIL_FIELDS)[number], boolean>

/** The dataclass defaults: every field on */
export function mediaTextConfig(overrides: Partial<MediaTextConfig> = {}): MediaTextConfig {
  return {
    ...(Object.fromEntries(MEDIA_FIELDS.map((f) => [f, true])) as MediaTextConfig),
    ...overrides,
  }
}

export function emailTextConfig(): EmailTextConfig {
  return Object.fromEntries(EMAIL_FIELDS.map((f) => [f, true])) as EmailTextConfig
}

type Item = Record<string, unknown>

/** `item.get(key, "") or ""`, formatted as an f-string formats it */
const field = (item: Item, key: string): string => (truthy(item[key]) ? pyStr(item[key]) : "")

export function formatMediaText(
  item: Item,
  evidenceId: string,
  evidenceType: string,
  config: MediaTextConfig
): string {
  const parts: string[] = []
  if (config.include_id) parts.push(`ID: ${evidenceId}`)
  if (config.include_type) parts.push(`Type: ${evidenceType}`)
  if (config.include_timestamp) parts.push(`Timestamp: ${field(item, "timestamp")}`)
  if (config.include_location) parts.push(`Location: ${field(item, "location_name")}`)
  if (config.include_short_caption) parts.push(`Short Caption: ${field(item, "short_caption")}`)
  if (config.include_caption) parts.push(`Caption: ${field(item, "caption")}`)
  if (config.include_ocr_text) parts.push(`OCR: ${field(item, "ocr_text")}`)
  if (config.include_tags) {
    const tags = truthy(item.tags) ? item.tags : []
    parts.push(`Tags: ${Array.isArray(tags) ? (tags as string[]).join(", ") : pyStr(tags)}`)
  }
  return parts.join("\n")
}

export function formatEmailText(item: Item, config: EmailTextConfig): string {
  const parts: string[] = []
  if (config.include_id) parts.push(`ID: ${field(item, "id")}`)
  if (config.include_timestamp) parts.push(`Timestamp: ${field(item, "timestamp")}`)
  if (config.include_summary) parts.push(`Summary: ${field(item, "short_summary")}`)
  if (config.include_detail) parts.push(`Detail: ${field(item, "detail")}`)
  return parts.join("\n")
}
