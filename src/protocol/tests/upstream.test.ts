/**
 * The benchmark authors' texts the TypeScript carries as constants, against the text the Python runner read from
 * the pinned files (recorded by scripts/protocol/upstream_fixtures.py, in the history before the Python runner was
 * removed). Each record names the pinned file it was read from and that file's sha256, so a pin that moves to
 * another file version fails here until the texts are checked again.
 */

import { describe, expect, test } from "bun:test"
import { readFileSync } from "fs"
import { join } from "path"
import * as ATM from "../../benchmarks/atmbench/protocol-prompts"
import * as BEAM from "../../benchmarks/beam/protocol-prompts"
import * as LOCOMO from "../../benchmarks/locomo/protocol-prompts"
import { anscheckPrompt } from "../../benchmarks/longmemeval/protocol"
import { sourceEntry } from "../official"
import { FIXTURES } from "./parity"

interface Recorded {
  source: string
  path: string
  sha256: string
  name: string
  value: string | { args: unknown[]; prompt: string }
}

const fixture: Record<string, Recorded[]> = JSON.parse(
  readFileSync(join(FIXTURES, "upstream.json"), "utf8")
)

/** What the TypeScript produces for each recorded text */
const port: Record<string, (t: Recorded) => string> = {
  longmemeval: (t) => {
    const [task, question, answer, response, abstention] = (t.value as { args: unknown[] }).args
    return anscheckPrompt(
      task as string,
      question as string,
      answer,
      response as string,
      abstention as boolean
    )
  },
  locomo: (t) => LOCOMO[t.name as keyof typeof LOCOMO] as string,
  beam: (t) => {
    if (t.name !== "equivalenceUser") return BEAM[t.name as keyof typeof BEAM] as string
    const [first, second] = (t.value as { args: string[] }).args
    return BEAM.equivalenceUser(first, second)
  },
  atm_bench: (t) => ATM[t.name as keyof typeof ATM] as string,
}

const expected = (t: Recorded): string => (typeof t.value === "string" ? t.value : t.value.prompt)

describe("upstream texts", () => {
  for (const [benchmark, texts] of Object.entries(fixture)) {
    for (const t of texts) {
      test(`${benchmark}: ${t.name} (${t.source}:${t.path})`, () => {
        expect(sourceEntry(t.source).files[t.path]).toBe(t.sha256)
        expect(port[benchmark](t)).toBe(expected(t))
      })
    }
  }
})
