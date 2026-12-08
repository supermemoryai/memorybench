/**
 * Append-only, hash-chained record of every external call a run makes.
 *
 * Every HTTP attempt (to Supermemory or to a model provider) becomes one JSON line. Each line carries the
 * hash of the line before it, so removing, reordering or editing a record after the fact breaks the chain
 * and `verifyChain` reports it. The ledger is the primary evidence for a run; per-question trace files are
 * views built on top of it and always cite ledger sequence numbers.
 *
 * The line format and the hash are the ones the Python runner used, so ledgers written by either verify
 * with either.
 */

import { createHash } from "crypto"
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "fs"
import { dirname } from "path"
import { canonical, canonicalText, jsonText, pyDumpsText, pyJsonLoads } from "./pycompat"

export const GENESIS = "0".repeat(64)

export { canonical }

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

export type LedgerRecord = Record<string, unknown> & {
  seq: number
  ts: string
  prev: string
  hash: string
}

export class Ledger {
  private seqNo = 0
  private headHash = GENESIS

  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true })
    if (existsSync(path) && statSync(path).size > 0) {
      const last = pyJsonLoads(lastLine(path)) as LedgerRecord
      this.seqNo = last.seq
      this.headHash = last.hash
    }
  }

  get head(): string {
    return this.headHash
  }

  get seq(): number {
    return this.seqNo
  }

  /** Write one record and return its sequence number. */
  append(record: Record<string, unknown>): number {
    this.seqNo += 1
    const body = { seq: this.seqNo, ts: new Date().toISOString(), prev: this.headHash, ...record }
    const text = jsonText(body)
    const hash = sha256Text(this.headHash + canonicalText(text))
    // As json.dumps(body, ensure_ascii=False): default separators, the hash last.
    const line = pyDumpsText(text.slice(0, -1) + `,"hash":"${hash}"}`, { ensureAscii: false })
    appendFileSync(this.path, line + "\n", "utf8")
    this.headHash = hash
    return this.seqNo
  }
}

/** Every record of a ledger, in order. */
export function* readLedger(path: string): Generator<LedgerRecord> {
  for (const line of readLedgerLines(path)) yield pyJsonLoads(line) as LedgerRecord
}

function readLedgerLines(path: string): string[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
}

export interface ChainResult {
  ok: boolean
  records: number
  head: string
  error?: string
}

/** Recompute the hash chain. */
export function verifyChain(path: string): ChainResult {
  let prev = GENESIS
  let n = 0
  for (const line of readLedgerLines(path)) {
    n += 1
    const rec = pyJsonLoads(line) as LedgerRecord
    if (rec.seq !== n)
      return {
        ok: false,
        records: n,
        head: prev,
        error: `sequence gap at line ${n} (seq=${rec.seq})`,
      }
    if (rec.prev !== prev)
      return { ok: false, records: n, head: prev, error: `broken link at seq ${n}` }
    if (sha256Text(prev + canonicalText(line, "hash")) !== rec.hash) {
      return { ok: false, records: n, head: prev, error: `content hash mismatch at seq ${n}` }
    }
    prev = rec.hash
  }
  return { ok: true, records: n, head: prev }
}

function lastLine(path: string): string {
  const fd = openSync(path, "r")
  try {
    const end = statSync(path).size
    let size = Math.min(end, 1 << 16)
    for (;;) {
      const buf = Buffer.alloc(size)
      readSync(fd, buf, 0, size, end - size)
      const lines = buf
        .toString("utf8")
        .split("\n")
        .filter((l) => l.trim())
      // The first fragment may be a partial line unless the read started at the beginning of the file.
      if (lines.length >= 2 || size === end) return lines[lines.length - 1]
      size = Math.min(end, size * 4)
    }
  } finally {
    closeSync(fd)
  }
}
