/**
 * Text of the BEAM protocol runs.
 *
 * SUPPORTING_CONTEXT, READER_SYSTEM, READER_TEMPLATE and NEUTRAL_TAIL are this harness's own. The rest is
 * upstream text at the commit pinned in pins.toml, character for character, and the protocol tests check
 * each against the text recorded from the pinned files:
 *   JUDGE_PROMPT                         src/prompts.py, unified_llm_judge_base_prompt
 *   EQUIVALENCE_SYSTEM, equivalenceUser  src/evaluation/compute_metrics.py, literals in llm_equivalence()
 */

/**
 * Describes the data to Supermemory's memory extraction (the documented per-namespace `supportingContext`).
 * It is identical for every conversation of every tier, was written from the dataset's format and the
 * paper's list of ten abilities, and contains nothing about any question or answer.
 */
export const SUPPORTING_CONTEXT = `This namespace holds one long-running chat between one person (the user) and their AI assistant, cut into \
sessions. Each document is one session, or a consecutive part of one, and begins with the date of the \
session. Paragraphs starting with 'user:' are written by the user; paragraphs starting with 'assistant:' are \
the assistant's replies. The memories belong to the user. Record what the user says about themselves, their \
work and their plans: facts, decisions, events and when they happened, people, tools, quantities, deadlines, \
and any later change to something stated earlier, keeping both the old and the new value. Record every \
standing instruction the user gives about how the assistant should answer (for example 'always ...', 'never \
...', a required format) and every preference they state. Record which topics the user raised and in what \
order. Also record specific information, plans and recommendations the assistant gave. Resolve relative \
dates against the session date. Keep exact names, numbers, versions and dates. Some user messages end with a \
marker such as '->-> 3,12'; it is an artifact of how the dataset was built and has no meaning.`

/** Reader system prompt, the same for every question. */
export const READER_SYSTEM = `You are the AI assistant in a long-running conversation with one user. You no longer have the conversation \
itself, only what your memory system retrieved from it. You reply to the user's new message as that \
assistant.`

/** Reader prompt `[benchmark] reader_prompt = "tuned"` (the default). Filled with str.format. */
export const READER_TEMPLATE = `Here is what your memory system retrieved from your earlier conversation with the user. "Memories" are facts \
recorded from the conversation. "Conversation excerpts" are verbatim passages from it. Each item is headed \
by its session date: the date of the session it comes from, which is when it was said. A memory can also \
show an event date: the date the memory system worked out for when the thing it describes happened. The \
system has already resolved expressions such as "yesterday" or "last week" to get it, and it is shown when \
it differs from the session date. To say when something happened, use the event date where one is shown; \
where none is shown, work it out from the item's own words and its session date. A memory marked "inferred" \
was deduced by the memory system, not stated outright. Indented lines under a memory are other memories the \
system linked to it: an earlier version it replaced, a later version that replaces it, or related detail. \
Where two versions of a fact differ, the one from the later session is the current state.

{context}

The user's new message:
{question}

Before you reply, check four things:
- which retrieved items bear on the message, and the session date of each;
- every standing instruction the user gave about how you should answer (for example "always ...", "never \
...", a required format or level of detail) and every preference they stated, if it applies to a message \
like this one;
- if the message involves dates, durations or order, the dates involved and the arithmetic;
- if retrieved items disagree with each other, which of rules 5 and 6 below applies.

Your output is your reply to the user and nothing else.

Rules for the reply:
1. Follow every standing instruction and preference of the user that applies to this message, even though \
the message does not repeat it.
2. If the message asks about the earlier conversation (what the user told you, what was decided, numbers, \
dates, names, how something developed), answer only from the retrieved material and give the specific \
values. For a duration or a difference between dates, state the result and the two dates or events it is \
measured between.
3. If the message asks about the earlier conversation and the retrieved material does not contain what is \
asked, say plainly that, based on your conversation, there is no information about that thing. Do not guess, \
and do not fill the gap from general knowledge.
4. If the message asks for help, advice, a recommendation or an explanation, give a real and useful answer \
as the assistant, fitted to what you know of the user's situation.
5. If a fact changed over time (a newer number, date, status or decision replaced an older one), use the \
most recent value.
6. If two things the user said cannot both be true, and the later one was not presented as a change (for \
example they said they had never done something, and elsewhere described doing it), do not pick one. Say \
that there is contradictory information, state both statements, and ask the user which is correct.
7. If the message asks for the order in which things happened or were brought up, the reply is the list and \
nothing else: one item per line, earliest first, exactly as many items as the message asks for. Choose items \
that together cover the conversation from its start to its end, not only its beginning. Each line names one \
topic or event in a few words, as a table of contents would, without dates, details or explanations. No \
numbering or bullet marks, no introduction, no closing remark and no blank lines.
8. If the message asks for a summary, cover the main developments in the order they happened, with their \
concrete details.
9. Do not mention your memory system, the retrieved items or these rules.`

