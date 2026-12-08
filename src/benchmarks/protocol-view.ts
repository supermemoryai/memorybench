/**
 * A benchmark loaded under its authors' protocol, served through the standard `Benchmark` methods: each unit is a
 * container, each of its documents a session, each protocol question a question.
 */

import type { QuestionFilter } from "../types/benchmark"
import type {
  BenchmarkProtocol,
  LoadedProtocol,
  ProtocolDoc,
  ProtocolQuestion,
  ProtocolSelection,
  ProtocolUnit,
} from "../types/protocol"
import type { QuestionTypeRegistry, UnifiedQuestion, UnifiedSession } from "../types/unified"
import { StageError } from "../protocol/files"

/** The units and questions a run covers: the benchmark's own, narrowed by the run's [run.subset]. */
function select(
  hooks: BenchmarkProtocol,
  { subset = {}, omitSupportingContext }: ProtocolSelection
): { units: ProtocolUnit[]; questions: ProtocolQuestion[] } {
  let { units, questions } = hooks.load()
  if (omitSupportingContext) for (const u of units) u.supportingContext = null
  if (Object.keys(subset).length) {
    let keys: string[] | null = subset.unit_keys ?? null
    if (keys === null && subset.max_units) keys = units.slice(0, subset.max_units).map((u) => u.key)
    if (keys !== null) {
      const keep = new Set(keys)
      units = units.filter((u) => keep.has(u.key))
      questions = questions.filter((q) => keep.has(q.unit))
    }
    if (subset.max_questions_per_unit) {
      const cap = subset.max_questions_per_unit
      const seen = new Map<string, number>()
      questions = questions.filter((q) => {
        seen.set(q.unit, (seen.get(q.unit) ?? 0) + 1)
        return seen.get(q.unit)! <= cap
      })
    }
    if (subset.max_docs_per_unit) {
      for (const u of units) u.docs = u.docs.slice(0, subset.max_docs_per_unit)
    }
    if (subset.only_questions_with_evidence_in_kept_docs) {
      const kept = new Map(units.map((u) => [u.key, new Set(u.docs.map((d) => d.metadata.itemId))]))
      questions = questions.filter((q) => {
        const ids: unknown[] = q.meta.evidence_ids ?? []
        const have = kept.get(q.unit) ?? new Set()
        return ids.length > 0 && ids.every((id) => have.has(id))
      })
    }
    if (subset.question_ids?.length) {
      const wanted = new Set<string>(subset.question_ids)
      questions = questions.filter((q) => wanted.has(q.qid))
      if (questions.length !== wanted.size) {
        throw new StageError(
          "[run.subset].question_ids names questions that are not in the selected units"
        )
      }
    }
  }
  const qids = questions.map((q) => q.qid)
  if (new Set(qids).size !== qids.length)
    throw new StageError("duplicate question ids in benchmark load")
  return { units, questions }
}

/**
 * A document as a session, for providers that ingest conversations: the turns it was rendered from, or its text
 * as one message where the benchmark's documents are not conversations.
 */
function sessionOf(unit: ProtocolUnit, doc: ProtocolDoc): UnifiedSession {
  const speakers = unit.meta?.speakers as string[] | undefined
  return {
    sessionId: doc.id,
    messages: unit.turns?.get(doc.id) ?? [{ role: "user", content: doc.content }],
    metadata: {
      ...doc.metadata,
      ...(doc.date ? { date: doc.date } : {}),
      ...(doc.metadata.sessionDate ? { formattedDate: doc.metadata.sessionDate } : {}),
      ...(speakers ? { speakerA: speakers[0], speakerB: speakers[1] } : {}),
    },
  }
}

export class ProtocolView implements LoadedProtocol {
  readonly units: ProtocolUnit[]
  readonly questions: ProtocolQuestion[]
  private readonly unitsByKey: Map<string, ProtocolUnit>
  private readonly questionsById: Map<string, ProtocolQuestion>
  private readonly unified: UnifiedQuestion[]

  constructor(
    readonly hooks: BenchmarkProtocol,
    selection: ProtocolSelection
  ) {
    const { units, questions } = select(hooks, selection)
    this.units = units
    this.questions = questions
    this.unitsByKey = new Map(units.map((u) => [u.key, u]))
    this.questionsById = new Map(questions.map((q) => [q.qid, q]))
    this.unified = questions.map((q) => ({
      questionId: q.qid,
      question: q.text,
      questionType: q.qtype,
      groundTruth: typeof q.gold === "string" ? q.gold : JSON.stringify(q.gold),
      haystackSessionIds: this.unit(q.unit).docs.map((d) => d.id),
      metadata: { ...q.meta, ...(q.questionDate ? { questionDate: q.questionDate } : {}) },
    }))
  }

  unit(key: string): ProtocolUnit {
    return this.unitsByKey.get(key)!
  }

  question(qid: string): ProtocolQuestion {
    return this.questionsById.get(qid)!
  }

  getQuestions(filter?: QuestionFilter): UnifiedQuestion[] {
    let result = [...this.unified]
    if (filter?.questionTypes?.length)
      result = result.filter((q) => filter.questionTypes!.includes(q.questionType))
    if (filter?.offset) result = result.slice(filter.offset)
    if (filter?.limit) result = result.slice(0, filter.limit)
    return result
  }

  sessions(unitKey: string): UnifiedSession[] {
    const unit = this.unit(unitKey)
    return unit.docs.map((doc) => sessionOf(unit, doc))
  }

  getHaystackSessions(questionId: string): UnifiedSession[] {
    const q = this.questionsById.get(questionId)
    return q ? this.sessions(q.unit) : []
  }

  getGroundTruth(questionId: string): string {
    return this.unified.find((q) => q.questionId === questionId)?.groundTruth ?? ""
  }

  getContainerKey(questionId: string): string {
    return this.questionsById.get(questionId)?.unit ?? questionId
  }

  getQuestionTypes(): QuestionTypeRegistry {
    const types = [...new Set(this.questions.map((q) => q.qtype))]
    return Object.fromEntries(types.map((t) => [t, { id: t, alias: t, description: t }]))
  }
}
