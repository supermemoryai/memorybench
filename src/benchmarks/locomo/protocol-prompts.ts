/**
 * Text of LoCoMo runs under the LLM-judge protocol.
 *
 * SUPPORTING_CONTEXT and the JUDGE_READER_* prompt are this harness's own. ACCURACY_PROMPT is the judge prompt of
 * Mem0's evaluation/metrics/llm_judge.py (Apache-2.0, https://github.com/mem0ai/mem0) at the commit pinned in
 * pins.toml, character for character; the protocol tests check it against the text recorded from that file.
 * Nothing here comes from LoCoMo's own scripts, which are CC BY-NC 4.0.
 */

/**
 * Describes the data to Supermemory's memory extraction (the documented per-namespace `supportingContext`).
 * The same template is used for every conversation, filled only with the two speaker names. It was written
 * from the dataset's format alone and contains nothing about any question or answer.
 */
export const SUPPORTING_CONTEXT = `This namespace holds a long-running conversation between two people, {speaker_a} and {speaker_b}, who chat \
with each other over many months. Each document is one chat session. It begins with a 'DATE:' line giving \
the date and time the session took place, then 'CONVERSATION:' and the messages in order. A line starting \
with '{speaker_a}:' was written by {speaker_a}; a line starting with '{speaker_b}:' was written by \
{speaker_b}. A line in square brackets, such as '[{speaker_a} shared a photo of ...]', was not said by \
anyone: it is an automatically generated caption of a photo that person sent with the message above it. The \
memories belong to both people equally. Record what each of them says about themselves and their life, \
always attributed by name to the person it is about: facts, events and when they happened, plans, people and \
places, quantities, opinions and preferences, and any change to something stated earlier. Resolve relative \
dates such as 'yesterday' or 'last week' against the session date. Record what a shared photo shows when it \
adds a fact. Keep exact names, numbers and dates.`

/** Reader prompt. Written for this harness. */
export const JUDGE_READER_SYSTEM = `You answer questions about a long-running conversation between two people, using only what a memory system \
retrieved from that conversation.`

export const JUDGE_READER_TEMPLATE = `Here is what a memory system retrieved from a conversation between two people, {speaker_a} and {speaker_b}, \
that ran over many chat sessions across several months. "Memories" are facts recorded from those sessions. \
"Conversation excerpts" are verbatim passages: a line starting with a name was written by that person, and a \
line in square brackets describes a photo that person shared. Each item is headed by its session date: the \
date of the session it comes from, which is when it was said. A memory can also show an event date: the date \
the memory system worked out for when the thing it describes happened. The system has already resolved \
expressions such as "yesterday" or "last week" to get it, and it is shown when it differs from the session \
date. To say when something happened, use the event date where one is shown; where none is shown, work it \
out from the item's own words and its session date. A memory marked "inferred" was deduced by the memory \
system, not stated outright. Indented lines under a memory are other memories the system linked to it: an \
earlier version it replaced, a later version that replaces it, or related detail. Where two versions of a \
fact differ, the one from the later session is the current state.

{context}

Question: {question}

Answer step by step:
1. List the retrieved items that bear on the question, each with its session date and the person it is \
about.
2. Reason over them. Keep {speaker_a} and {speaker_b} apart: check which of them said or did each thing. \
Expressions such as "yesterday", "last week" or "next month" are relative to the date of the session they \
appear in, so work out the actual date, month or year from that session date. When two items conflict, the \
one from the later session describes the current state. For questions that need counting or listing, go \
through every relevant item first.
3. Give the final answer on a last line starting with "Answer:". Keep it short, and give dates as actual \
dates rather than relative expressions.

Two kinds of question are handled differently. A question about something that was said or done (who, what, \
when, where, how many) is answered only from the retrieved items; if they do not contain it, say that this \
was not mentioned in the conversation instead of guessing. A question about what a person would likely do, \
want or think (for example one starting "Would ...") is not answered in the conversation in so many words: \
answer it by inference, saying which is more probable and why, from what the retrieved items show about that \
person.`

const TUNED_PARAGRAPH = "Two kinds of question are handled differently."

/**
 * `[benchmark] reader_prompt = "neutral"`: the same prompt without the paragraph about questions on what a
 * person "would" do. That paragraph was added for the open-domain category on dev data; the neutral prompt has
 * no rule aimed at a category.
 */
export const JUDGE_READER_TEMPLATE_NEUTRAL =
  JUDGE_READER_TEMPLATE.slice(0, JUDGE_READER_TEMPLATE.indexOf(TUNED_PARAGRAPH)) +
  "Answer from the retrieved items. If they do not contain what is asked, say that this was not mentioned in " +
  "the conversation instead of guessing."

/** Mem0's ACCURACY_PROMPT (evaluation/metrics/llm_judge.py, Apache-2.0), unchanged. */
export const ACCURACY_PROMPT = `
Your task is to label an answer to a question as ’CORRECT’ or ’WRONG’. You will be given the following data:
    (1) a question (posed by one user to another user), 
    (2) a ’gold’ (ground truth) answer, 
    (3) a generated answer
which you will score as CORRECT/WRONG.

The point of the question is to ask about something one user should know about the other user based on their \
prior conversations.
The gold answer will usually be a concise and short answer that includes the referenced topic, for example:
Question: Do you remember what I got the last time I went to Hawaii?
Gold answer: A shell necklace
The generated answer might be much longer, but you should be generous with your grading - as long as it \
touches on the same topic as the gold answer, it should be counted as CORRECT. 

For time related questions, the gold answer will be a specific date, month, year, etc. The generated answer \
might be much longer or use relative time references (like "last Tuesday" or "next month"), but you should \
be generous with your grading - as long as it refers to the same date or time period as the gold answer, it \
should be counted as CORRECT. Even if the format differs (e.g., "May 7th" vs "7 May"), consider it CORRECT \
if it's the same date.

Now it's time for the real question:
Question: {question}
Gold answer: {gold_answer}
Generated answer: {generated_answer}

First, provide a short (one sentence) explanation of your reasoning, then finish with CORRECT or WRONG. 
Do NOT include both CORRECT and WRONG in your response, or it will break the evaluation script.

Just return the label CORRECT or WRONG in a json format with the key as "label".
`
