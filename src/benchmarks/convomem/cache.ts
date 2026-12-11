import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs"
import { join } from "path"
import { z } from "zod"
import { logger } from "../../utils/logger"

const revision = "e3e9b39115b02346824c70d349350de738f8be41"
const HF_BASE_URL = `https://huggingface.co/datasets/Salesforce/ConvoMem/resolve/${revision}/core_benchmark/pre_mixed_testcases`

// Counts are evidence items in batched_000.json at this revision. Source order determines IDs.
const sources = [
  { category: "user_evidence", folder: "1_evidence", count: 413 },
  { category: "assistant_facts_evidence", folder: "1_evidence", count: 541 },
  { category: "changing_evidence", folder: "2_evidence", count: 759 },
  { category: "abstention_evidence", folder: "1_evidence", count: 542 },
  { category: "preference_evidence", folder: "1_evidence", count: 269 },
  { category: "implicit_connection_evidence", folder: "1_evidence", count: 319 },
]

const nonBlank = z.string().regex(/\S/)
const message = z.object({ speaker: nonBlank, text: z.string() }).passthrough()
const evidence = z
  .object({
    question: nonBlank,
    answer: nonBlank,
    message_evidences: z.array(message),
    conversations: z.array(z.object({ messages: z.array(message).min(1) }).passthrough()).min(1),
  })
  .passthrough()
const cases = z.array(z.object({ evidenceItems: z.array(evidence).min(1) })).min(1)
const row = z.object({ category: z.string(), item: evidence })
type Row = z.infer<typeof row>

function readCache(file: string): Row[] {
  try {
    const rows = z.array(row).parse(JSON.parse(readFileSync(file, "utf8")))
    let offset = 0
    for (const { category, count } of sources) {
      for (let i = 0; i < count; i++) {
        if (rows[offset++]?.category !== category) {
          throw new Error(`Expected ${count} consecutive ${category} rows at revision ${revision}`)
        }
      }
    }
    if (offset !== rows.length) throw new Error(`Unexpected extra rows at revision ${revision}`)
    return rows
  } catch (error) {
    throw new Error(
      `Cannot load ConvoMem cache ${file}. Preserve it for existing runs. To rebuild, move it aside and start a new run ID. ${error}`
    )
  }
}

async function download(): Promise<Row[]> {
  const rows: Row[] = []
  for (const [index, { category, folder, count }] of sources.entries()) {
    const source = `${category}/${folder}`
    logger.progress(index, sources.length, `Downloading ${source}`)
    try {
      const response = await fetch(`${HF_BASE_URL}/${source}/batched_000.json`, {
        redirect: "follow",
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const start = rows.length
      for (const { evidenceItems } of cases.parse(await response.json())) {
        for (const item of evidenceItems) rows.push({ category, item })
      }
      const received = rows.length - start
      if (received !== count)
        throw new Error(`Expected ${count} evidence items, received ${received}`)
    } catch (error) {
      throw new Error(`Failed to download ConvoMem ${source}: ${error}`)
    }
  }
  logger.progress(sources.length, sources.length, "Downloaded ConvoMem")
  return rows
}

export async function loadRows(directory: string): Promise<Row[]> {
  const file = join(directory, "convomem_data.json")
  if (existsSync(file)) return readCache(file)

  mkdirSync(directory, { recursive: true })
  const rows = await download()
  const staging = mkdtempSync(join(directory, ".convomem-"))
  try {
    const temp = join(staging, "data.json")
    writeFileSync(temp, JSON.stringify(rows, null, 2))
    // Publish a complete file without replacing a snapshot another loader already chose.
    try {
      linkSync(temp, file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      return readCache(file)
    }
    return rows
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}
