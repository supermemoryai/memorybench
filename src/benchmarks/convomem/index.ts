import { resolve } from "path"
import { loadRows } from "./cache"
import type { Benchmark, BenchmarkConfig, QuestionFilter } from "../../types/benchmark"
import type { UnifiedQuestion, UnifiedSession, QuestionTypeRegistry } from "../../types/unified"
import { logger } from "../../utils/logger"

const DEFAULT_DATA_PATH = "./data/benchmarks/convomem"
/**
 * ConvoMem question types - native evidence category types from the dataset.
 */
export const CONVOMEM_QUESTION_TYPES: QuestionTypeRegistry = {
  user_evidence: { id: "user_evidence", alias: "user", description: "User-stated facts" },
  assistant_facts_evidence: {
    id: "assistant_facts_evidence",
    alias: "asst",
    description: "Assistant-stated facts",
  },
  preference_evidence: {
    id: "preference_evidence",
    alias: "pref",
    description: "User preferences",
  },
  changing_evidence: {
    id: "changing_evidence",
    alias: "change",
    description: "Information updates",
  },
  implicit_connection_evidence: {
    id: "implicit_connection_evidence",
    alias: "implicit",
    description: "Implicit reasoning",
  },
  abstention_evidence: {
    id: "abstention_evidence",
    alias: "abstain",
    description: "Abstention (unanswerable)",
  },
}

export class ConvoMemBenchmark implements Benchmark {
  name = "convomem"
  private questions: UnifiedQuestion[] = []
  private sessionsMap: Map<string, UnifiedSession[]> = new Map()

  async load(config?: BenchmarkConfig): Promise<void> {
    const rows = await loadRows(resolve(config?.dataPath || DEFAULT_DATA_PATH))
    const sessionsMap = new Map<string, UnifiedSession[]>()
    const questions = rows.map(({ category, item }, index) => {
      const questionId = `convomem-${category}-${index}`
      const sessions = item.conversations.map(
        (conversation, i): UnifiedSession => ({
          sessionId: `${questionId}-session-${i}`,
          messages: conversation.messages.map((message) => ({
            role: message.speaker.toLowerCase() === "user" ? "user" : "assistant",
            content: message.text,
          })),
        })
      )
      sessionsMap.set(questionId, sessions)
      return {
        questionId,
        question: item.question,
        questionType: category,
        groundTruth: item.answer,
        haystackSessionIds: sessions.map((session) => session.sessionId),
        metadata: { evidences: item.message_evidences },
      }
    })

    this.questions = questions
    this.sessionsMap = sessionsMap
    logger.info(`Loaded ${questions.length} questions from ConvoMem`)
  }

  getQuestions(filter?: QuestionFilter): UnifiedQuestion[] {
    let result = [...this.questions]

    if (filter?.questionTypes?.length) {
      result = result.filter((q) => filter.questionTypes!.includes(q.questionType))
    }

    if (filter?.offset) {
      result = result.slice(filter.offset)
    }

    if (filter?.limit) {
      result = result.slice(0, filter.limit)
    }

    return result
  }

  getHaystackSessions(questionId: string): UnifiedSession[] {
    return this.sessionsMap.get(questionId) || []
  }

  getGroundTruth(questionId: string): string {
    const question = this.questions.find((q) => q.questionId === questionId)
    return question?.groundTruth || ""
  }

  getQuestionTypes(): QuestionTypeRegistry {
    return CONVOMEM_QUESTION_TYPES
  }
}

export default ConvoMemBenchmark
