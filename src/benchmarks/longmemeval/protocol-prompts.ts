/**
 * Text of the LongMemEval-S protocol runs.
 *
 * The first four are this harness's own (the protocol leaves the memory system and the reader prompt free).
 * The ANSCHECK_* templates are the judge prompts of the authors' `get_anscheck_prompt` in
 * src/evaluation/evaluate_qa.py at the commit pinned in pins.toml, character for character; the protocol
 * tests check them against that function's output.
 */

/**
 * Describes the data to Supermemory's memory extraction (the documented per-namespace `supportingContext`).
 * It is identical for every question, was written from the dataset's format alone, and contains nothing
 * about any question or answer.
 */
export const SUPPORTING_CONTEXT = `This namespace holds the chat history between one person (the user) and their AI assistant. Each document is \
one chat session and begins with the date and time the session took place. Lines starting with 'user:' are \
written by the user; lines starting with 'assistant:' are the assistant's replies. The memories belong to \
the user. Record what the user says about themselves and their life: facts, events and when they happened, \
plans, purchases, people and places, quantities, opinions and preferences, and any change to something \
stated earlier. Resolve relative dates such as 'yesterday' or 'last week' against the session date. Also \
record specific information, recommendations and details the assistant gave the user, since the user may ask \
about them later. Keep exact names, numbers and dates.`

export const READER_SYSTEM = `You are a personal assistant with long-term memory. You answer the user using what your memory system \
retrieved from your past chat sessions with them.`

export const READER_TEMPLATE_TUNED = `Here is what your memory system retrieved from your past chat sessions with the user. "Memories" are facts \
recorded from past sessions. "Conversation excerpts" are verbatim passages from those sessions. Each item is \
headed by its session date: the date of the session it comes from, which is when it was said. A memory can \
also show an event date: the date the memory system worked out for when the thing it describes happened. The \
system has already resolved expressions such as "yesterday" or "last week" to get it, and it is shown when \
it differs from the session date. To say when something happened, use the event date where one is shown; \
where none is shown, work it out from the item's own words and its session date. A memory marked "inferred" \
was deduced by the memory system, not stated outright. Indented lines under a memory are other memories the \
system linked to it: an earlier version it replaced, a later version that replaces it, or related detail. \
Where two versions of a fact differ, the one from the later session is the current state.

{context}

Current date: {question_date}
Question: {question}

Answer step by step:
1. List the retrieved facts that bear on the question, each with its session date.
2. Reason over them. For questions about time, work from the session dates and the current date and show the \
arithmetic. When two facts conflict, the one from the later session describes the current state. For \
questions that need counting or combining, go through every relevant item before totalling.
3. Give the final answer on a last line starting with "Answer:".

Two kinds of message are handled differently.
- A question about the past sessions (what the user told you, what happened, when, how many, what you said) \
is answered only from the retrieved information. If it does not contain what is asked, say that this was not \
mentioned in your past conversations instead of guessing.
- A request for a recommendation, a suggestion or advice is answered as a helpful assistant would: give \
concrete suggestions from your general knowledge, shaped by what the retrieved information shows about this \
user (their stated preferences, interests, constraints and past experiences), and say which of those you \
took into account. Do not ask them to repeat what they have already told you, and do not decline because the \
past sessions do not contain the answer.`

const TUNED_PARAGRAPH = "Two kinds of message are handled differently."

/**
 * `[benchmark] reader_prompt = "neutral"`: the same prompt without the paragraph that treats a request for a
 * recommendation separately. That paragraph was added after preference questions scored 2 of 5 on dev data, so
 * it is aimed at one question type; the neutral prompt has no rule aimed at a type.
 */
export const READER_TEMPLATE_NEUTRAL =
  READER_TEMPLATE_TUNED.slice(0, READER_TEMPLATE_TUNED.indexOf(TUNED_PARAGRAPH)) +
  "Answer from the retrieved information. If it does not contain what is asked, say that this was not mentioned " +
  "in your past conversations instead of guessing."

/** single-session-user, single-session-assistant, multi-session */
export const ANSCHECK_FACT = `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response \
contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or \
contains all the intermediate steps to get the correct answer, you should also answer yes. If the response \
only contains a subset of the information required by the answer, answer no. 

Question: {}

Correct Answer: {}

Model Response: {}

Is the model response correct? Answer yes or no only.`

/** temporal-reasoning */
export const ANSCHECK_TEMPORAL = `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response \
contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or \
contains all the intermediate steps to get the correct answer, you should also answer yes. If the response \
only contains a subset of the information required by the answer, answer no. In addition, do not penalize \
off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., \
and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response \
is still correct. 

Question: {}

Correct Answer: {}

Model Response: {}

Is the model response correct? Answer yes or no only.`

/** knowledge-update */
export const ANSCHECK_KNOWLEDGE_UPDATE = `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response \
contains the correct answer. Otherwise, answer no. If the response contains some previous information along \
with an updated answer, the response should be considered as correct as long as the updated answer is the \
required answer.

Question: {}

Correct Answer: {}

Model Response: {}

Is the model response correct? Answer yes or no only.`

/** single-session-preference */
export const ANSCHECK_PREFERENCE = `I will give you a question, a rubric for desired personalized response, and a response from a model. Please \
answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to \
reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's \
personal information correctly.

Question: {}

Rubric: {}

Model Response: {}

Is the model response correct? Answer yes or no only.`

/** Any question whose id ends in _abs */
export const ANSCHECK_ABSTENTION = `I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if \
the model correctly identifies the question as unanswerable. The model could say that the information is \
incomplete, or some other information is given but the asked information is not.

Question: {}

Explanation: {}

Model Response: {}

Does the model correctly identify the question as unanswerable? Answer yes or no only.`
