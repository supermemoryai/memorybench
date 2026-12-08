# LoCoMo protocol sheet

Adapter: `protocol.ts` in this folder (prompt texts in `protocol-prompts.ts`), built by the `protocol()` hook of `index.ts` and run by the orchestrator like any other benchmark. Tests: `src/protocol/tests/`. Pins: `pins.toml`. Settings files (presets): `configs/`.
Benchmark: Maharana et al., "Evaluating Very Long-Term Conversational Memory of LLM Agents", ACL 2024, arXiv 2402.17753.

The reported runs were made with a Python adapter (in this repository's history). `protocol.ts` is its
port to TypeScript.

The judge and the questions are the same for every provider. The free choices described below (how
documents are sent, the search call, the context format) are the published Supermemory settings, used
when a run's settings have a `[supermemory]` table; any other provider ingests and searches in its own
way.

## 1. What is measured, and what is not

LoCoMo is run here under one protocol: the LLM-judge score that memory vendors report, Mem0's "J"
(arXiv 2504.19413). It is **not the authors' metric**, and every run says so in
`deviations_from_official_protocol`.

The authors' own metric is token F1 over all 1,986 questions, with their answer prompts and their
scripts. It is not implemented in this repository: LoCoMo's scripts are CC BY-NC 4.0, this repository
is MIT, and nothing of those scripts is ported or copied here. A run's manifest cites them by commit
and sha256 (`official_evaluation`) as the definition of the metric it departs from; they are not
fetched or read. No LoCoMo number from these runs is the authors' official metric, and the two are not
comparable: token F1 counts word overlap with a short reference answer, so a correct answer written as
a full sentence scores low.

Settings files may name the protocol (`[benchmark] protocol = "llm_judge_mem0"`, as the files of the
reported runs do); it is the only one, so the line can be left out.

## 2. Sources

The dataset is read at run time from the authors' file, fetched at a fixed commit and checked against
a recorded sha256 (`pins.toml`). It is not copied into this repository. LoCoMo's data is CC BY-NC 4.0.

Mem0's judge is Apache-2.0 (https://github.com/mem0ai/mem0). Its judge prompt (`ACCURACY_PROMPT`) is
carried unchanged in `protocol-prompts.ts`, and `protocol.ts` holds ports of its `evaluate_llm_judge`
and `extract_json`. The prompt is also recorded in the test fixture
`src/protocol/tests/fixtures/upstream.json`.

| Source | Commit | Files | Used for |
|---|---|---|---|
| `snap-research/locomo` | `3eb6f2c5` | `data/locomo10.json` | the dataset (downloaded, not redistributed) |
| `mem0ai/mem0` | `aae5989e` | `evaluation/metrics/llm_judge.py`, `mem0/memory/utils.py` | the LLM judge (ported) |
| | | `evaluation/evals.py`, `evaluation/generate_scores.py` | reference only: which questions are judged, aggregation |

Dataset as loaded: 10 conversations, 272 sessions, 1,986 questions. Category ids are the dataset's:
1 multi-hop (282), 2 temporal (321), 3 open-domain (96), 4 single-hop (841), 5 adversarial (446).
Results are keyed by id. Category 5 is not asked (section 4), which leaves 1,540 questions.

## 3. What the protocol leaves free, and what we chose

- **Ingestion.** One namespace per conversation; one document per session, oldest first, with the
  session's own date. Text: a `DATE: ...` line, a `CONVERSATION:` line, then `<speaker>: <text>`
  lines. A turn with a `blip_caption` is followed by `[<speaker> shared <caption>]`. This layout is
  the one the authors' script gives a conversation; it is what the reported runs ingested.
- **Not sent to the memory system:** questions' answers, evidence, categories; `dia_id` (the gold
  `evidence` lists are dia_ids); `img_url`; `query`; and the dataset's generated `observation`,
  `session_summary` and `event_summary` fields. The only question-derived text the memory system
  receives is the bare question, as a search query.
- **Timezone.** Session dates ("1:56 pm on 8 May, 2023") have no timezone. The wall-clock time is
  written unchanged as ISO 8601 with a `Z` suffix, because the API's `date` field needs an offset.
  No conversion is applied; the original string is kept as `sessionDate`.
- **`supportingContext`.** One template for all conversations, filled only with the two speaker
  names (at most 1,081 characters). It describes the document format and nothing about any question.
- **Reader model and context formatting.** Set in the run's settings; recorded in the manifest.
- **Reader prompt.** Ours (`JUDGE_READER_TEMPLATE`): it names the two speakers, asks for relative
  dates to be resolved against session dates, and asks the reader to say when something was not
  mentioned. It is not Mem0's or Zep's answer prompt, and not LoCoMo's. The judge is given only the
  text after the last line starting with `Answer:`, not the reader's reasoning, so a lenient judge
  cannot be satisfied by a list of retrieved facts. When no line matches, the whole response is
  judged. `[benchmark].reader_prompt = "neutral"` drops the paragraph on "Would ..." questions,
  which was added on dev data; the reported runs use the default prompt.

## 4. The judge

Mem0's `evaluate_llm_judge` from the pinned `llm_judge.py` is ported in `protocol.ts`; where the
file calls its OpenAI client, the port makes the harness's recorded judge call with the same
arguments. The prompt (`ACCURACY_PROMPT`), model (`gpt-4o-mini`, an alias; the served snapshot is
recorded per call), temperature 0, JSON response format and label rule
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

## 5. Re-checking a run

- `protocol verify <run>` recomputes the score from the traces and checks them against the ledger.
- A run writes `official/mem0_llm_judge_input.json`, the `--input_file` of Mem0's script. Re-judging
  costs OpenAI calls.
- `src/protocol/tests/benchmark-parity.test.ts` judges a sample answer to each of the 1,540 questions
  with the adapter against a stand-in judge and requires every request, label and score, and the
  category means, to equal what the Python adapter recorded.

## 6. Points a reviewer may want to weigh

- Run directories contain LoCoMo questions and answers. They remain under CC BY-NC 4.0.
- The deviation text of a run still names the authors' metric by the setting it once had
  (`protocol = 'official_f1'`) and their prompt by its name (`QA_PROMPT`). The wording is that of the
  reported runs' manifests and is kept so that they replay unchanged; neither exists in this
  repository.
