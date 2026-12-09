/**
 * The texts of ATM-Bench runs. SUPPORTING_CONTEXT, READER_SYSTEM, READER_TEMPLATE and TIME_RULE are this
 * harness's (see protocol.ts). LLM_JUDGE_PROMPT is the authors' judge prompt from the pinned
 * memqa/utils/evaluator/config.py, and AUTHORS_SYSTEM / AUTHORS_USER_TEXT are PROMPTS["SYSTEM"] and
 * PROMPTS["USER_TEXT"] from the pinned memqa/qa_agent_baselines/MMRag/config.py, the answer prompt of the
 * authors' baselines. The run's provenance records the sha256 of each pinned file and of the judge prompt.
 */

export const SUPPORTING_CONTEXT = `This namespace holds one person's personal archive from about four years: their photos, their videos and \
their emails. Each document is one item, written as a short text record. A photo or video record has the \
lines ID, Type (image or video), Timestamp (when it was taken), Location (where it was taken, as an \
address), Short Caption and Caption (what the photo or video shows), OCR (text visible in it) and Tags. An \
email record has the lines ID, Timestamp (when it was sent), Summary and Detail (date, subject and content). \
Captions and OCR were produced automatically by a vision model. The memories belong to the owner of the \
archive: a photo or video is something they saw or did at that time and place, and an email is one from \
their mailbox. Record what happened, when and where: events, trips, meals, purchases, bookings, \
appointments, deadlines, and the people, organisations and places involved. Keep exact names, places, dates \
and times, amounts and prices with their currency, quantities, and order, booking and reference numbers.`

export const READER_SYSTEM = `You are a personal assistant with long-term memory of one person's photos, videos and emails. You answer \
their question using only what your memory system retrieved from that archive.`

export const READER_TEMPLATE = `Here is what your memory system retrieved from the user's personal archive of photos, videos and emails. \
Every item in the archive is a text record. A photo or video record has the fields ID, Type, Timestamp, \
Location, Short Caption, Caption, OCR (text read from the picture) and Tags. An email record has the fields \
ID, Timestamp, Summary and Detail. Captions and OCR were produced automatically and can contain mistakes. An \
item's ID looks like 20200101_120000 for a photo or video and like email202001010001 for an email. \
"Memories" are facts recorded from the items; "Item excerpts" are verbatim passages of the item records. \
Every entry is headed by the ID ("id") and the Timestamp ("item time") of the item it comes from: when the \
photo or video was taken or the email was sent. A memory can also show an event date: the date the memory \
system worked out for when the thing it describes happens (for example the day of a booking that an earlier \
email confirms). It is shown when it differs from the item time. To say when something happens, use the \
event date where one is shown; where none is shown, work it out from the item's own words and its item time. \
A memory marked "inferred" was deduced by the memory system, not stated outright. Indented lines under a \
memory are other memories the system linked to it: an earlier version it replaced, a later version that \
replaces it, or related detail. Where two versions of a fact differ, the one from the later item is the \
current state.

{context}

Question: {question}

Work through it step by step:
1. List the retrieved entries that bear on the question, each with its item ID and its time.
2. Reason over them. "I" and "my" in the question refer to the owner of the archive. If the question states \
today's date, resolve expressions such as "last week" or "yesterday" against that date. For a question that \
needs counting or adding up, go through every relevant item and show the arithmetic. If items give \
conflicting information, decide which one settles the question and say why.
3. Give the final answer on a last line starting with "Answer:". That line holds the answer and nothing \
else:
   - If the question asks you to find, recall, show or list photos, videos or emails, the answer is the IDs \
of those items only, exactly as shown with the entries, separated by commas, with no other text.
   - If the answer is an amount, a number, a date, a time or a duration, give only that value, with its \
currency symbol or unit. Write a date with the month name, for example "May 25, 2024". For a question about \
when something takes place, give the date and also the time of day if the item states one, copying the time \
exactly as the item writes it (do not convert between 12-hour and 24-hour forms).
   - Otherwise give a short phrase or sentence.
   - If the retrieved information does not contain what the question asks for, the answer is "Unknown".`

export const TIME_RULE = ` For a question about when something takes place, give the date and also the time of day if the item states \
one, copying the time exactly as the item writes it (do not convert between 12-hour and 24-hour forms).`

export const LLM_JUDGE_PROMPT = `You are an evaluator, and you are given a task to evaluate a model predictions with a given question. Let's \
follow the instructions step by step to make a judgement.  1. As the first step, you need to check whether \
the prediction was really answering the question.  2. If the model prediction does provide a meaningful \
answer, judge whether the model Prediction matches the ground truth answer by reasoning according to the \
following steps:  2.1: Always assume the ground truth is correct.  2.2: Pay attention to theses special \
cases:  a. If the ground truth answer contains numbers, the value of "accuracy" is true only if numbers in \
ground truth and numbers in model predictions match very well; in case of math questions, "accuracy" is true \
only if the numbers in model predictions EXACTLY matches the numbers in ground truth;  b. If the ground \
truth answer contains time, and/or time range, "accuracy" is "true" only if if times and time ranges in \
ground truth and model predictions match very well.  c. If the ground truth answer contains a set of \
objects, "accuracy" is "true" if the model prediction covers most of the objects in the ground truth; \
however, "accuracy" if "false" if the  model prediction has a lot of objects that are not in the ground \
truth.  d. If the ground truth is something similar to "I don't know", "accuracy" is "true" only if the \
model prediction also implies the similar thing.  2.3: Even if the prediction statement is reasonable, if it \
conflicts with or does not match the ground truth, "accuracy" should be "false".  2.4. "Accuracy" is true if \
the ground truth information is covered by the prediction. The prediction is allowed to provide more \
information but should not be against the ground truth. If it is hard to  decide whether the prediction \
matches ground truth, "accuracy" should be "false".  Think step by step following the instructions above, \
and then make a judgment. Respond with only a single JSON blob with an "explanation" field that has your \
short(less than 100 word) reasoning  steps and an "accuracy" field which is "true" or "false".  Question: \
{{question}}  Ground truth: {{answer}}  Prediction: {{prediction}}`

export const AUTHORS_SYSTEM = `You are a memory QA assistant. Use ONLY the provided evidence to answer. If the evidence is insufficient, \
answer 'Unknown'. Respond with only the answer. If the question asks to recall or list items \
(photos/emails/videos), respond with the corresponding evidence IDs only, comma-separated, with no extra \
text.`

export const AUTHORS_USER_TEXT = `Question: {question}

Evidence:
{evidence}

Provide the answer based solely on the evidence.`
