# LoCoMo protocol sheet

Adapter: `protocol.ts` in this folder (prompt texts in `protocol-prompts.ts`; scoring also in `porter.ts` and `word-chars.ts`), built by the `protocol()` hook of `index.ts` and run by the orchestrator like any other benchmark. Tests: `src/protocol/tests/`. Pins: `pins.toml`. Settings files (presets): `configs/`.
Benchmark: Maharana et al., "Evaluating Very Long-Term Conversational Memory of LLM Agents", ACL 2024, arXiv 2402.17753.

The reported runs were made with a Python adapter (in this repository's history) that executed the
authors' code directly from the pinned files. `protocol.ts` is its port to TypeScript.

What the authors fix is the same for every provider. The free choices described below (how documents
are sent, the search call, the context format) are the published Supermemory settings, used when a
run's settings have a `[supermemory]` table; any other provider ingests and searches in its own way.

## 1. Sources

The dataset is read at run time from the authors' file, fetched at a fixed commit and checked against a
recorded sha256 (`pins.toml`). It is not copied into this repository. The official prompts and scoring
functions are carried in this repository as TypeScript: `protocol-prompts.ts` holds the prompt texts of
`task_eval/gpt_utils.py` and of Mem0's `llm_judge.py`; `protocol.ts` holds ports of `get_cat_5_answer`
(`gpt_utils.py`), of the scoring functions of `task_eval/evaluation.py`, and of Mem0's
`evaluate_llm_judge` and `extract_json`; `porter.ts` is a port of the NLTK Porter stemmer and
`word-chars.ts` a table of the `regex` module's `\w` class, both of which `evaluation.py` uses. The
prompt texts are also recorded in the test fixture `src/protocol/tests/fixtures/upstream.json`. The
pinned code files are still fetched, and the adapter checks their sha256 when it loads. LoCoMo's data
and code are CC BY-NC 4.0.

| Source | Commit | Files | Used for |
|---|---|---|---|
| `snap-research/locomo` | `3eb6f2c5` | `data/locomo10.json` | the dataset |
| | | `task_eval/gpt_utils.py` | reader prompts, question suffixes, category 5 post-processing (ported) |
| | | `task_eval/evaluation.py` | scoring (ported) |
| | | `task_eval/evaluation_stats.py` | aggregation (executed by the recheck command) |
| | | `task_eval/evaluate_qa.py`, `global_methods.py`, `scripts/evaluate_rag_gpts.sh` | reference only: rounding, generation parameters, the retrieval-augmented setting |
| `mem0ai/mem0` | `aae5989e` | `evaluation/metrics/llm_judge.py`, `mem0/memory/utils.py` | the community LLM judge (ported) |
| | | `evaluation/evals.py`, `evaluation/generate_scores.py` | reference only: which questions are judged, aggregation |

Dataset as loaded: 10 conversations, 272 sessions, 1,986 questions. Category ids are the dataset's:
1 multi-hop (282), 2 temporal (321), 3 open-domain (96), 4 single-hop (841), 5 adversarial (446).
The names come from comments in `evaluation.py` and the paper's category sizes; results are keyed by id.

## 2. Two protocols, never blended

**Reported runs use `llm_judge_mem0` only.** Token F1 counts word overlap with a short reference
answer, so a correct answer written as a full sentence scores low, and current readers write full
sentences. The `official_f1` protocol described below stays implemented and tested but is not run,
so no LoCoMo number from these runs is the authors' official metric.

`[benchmark].protocol` selects one. A run reports one metric; the other needs a separate run, because
the two want differently shaped answers (a short phrase for token F1; a reasoned answer for a judge).

| | `official_f1` (default) | `llm_judge_mem0` |
|---|---|---|
| Status | the authors' metric | community metric (Mem0's "J"); **not official** |
| Questions | all 1,986 | categories 1-4 only, 1,540 |
| Reader prompt | the authors' `QA_PROMPT` | ours (section 5) |
| Scoring | token F1; category 5 by option selection | LLM judge, CORRECT / WRONG |
| Model calls for scoring | none | `judge_runs` per question |
| Headline | `overall` | `llm_judge_accuracy_mean` |

## 3. `official_f1`: what the protocol fixes and how it is followed

