# LongMemEval-S: protocol sheet

Adapter: `protocol.ts` in this folder (prompt texts in `protocol-prompts.ts`), built by the `protocol()` hook of `index.ts` and run by the orchestrator like any other benchmark. Tests: `src/protocol/tests/`. Pins: `pins.toml`. Settings files (presets): `configs/`.

The reported runs were made with a Python adapter (in this repository's
history) that executed the authors' code directly from the pinned files.
`protocol.ts` is its port to TypeScript.

What the authors fix is the same for every provider. The free choices described below (how documents
are sent, the search call, the context format) are the published Supermemory settings, used when a
run's settings have a `[supermemory]` table; any other provider ingests and searches in its own way.

## Sources and pins

| What | Where | Pin |
|---|---|---|
| Paper | Wu et al., "LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory", ICLR 2025, arXiv 2410.10813 | — |
| Data | `longmemeval_s_cleaned.json`, Hugging Face `xiaowu0162/longmemeval-cleaned` (MIT) | revision `98d7416c24c778c2fee6e6f3006e7a073259d48f`, sha256 `d6f21ea9…c3a442` |
| Evaluator | `src/evaluation/evaluate_qa.py`, `src/evaluation/print_qa_metrics.py`, GitHub `xiaowu0162/LongMemEval` (MIT) | commit `9e0b455f4ef0e2ab8f2e582289761153549043fc` |

Full hashes are in `pins.toml`. The "cleaned" file is the authors'
current release; its dataset card says it "replaces the original LongMemEval
dataset" and removes noisy history sessions. Scores published before September
2025 were most likely measured on the original file and are not strictly
comparable.

## The task

500 questions. Each has its own chat history ("haystack") of 38 to 62 timestamped
sessions between one user and an assistant, about 115k tokens, and a question
date. Six question types: temporal-reasoning (133), multi-session (133),
knowledge-update (78), single-session-user (70), single-session-assistant (56),
single-session-preference (30). Thirty questions, marked by an `_abs` suffix on
the id, are unanswerable from the history and test abstention.

## What the authors fix

| Item | Official value | This harness |
|---|---|---|
| Judge prompt | One template per question type plus one for abstention, built by `get_anscheck_prompt()` | That function is ported as `anscheckPrompt()` in `protocol.ts`, with its five templates carried in `protocol-prompts.ts`. `upstream.test.ts` compares the port with the function's output recorded from the pinned file, for every question type with and without abstention. |
| Judge model | `gpt-4o-2024-08-06` (the script maps "gpt-4o" to this snapshot; `print_qa_metrics.py` asserts it) | Same: the constant `JUDGE_MODEL` in `protocol.ts`. `benchmark-parity.test.ts` compares it with the value the Python adapter read from the script's own `model_zoo`. |
| Judge parameters | `temperature=0`, `max_tokens=10`, `n=1` | Same |
| Correct / incorrect | `'yes' in response.lower()` | Same |
| Abstention | Detected by `_abs` in the question id; uses the abstention prompt | Same |
| Aggregation | Per-type accuracy; task-averaged accuracy (mean of the six type accuracies); overall accuracy (all 500); abstention accuracy (the 30) | Same. `benchmark-parity.test.ts` judges a sample answer to each of the 500 questions against a stand-in judge and requires the aggregate to equal the one the Python adapter computed. The re-check command in the official scores (`report.json`, under `official`) runs the authors' `print_qa_metrics.py` on the exported verdicts; that script stops unless every verdict names `gpt-4o-2024-08-06` exactly as its model. |

The judge is given the model's entire response, including any step-by-step
reasoning. That is how the authors' script works (their prompt says a response
that "contains all the intermediate steps to get the correct answer" is
correct), so the adapter passes the whole response.

## What the authors leave free

From the repository README: "you may directly feed the timestamped history to
your own chat system, collect the output, and evaluate with the evaluation
script we provide." The memory system, the answering model, and the answering
prompt are the submitter's.

| Free choice | What this harness does | Why |
|---|---|---|
| How history enters the system | One Supermemory namespace per question. One document per session, sent oldest first, one at a time, with the session's own timestamp in the documented `date` field. | Each question has an independent history, so namespaces must not share memories. Per-session documents in date order is Supermemory's published ingestion guidance and is how a product would send chat history. |
| Document text | `Session date: <dataset timestamp>`, a blank line, then each turn as `user: …` or `assistant: …`. Nothing else is added or removed. | The least-processed rendering that keeps the timestamp and the speaker. |
| Document ids | `session-001`, `session-002`, … by date order | The dataset's own session ids cannot be used: evidence sessions are named `answer_…`, which would reveal the gold evidence, and 13 histories contain duplicate ids. |
| Fields sent | Only `role` and `content` of each turn. `has_answer`, `answer_session_ids` and the original session ids never leave the machine. | They are gold labels. `benchmark-parity.test.ts` requires the documents of every history to hash the same as the ones the Python adapter built. |
| Namespace context | One fixed paragraph (Supermemory's documented `supportingContext`), identical for all 500 namespaces, describing the format of the data. | A documented customer-facing setting. It was written from the dataset's format and contains nothing about any question or answer. |
| Retrieval | One search call per question. The query is the question text, unchanged. Search parameters come from the run's settings and are the same for every question. | A single documented API call per question keeps the trace simple and rules out per-question tuning. |
| Answering prompt | One prompt for all questions. It shows the retrieved items with their session dates and the question date, asks for step-by-step reasoning, and tells the model to say so when the information is missing. It does not vary by question type. | The question type is part of the gold record; branching on it would leak it. |
| Answering model | Set in the run's settings with a written rationale; recorded in every trace. | The rationale is in each settings file under `[reader]`. |

## Things a reviewer should know

- **Timezone.** Dataset timestamps carry no timezone. They are sent as UTC
  (`2023/05/20 (Sat) 02:21` becomes `2023-05-20T02:21:00Z`). The original string
  is kept in document metadata and shown to the reader.
- **Session order.** In 211 of 500 histories the dataset's session list is not
  in date order. The adapter sorts by timestamp (ties keep dataset order).
- **Sessions after the question date.** In 76 questions at least one session is
  dated after the question date. All sessions are ingested, as the dataset
  provides them; nothing is filtered by date.
- **Known answer-key issues.** Several issues open against the cleaned release
  report gold-answer or timing errors (upstream issues 19, 21, 26, 37, 38, 39,
  41) and duplicated filler sessions in 13 histories (issue 54). No corrected
  key is used; the run is scored against the file as pinned.
- **Judge model retirement.** The official judge snapshot is scheduled for
  retirement from OpenAI's API. The harness can re-judge a finished run's
  recorded answers with another judge (`[run] answers_from`), which is listed as
  a deviation and reported next to, not instead of, the official-judge result.

## Run size

500 namespaces, 23,867 documents, roughly 60 million tokens ingested. 500 search
calls, 500 reader calls, 500 judge calls.