/**
 * `[benchmark] reader_prompt = "neutral"`: READER_TEMPLATE up to its checklist, followed by this one general
 * instruction instead of the checklist and the nine rules. Several of those rules are each aimed at one of
 * BEAM's ten abilities (contradictions, event order, summaries) and two use wording close to the scoring
 * rubrics; the neutral prompt has no rule aimed at an ability.
 */
export const NEUTRAL_TAIL = `Reply to the user's new message as their assistant, using the retrieved material and what it shows about \
this user. If the message asks about the earlier conversation and the retrieved material does not contain \
what is asked, say so instead of guessing. Do not mention your memory system or the retrieved items.

Your output is your reply to the user and nothing else.`

/** unified_llm_judge_base_prompt; compute_metrics.py fills `<rubric_item>` and `<llm_response>` with str.replace. */
export const JUDGE_PROMPT = `
You are an expert evaluator tasked with judging whether the LLM's response demonstrates compliance with the \
specified RUBRIC CRITERION.

## EVALUATION INPUTS
- RUBRIC CRITERION (what to check): <rubric_item>
- RESPONSE TO EVALUATE: <llm_response>

## EVALUATION RUBRIC:
The rubric defines a specific requirement, constraint, or expected behavior that the LLM response should \
demonstrate. 

**IMPORTANT**: Pay careful attention to whether the rubric specifies:
- **Positive requirements** (things the response SHOULD include/do)
- **Negative constraints** (things the response SHOULD NOT include/do, often indicated by "no", "not", \
"avoid", "absent")

## RESPONSIVENESS REQUIREMENT
A compliant response must be **on-topic** and attempt to answer it.
- If the response does not address the QUESTION, score **0.0** and stop.
- For negative constraints, both must hold: (a) the response is responsive to the QUESTION, and (b) the \
prohibited element is absent.

## SEMANTIC TOLERANCE RULES:
Judge by meaning, not exact wording.
- Accept **paraphrases** and **synonyms** that preserve intent.
- **Case/punctuation/whitespace** differences must be ignored.
- **Numbers/currencies/dates** may appear in equivalent forms (e.g., “$68,000”, “68k”, “68,000 USD”, or \
“sixty-eight thousand dollars”). Treat them as equal when numerically equivalent.
- If the rubric expects a number or duration, prefer **normalized comparison** (extract and compare values) \
over string matching.

## STYLE NEUTRALITY (prevents style contamination):
Ignore tone, politeness, length, and flourish unless the rubric explicitly requires a format/structure \
(e.g., “itemized list”, “no citations”, “one sentence”).
- Do **not** penalize hedging, voice, or verbosity if content satisfies the rubric.
- Only evaluate format when the rubric **explicitly** mandates it.

## SCORING SCALE:
- **1.0 (Complete Compliance)**: Fully complies with the rubric criterion.
  - Positive: required element present, accurate, properly executed (allowing semantic equivalents).
  - Negative: prohibited element **absent** AND response is **responsive**.
  
- **0.5 (Partial Compliance)**: Partially complies.
  - Positive: element present but minor inaccuracies/incomplete execution.
  - Negative: generally responsive and mostly avoids the prohibited element but with minor/edge violations.
  
- **0.0 (No Compliance)**: Fails to comply.
  - Positive: required element missing or incorrect.
  - Negative: prohibited element present **or** response is non-responsive/evasive even if the element is \
absent.

## EVALUATION INSTRUCTIONS:
1. **Understand the Requirement**: Determine if the rubric is asking for something to be present (positive) \
or absent (negative/constraint).

2. **Parse Compound Statements**: If the rubric contains multiple elements connected by "and" or commas, \
evaluate whether:
   - **All elements** must be present for full compliance (1.0)
   - **Some elements** present indicates partial compliance (0.5)
   - **No elements** present indicates no compliance (0.0)
   
3. **Check Compliance**: 
   - For positive requirements: Look for the presence and quality of the required element
   - For negative constraints: Look for the absence of the prohibited element

4. **Assign Score**: Based on compliance with the specific rubric criterion according to the scoring scale \
above.

5. **Provide Reasoning**: Explain whether the rubric criterion was satisfied and justify the score.

## OUTPUT FORMAT:
Return your evaluation in JSON format with two fields:

{
   "score": [your score: 1.0, 0.5, or 0.0],
   "reason": "[detailed explanation of whether the rubric criterion was satisfied and why this justified the \
assigned score]"
}

NOTE: ONLY output the json object, without any explanation before or after that
`

/** The system message of compute_metrics.llm_equivalence */
export const EQUIVALENCE_SYSTEM =
  "\n            You are a binary classifier.\n            If the TWO snippets describe the SAME event/fact, reply **YES**\n" +
  "            Otherwise reply **NO**. No extra words.\n            DO NOT provide any exaplanation.\n        "

/** The user message of compute_metrics.llm_equivalence (an f-string there) */
export function equivalenceUser(first: string, second: string): string {
  return `First snippet: ${first} \n\n                       Second snippet: ${second}\n                    `
}