- **Reader prompt.** `QA_PROMPT` and `QA_PROMPT_CAT_5` of the pinned `gpt_utils.py` are carried in
  `protocol-prompts.ts`; `upstream.test.ts` checks them against the text recorded from that file.
  The prompt is assembled as that file does when one question is asked per call, which is its
  retrieval-augmented setting: `context + '\n\n' + QA_PROMPT.format(question)`, sent as one user
  message. In that setting the script adds no preamble: its "Below is a conversation between two
  people..." header is used only when the whole conversation is the context. Our retrieved context
  stands where the script puts its retrieved text.
- **Question rewriting.** Category 2 gets the suffix `" Use DATE of CONVERSATION to answer with an
  approximate date."`. Category 5 becomes `" Select the correct answer: (a) {} (b) {}. "` with
  "Not mentioned in the conversation" as one option. These literals sit inside a function in the
  pinned file. They are carried in `protocol-prompts.ts`, and `upstream.test.ts` checks them against
  the text the Python adapter read from that file's syntax tree. The adapter refuses to start if the
  pinned file is missing or its sha256 differs from `pins.toml`.
- **Retrieval query.** The bare question, without suffix or options, as in the script.
- **Generation.** Temperature 0, 32 answer tokens (`run_chatgpt(..., num_tokens_request=32,
  temperature=0)`). These are the adapter's defaults. A run's `[reader].params` can override them
  for a model that rejects them; any override is in the manifest and in every trace.
