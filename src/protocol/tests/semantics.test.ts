/**
 * The Python library behaviour the scores depend on, recorded from Python on adversarial inputs by
 * scripts/protocol/semantics_fixtures.py (in the history before the Python runner was removed): LoCoMo's
 * normalize_answer, json_repair, scipy's kendalltau, NumPy's sum and mean, shlex.quote, and NLTK's Porter
 * stemmer. The stemmer is also run over every distinct token of the pinned LoCoMo file, of which the fixture keeps
 * a digest only (the dataset is not redistributed here), so that test needs `protocol fetch`.
 */

import { describe, expect, test } from "bun:test"
import { createHash } from "crypto"
import { readFileSync } from "fs"
import { join } from "path"
import { kendallTauB } from "../../benchmarks/beam/compute-metrics"
import { porterStem } from "../../benchmarks/locomo/porter"
import { normalizeAnswer } from "../../benchmarks/locomo/protocol"
import { jsonRepairLoads } from "../json-repair"
import { ensure, shellPath } from "../official"
import { npMean, npSum, pyFloatRepr, pyJsonDumps, pySplit } from "../pycompat"
import { FIXTURES } from "./parity"

interface Fixture {
  versions: Record<string, string>
  normalize_answer: [string, string][]
  json_repair: [string, string][]
  kendalltau: [number[], number[], string][]
  np_sum: [number[], string, string | null][]
  shell_quote: [string, string][]
  porter: { words: [string, string][]; dataset_tokens: number; dataset_sha256: string }
}

const fixture: Fixture = JSON.parse(readFileSync(join(FIXTURES, "semantics.json"), "utf8"))

/** Values compared as Python's json.dumps writes them, integral floats as ints (see the generator) */
const dumps = (v: unknown): string => pyJsonDumps(v, { ensureAscii: false })

const versions = Object.entries(fixture.versions).map(([k, v]) => `${k} ${v}`)

describe(`Python semantics (${versions.join(", ")})`, () => {
  test(`LoCoMo normalize_answer on ${fixture.normalize_answer.length} texts`, () => {
    const wrong = fixture.normalize_answer.filter(([text, want]) => normalizeAnswer(text) !== want)
    expect(wrong.slice(0, 10)).toEqual([])
  })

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

  test(`np.sum and np.mean on ${fixture.np_sum.length} arrays`, () => {
    const wrong = fixture.np_sum.filter(
      ([xs, sum, mean]) =>
        pyFloatRepr(npSum(xs)) !== sum || (mean !== null && pyFloatRepr(npMean(xs)) !== mean)
    )
    expect(wrong.slice(0, 10).map(([xs, sum, mean]) => [xs.length, sum, mean])).toEqual([])
  })

  test(`shlex.quote on ${fixture.shell_quote.length} paths`, () => {
    const wrong = fixture.shell_quote.filter(([text, want]) => shellPath(text) !== want)
    expect(wrong.slice(0, 10)).toEqual([])
  })

  test(`NLTK PorterStemmer on ${fixture.porter.words.length} words`, () => {
    const wrong = fixture.porter.words.filter(([word, want]) => porterStem(word) !== want)
    expect(wrong.slice(0, 10)).toEqual([])
  })

  test(`NLTK PorterStemmer on the ${fixture.porter.dataset_tokens} distinct tokens of LoCoMo`, () => {
    const tokens = new Set<string>()
    const walk = (v: unknown): void => {
      if (typeof v === "string") for (const t of pySplit(normalizeAnswer(v))) tokens.add(t)
      else if (v !== null && typeof v === "object") Object.values(v).forEach(walk)
    }
    walk(JSON.parse(readFileSync(ensure("locomo", "data/locomo10.json"), "utf8")))
    // Python sorts strings by code point
    const byCodePoint = (a: string, b: string) => {
      const [x, y] = [Array.from(a), Array.from(b)]
      for (let i = 0; i < Math.min(x.length, y.length); i++)
        if (x[i] !== y[i]) return x[i].codePointAt(0)! - y[i].codePointAt(0)!
      return x.length - y.length
    }
    const lines = [...tokens].sort(byCodePoint).map((t) => `${t}\t${porterStem(t)}\n`)
    expect(tokens.size).toBe(fixture.porter.dataset_tokens)
    expect(createHash("sha256").update(lines.join(""), "utf8").digest("hex")).toBe(
      fixture.porter.dataset_sha256
    )
  })
})
