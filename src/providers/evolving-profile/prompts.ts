import type { ProviderPrompts } from "../../types/prompts"

export interface EvolvingProfileSearchResult {
  id: string
  content: string
  source: "read_source" | "recall"
  score?: number
  documentId?: string
  date?: string
  metadata?: Record<string, unknown>
}

export function buildEvolvingProfileContext(context: unknown[]): string {
  const results = context as EvolvingProfileSearchResult[]

  if (!results || results.length === 0) {
    return "No relevant Evolving Profile memories were retrieved."
  }

  return results
    .map((item, idx) => {
      const origin = item.source === "read_source" ? "ORIGINAL SOURCE (read_source)" : "RECALLED MEMORY"
      const docPart = item.documentId ? ` | doc: ${item.documentId}` : ""
      const datePart = item.date ? ` | date: ${item.date}` : ""
      const scorePart = typeof item.score === "number" ? ` | score: ${item.score.toFixed(3)}` : ""
      return `[${idx + 1}] ${origin}${docPart}${datePart}${scorePart}\n${item.content}`
    })
    .join("\n\n---\n\n")
}

export function buildEvolvingProfileAnswerPrompt(
  question: string,
  context: unknown[],
  questionDate?: string
): string {
  const formatted = buildEvolvingProfileContext(context)

  return `You are a question-answering system backed by Evolving Profile (EP 6.2), a local-first AI Memory OS.
Answer the question using ONLY the retrieved memories and chronological original-source readbacks below.

Question: ${question}
Question Date: ${questionDate || "Not specified"}

Retrieved Context (chronological original-source readbacks + multi-facet recalled memories):
${formatted}

Instructions:
1. Prefer ORIGINAL SOURCE (read_source) entries when verifying exact facts, numbers, dates, or preferences.
2. Pay close attention to chronological order: if a later session supersedes an earlier decision or preference, treat the newer verified state as current.
3. Synthesize across multiple sessions when needed, and never invent facts absent from the context.
4. If the context does not contain enough evidence to answer, respond with "I don't know".

Reasoning:
[Step-by-step verification against the retrieved evidence]

Answer:
[Concise, accurate final answer]`
}

export const EVOLVING_PROFILE_PROMPTS: ProviderPrompts = {
  formatContext: buildEvolvingProfileContext,
  answerPrompt: buildEvolvingProfileAnswerPrompt,
}

export default EVOLVING_PROFILE_PROMPTS
