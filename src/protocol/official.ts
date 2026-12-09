/**
 * Pinned upstream sources.
 *
 * Datasets and the benchmark authors' own evaluation files are fetched at a pinned commit and checked
 * against a recorded sha256 before use. Each benchmark lists what it pins in
 * `src/benchmarks/<name>/pins.toml`. Fetched files are kept in `data/protocol/cache/`, which is not in
 * version control.
 *
 * Judge prompts and scoring functions that the official protocol defines in upstream code are written out
 * in each benchmark's protocol module, and the tests in `src/protocol/tests` check them against outputs
 * recorded from the authors' own code; the pins name exactly which upstream file each one follows.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "fs"
import { dirname, join, resolve } from "path"
import { sha256File } from "./ledger"

/** src/: the protocol runner and benchmarks/ live here */
export const SRC = resolve(import.meta.dir, "..")
export const REPO = dirname(SRC)
/** Everything protocol runs write; data/ is git-ignored */
export const DATA = join(REPO, "data", "protocol")
export const CACHE = join(DATA, "cache")
export const RUNS = join(DATA, "runs")

export class PinError extends Error {
  override name = "PinError"
}

interface PinSource {
  repo?: string
  commit: string
  license?: string
  url_template: string
  files: Record<string, string>
}

export function pinFiles(): string[] {
  const dir = join(SRC, "benchmarks")
  return readdirSync(dir)
    .map((name) => join(dir, name, "pins.toml"))
    .filter((p) => existsSync(p))
    .sort()
}

let cachedPins: Record<string, PinSource> | null = null

/** Every pinned source, from each benchmark's pins.toml. A source name may be defined only once. */
export function pins(): Record<string, PinSource> {
  if (cachedPins) return cachedPins
  const sources: Record<string, PinSource> = {}
  for (const path of pinFiles()) {
    const parsed = Bun.TOML.parse(readFileSync(path, "utf8")) as {
      sources?: Record<string, PinSource>
    }
    for (const [name, entry] of Object.entries(parsed.sources ?? {})) {
      if (name in sources) throw new PinError(`pinned source '${name}' is defined twice (${path})`)
      sources[name] = entry
    }
  }
  cachedPins = sources
  return sources
}

export function sourceEntry(source: string): PinSource {
  const entry = pins()[source]
  if (!entry) throw new PinError(`unknown pinned source '${source}'`)
  return entry
}

export function fileUrl(entry: PinSource, path: string): string {
  return entry.url_template.replaceAll("{commit}", entry.commit).replaceAll("{path}", path)
}

export function localPath(source: string, path: string): string {
  return join(CACHE, source, sourceEntry(source).commit, path)
}

/** The verified local copy of one pinned file. Throws if it is missing (run `protocol fetch`) or its hash differs. */
export function ensure(source: string, path: string): string {
  const entry = sourceEntry(source)
  const expected = entry.files[path]
  if (expected === undefined) throw new PinError(`${source}:${path} is not listed in any pins.toml`)
  const dest = localPath(source, path)
  if (!existsSync(dest))
    throw new PinError(`${source}:${path} missing; run \`bun run src/index.ts protocol fetch\``)
  checkHash(source, path, dest, expected)
  return dest
}

const verified = new Set<string>()

function checkHash(source: string, path: string, dest: string, expected: string): void {
  if (verified.has(dest)) return
  const actual = sha256File(dest)
  if (actual !== expected) {
    throw new PinError(
      `sha256 mismatch for ${source}:${path}\n  expected ${expected}\n  actual   ${actual}`
    )
  }
  verified.add(dest)
}

/** Download one pinned file if it is not cached yet, then verify it. */
export async function download(source: string, path: string): Promise<string> {
  const entry = sourceEntry(source)
  const expected = entry.files[path]
  if (expected === undefined) throw new PinError(`${source}:${path} is not listed in any pins.toml`)
  const dest = localPath(source, path)
  if (!existsSync(dest)) {
    mkdirSync(dirname(dest), { recursive: true })
    const resp = await fetch(fileUrl(entry, path), { headers: { "User-Agent": "memorybench" } })
    if (!resp.ok) throw new PinError(`${source}:${path}: HTTP ${resp.status}`)
    const part = `${dest}.part`
    writeFileSync(part, Buffer.from(await resp.arrayBuffer()))
    renameSync(part, dest)
  }
  checkHash(source, path, dest, expected)
  return dest
}

export async function fetchAll(only?: string): Promise<[string, string, string][]> {
  const out: [string, string, string][] = []
  for (const [source, entry] of Object.entries(pins())) {
    if (only && source !== only) continue
    for (const path of Object.keys(entry.files))
      out.push([source, path, await download(source, path)])
  }
  return out
}

/** A path as one shell word (Python's shlex.quote), for the re-check commands a run records. */
export function shellPath(path: string): string {
  if (!path) return "''"
  if (!/[^\w@%+=:,./-]/.test(path)) return path
  return "'" + path.replaceAll("'", `'"'"'`) + "'"
}

export function provenance(source: string, paths: string[]): Record<string, unknown> {
  const entry = sourceEntry(source)
  return {
    source,
    repo: entry.repo ?? null,
    commit: entry.commit,
    license: entry.license ?? null,
    files: Object.fromEntries(
      paths.map((p) => [p, { sha256: entry.files[p], url: fileUrl(entry, p) }])
    ),
  }
}

/** Read a pinned JSON file. */
export function readPinnedJson(source: string, path: string): unknown {
  return JSON.parse(readFileSync(ensure(source, path), "utf8"))
}
