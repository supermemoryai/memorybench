import type { ProviderPrompts } from "../../types/prompts"

interface PiyAPIResult {
  context?: string
}

/**
 * The API dates every memory block and, for a block more than 90 days older than the server's own clock, says how long
 * ago that was: <memory date="2023-05-08 (Mon), 4 years before the current date">. A replayed benchmark conversation
 * is not as old as the server's clock makes it, and search() is given no question date, so the age is removed and the
 * reader works from the dates alone.
 */
const AGE_NOTE = /, \d+ (?:years|months|days) before the current date/g

/** The packed context of each search result, dates kept, server-relative ages removed */
export function formatPiyAPIContext(context: unknown[]): string {
  const text = (context as PiyAPIResult[])
    .map((r) => (typeof r?.context === "string" ? r.context.replace(AGE_NOTE, "").trim() : ""))
    .filter(Boolean)
    .join("\n\n")
  return text || "No memories found."
}

export function buildPiyAPIAnswerPrompt(
  question: string,
  context: unknown[],
  questionDate?: string
): string {
  return `You are a question-answering system. Based on the memories below, answer the question.

Question: ${question}
Question Date: ${questionDate || "Not specified"}

Memories:
${formatPiyAPIContext(context)}

Instructions:
- Each <memory date="..."> block is part of a past conversation, dated by the day that conversation took place
- A date in square brackets after a relative expression, as in "yesterday [2023-05-07]", is the day it refers to
- Work out relative times in the question ("last week", "two months ago") from the Question Date
- If memories disagree, the later one is the current state
- For a request for advice or a recommendation, use what the user has said about their preferences and situation
- If the memories do not contain enough information, respond with "I don't know"
- Base your answer ONLY on the memories

Answer:`
}

export const PIYAPI_PROMPTS: ProviderPrompts = {
  answerPrompt: buildPiyAPIAnswerPrompt,
  formatContext: formatPiyAPIContext,
}

export default PIYAPI_PROMPTS