- **Post-processing.** `response.strip()`. Category 5 responses go through a port of the authors'
  `get_cat_5_answer` (a bare "a" / "(a)" is replaced by that option's text; anything else is lowercased).
- **Scoring.** The authors' `eval_question_answering` from the pinned `evaluation.py`, ported in
  `protocol.ts` (tests in section 7) and applied to one question at a time: lowercase, strip
  punctuation, drop a/an/the/and, Porter stem;
  token F1 for categories 2, 3, 4 (category 3 gold is the part before the first `;`); for category 1
  both sides are split on commas and the score is the mean, over gold items, of the best F1;
  category 5 scores 1 if the answer contains "not mentioned" or "no information available".
  The score is then `round(score, 3)`, as `evaluate_qa.py` stores it. No model is involved.
- **Aggregation.** As `evaluation_stats.analyze_aggr_acc`: per-category mean, and
  overall = sum of all scores / number of questions, category 5 included. The script labels this
  "Overall accuracy"; it mixes F1 values with category 5's 0/1 scores. We also print
  `f1_categories_1_to_4`, which the script does not, because most third-party reports omit category 5.

## 4. What the official code forces us to decide (necessities, not preferences)

1. **Category 5 answer key.** `gpt_utils.py` and `evaluation.py` read `qa['answer']` for category 5.
   In `locomo10.json`, 444 of the 446 category 5 items have only `adversarial_answer`, so the
   published script raises `KeyError`. We read `qa['answer']` where it exists (2 items, exactly as
   the script would) and `qa['adversarial_answer']` otherwise (444 items). The key used is recorded
   per question. For the 2 items the option shown is "No", and the score still requires "not mentioned".
2. **Category 5 option order.** The script draws it from an unseeded `random.random()`. We fix it per
   question: "Not mentioned in the conversation" is option (a) when
   `sha256("smevals-locomo-cat5-order-v1:<qid>")` is even, otherwise (b) (216 / 230 over the 446).
   Both options and the order are in each trace.
3. **Timezone.** Session dates ("1:56 pm on 8 May, 2023") have no timezone. The wall-clock time is
   written unchanged as ISO 8601 with a `Z` suffix, because the API's `date` field needs an offset.
   No conversion is applied; the original string is kept as `sessionDate`.

## 5. What the protocol leaves free, and what we chose

- **Ingestion.** One namespace per conversation; one document per session, oldest first, with the
  session's own date. Text: the authors' `DATE: ...` / `CONVERSATION:` header, then
  `<speaker>: <text>` lines. A turn with a `blip_caption` (the condition `gpt_utils.py` uses) is
  followed by `[<speaker> shared <caption>]`, the authors' wording ("... and shared <caption>").
- **Not sent to the memory system:** questions' answers, evidence, categories; `dia_id` (the gold
  `evidence` lists are dia_ids, and the authors' own context text does not contain them); `img_url`;
  `query`; and the dataset's generated `observation`, `session_summary` and `event_summary` fields.
  The only question-derived text the memory system receives is the bare question, as a search query.
- **`supportingContext`.** One template for all conversations, filled only with the two speaker
  names (at most 1,081 characters). It describes the document format and nothing about any question.
- **Reader model and context formatting.** Set in the run's settings; recorded in the manifest.
- **Reader prompt, `llm_judge_mem0` only.** Ours (`JUDGE_READER_TEMPLATE`): it names the two
  speakers, asks for relative dates to be resolved against session dates, and asks the reader to say
  when something was not mentioned. It is not Mem0's or Zep's answer prompt. The judge is given only
  the text after the last line starting with `Answer:`, not the reader's reasoning, so a lenient
  judge cannot be satisfied by a list of retrieved facts. When no line matches, the whole response
  is judged.

## 6. `llm_judge_mem0`

Mem0's `evaluate_llm_judge` from the pinned `llm_judge.py` is ported in `protocol.ts`; where the
file calls its OpenAI client, the port makes the harness's recorded judge call with the same
arguments. The prompt (`ACCURACY_PROMPT`, carried in `protocol-prompts.ts`), model (`gpt-4o-mini`, an
alias; the served snapshot is recorded per call), temperature 0, JSON response format and label rule
(`json.loads(extract_json(text))["label"] == "CORRECT"`) follow the file. `upstream.test.ts` checks
the prompt against the file's text, and `benchmark-parity.test.ts` requires every judge request and
label, against a stand-in judge, to equal what the Python adapter recorded when it executed the
file. Category 5 is not asked, as `evals.py` and `llm_judge.py` skip it. Aggregation follows
`generate_scores.py`: mean per category and mean over all judged questions.

- `judge_runs` (default 1) repeats the judge call. The per-question score is the mean of its labels;
  the report gives per-run accuracy, the mean, and both sample and population standard deviation.
  Mem0's paper reports mean ± sd over 10 runs; the pinned code makes one call per question and does
  not show what was repeated. We repeat the judge call only. A run with `judge_runs` other than 10
  says so in its deviations.
- A judge response the pinned code cannot parse would stop Mem0's script. We keep the call in the
  trace, score the answer WRONG, and report the count.
- Mem0 has since published a different judge prompt. It is not used.

Every run under this protocol lists in `deviations_from_official_protocol` that it is the community
protocol and not the official metric.

## 7. Re-checking a run

- `protocol verify <run>` recomputes the score from the traces and checks them against the ledger.
- `official_f1` runs write `official/locomo10_qa.json` in the format the authors' `evaluate_qa.py`
  writes. The official scores (`report.json`, under `official`) contain the command that runs the authors' `analyze_aggr_acc` on it. It is
  called with `rag=False`: the official retrieval recall is defined over dia_ids, which a memory
  system does not return. For the 444 category 5 items the file carries `answer` copied from
  `adversarial_answer`, for the reason in section 4.
- `llm_judge_mem0` runs write `official/mem0_llm_judge_input.json`, the `--input_file` of Mem0's
  script. Re-judging costs OpenAI calls.
- `src/protocol/tests/benchmark-parity.test.ts` scores a sample answer to each of the 1,986 questions
  with the adapter and requires every per-question score and the category sums and means to equal
  what the Python adapter recorded, which scored with the authors' `eval_question_answering`
  executed from the pinned `evaluation.py`. `semantics.test.ts` compares the port of
  `normalize_answer` with what the authors' function returned on text built to reach its edge cases,
  and the port of the Porter stemmer with NLTK's on every distinct token of the dataset.

## 8. Points a reviewer may want to weigh

- The script has a second, batched path with a different prompt (`QA_PROMPT_BATCH`, several
  questions per call, 50 answer tokens per question). The authors' full-context runs use it
  (`scripts/evaluate_gpts.sh` at the same commit, batch sizes 10 and 20; that file is not pinned
  here). `QA_PROMPT` with 32 tokens is the one-question path, which the script requires for its
  retrieval-augmented runs. We follow that path.
- The script sends the prompt as a `system` message to gpt-3.5 and as a `user` message to gpt-4.
  We send a `user` message.
- 32 answer tokens truncates long answers. That is the official setting and it is kept by default.
- `get_cat_5_answer` maps only a bare "a"/"b" or "(a)"/"(b)". A response such as "a." is left as
  is and scores 0. That is the official behaviour and is kept.
- Run directories contain LoCoMo questions and answers. They remain under CC BY-NC 4.0.
- A `neutral` reader prompt (`[benchmark].reader_prompt = "neutral"`) drops the paragraph on
  "Would ..." questions, which was added on dev data. The reported runs use the default prompt.
