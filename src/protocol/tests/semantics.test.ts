/**
 * The Python library behaviour the scores depend on, recorded from Python on adversarial inputs by
 * scripts/protocol/semantics_fixtures.py (in the history before the Python runner was removed): json_repair,
 * scipy's kendalltau and shlex.quote.
 */

import { describe, expect, test } from "bun:test"
import { readFileSync } from "fs"
import { join } from "path"
import { kendallTauB } from "../../benchmarks/beam/compute-metrics"
import { jsonRepairLoads } from "../json-repair"
import { shellPath } from "../official"
import { pyFloatRepr, pyJsonDumps } from "../pycompat"
import { FIXTURES } from "./parity"

interface Fixture {
  versions: Record<string, string>
  json_repair: [string, string][]
  kendalltau: [number[], number[], string][]
  shell_quote: [string, string][]
}

const fixture: Fixture = JSON.parse(readFileSync(join(FIXTURES, "semantics.json"), "utf8"))

/** Values compared as Python's json.dumps writes them, integral floats as ints (see the generator) */
const dumps = (v: unknown): string => pyJsonDumps(v, { ensureAscii: false })

const versions = Object.entries(fixture.versions).map(([k, v]) => `${k} ${v}`)

describe(`Python semantics (${versions.join(", ")})`, () => {
  test(`json.loads(repair_json(text)) on ${fixture.json_repair.length} texts`, () => {
    const wrong = fixture.json_repair.filter(
      ([text, want]) => dumps(jsonRepairLoads(text)) !== want
    )
    expect(wrong.slice(0, 10)).toEqual([])
  })

  test(`scipy kendalltau on ${fixture.kendalltau.length} rankings`, () => {
    const wrong = fixture.kendalltau.filter(
      ([x, y, want]) => pyFloatRepr(kendallTauB(x, y)) !== want
    )
    expect(wrong.slice(0, 10)).toEqual([])
  })

  test(`shlex.quote on ${fixture.shell_quote.length} paths`, () => {
    const wrong = fixture.shell_quote.filter(([text, want]) => shellPath(text) !== want)
    expect(wrong.slice(0, 10)).toEqual([])
  })
})
