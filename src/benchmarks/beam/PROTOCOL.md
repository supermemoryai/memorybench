# BEAM protocol sheet

Adapter: `protocol.ts` in this folder (prompt texts in `protocol-prompts.ts`, scoring in `compute-metrics.ts`), built by the `protocol()` hook of `index.ts` and run by the orchestrator like any other benchmark. Tests: `src/protocol/tests/`. Pins: `pins.toml`. Settings files (presets): `configs/`.
Benchmark: Tavakoli et al., "Beyond a Million Tokens: Benchmarking and Enhancing Long-Term Memory in
LLMs", ICLR 2026, arXiv 2510.27246.

The reported runs were made with a Python adapter (in this repository's history) that executed the
authors' code directly from the pinned files. `protocol.ts` is its port to TypeScript.

What the authors fix is the same for every provider. The free choices described below (how documents
are sent, the search call, the context format) are the published Supermemory settings, used when a
run's settings have a `[supermemory]` table; any other provider ingests and searches in its own way.

BEAM is 100 synthetic user-assistant conversations in four size tiers, each with 20 probing questions
(2 for each of ten abilities). A run covers one tier (`[benchmark].tier`), as the paper reports one
table block per tier. There is no cross-tier number.

## 1. Sources

The conversations, questions and rubrics are read at run time from the authors' repository at one
commit and checked against a recorded sha256. They are not copied into this repository. The official
judge prompt and scoring functions are carried in this repository as TypeScript: `protocol-prompts.ts`
holds the judge prompt of `src/prompts.py` and the two event-alignment messages of
`src/evaluation/compute_metrics.py`; `compute-metrics.ts` holds a port of that file's scoring path
and of scipy's `kendalltau`; `src/protocol/json-repair.ts` is a port of the json_repair package the
file falls back to. The prompt texts are also recorded in the test fixture
`src/protocol/tests/fixtures/upstream.json`. The pinned code files are still fetched, and the adapter
checks their sha256 when it loads. Code MIT, data CC BY-SA 4.0.

| Source | Commit | Files | Used for |
|---|---|---|---|
| `mohammadtavakoli78/BEAM` | `b2da22ea` | `chats/<tier>/<n>/chat.json`, `chat_trunecated.json` | the conversations |
| | | `chats/<tier>/<n>/probing_questions/probing_questions.json` | questions and rubrics |
| | | `src/evaluation/compute_metrics.py` | scoring (ported in `compute-metrics.ts`) |
| | | `src/prompts.py` | the judge prompt (one constant, carried in `protocol-prompts.ts`) |
| | | `src/llm.py` | judge model and temperature (constants in `protocol.ts`) |
| | | `src/evaluation/run_evaluation.py` | which function scores which ability (the `DISPATCH` table in `compute-metrics.ts`) |
| | | `src/evaluation/report_results.py` | aggregation (executed by the recheck command) |
| | | `answer_generation.py`, `long_term_memory_methods.py`, `download_dataset.py`, `requirements.txt` | reference only |

**Why this commit.** `b2da22ea` (2026-08-31, "Fixed evaluation scoring bug") is the authors' current
evaluator and changed the scores it produces. Before it, each nugget score was read with `int()`, so
the judge's 0.5 became 0; it is now read with `float()`. The same commit removed the line
`QUESTION (what the user asked): <question>` from the judge prompt. That placeholder was never filled
in by the scoring code, before or after, so the judge has never been shown the question. Numbers
produced with the earlier evaluator are not comparable with numbers from this one. The paper
(arXiv v2, 21 February 2026) predates the fix.

**Why the repository and not Hugging Face.** The same data is published as parquet
(`Mohammadta/BEAM` at `3205395e`, `Mohammadta/BEAM-10M` at `9b209619`). The repository's JSON is used
because the authors' scripts read exactly these files, it needs no extra dependency (parquet needs
pyarrow), and only the repository has the truncated chats described next. `chat.json` was compared with
the parquet rows for all 90 conversations of the 100K, 500K and 1M tiers: messages (content, role, id,
time anchor), session boundaries and probing questions are identical.

**Which chat file.** For 36 conversations (10 of 20 at 100K, 16 of 35 at 1M, all 10 at 10M) the
repository also has `chat_trunecated.json` (the authors' spelling), which is `chat.json` with its tail
cut off. The authors' `answer_generation.py` reads the truncated file when it exists. The adapter does
the same. Two observations support this as the intended input: in the 26 truncated conversations of
the 100K and 1M tiers no probing question cites a message id beyond the truncated end, and with the
truncated files the 100K tier averages 116K tokens per conversation (maximum 123K), which fits the
"128K" the paper calls this tier. Hugging Face carries only
the untruncated chats. `[benchmark].chat_variant = "full"` ingests those instead and is listed as a
deviation in the run.

**10M is not ready.** Only conversation 1 of the 10M tier has been downloaded and hashed; the Python
adapter's format code was tested on it, and the TypeScript tests do not cover this tier. The adapter
refuses to load the tier until the other nine chat files are pinned
(their git blob ids are in the pin file). Nothing below about 10M beyond conversation 1 is measured.

## 2. What the protocol fixes and how it is followed

- **Questions.** All 20 per conversation: 400 / 700 / 700 / 200 by tier. The question text is sent to
  search and to the reader unchanged.
- **Judge.** For every question the adapter runs the port in `compute-metrics.ts` of the authors' own
  `evaluate_<ability>` function from the pinned `compute_metrics.py`, the one `run_evaluation.py`
  dispatches to. The function receives a stand-in for the authors' model object whose `invoke` goes
  through the harness's recorded judge call. The prompt text, the substitution of rubric item and
  response, the parsing of the judge's JSON, and the arithmetic are ported from the authors' code;
  the tests that hold the port to it are listed at the end of this section.
- **Judge model and parameters.** `gpt-4.1-mini`, temperature 0, as set in the pinned `src/llm.py`.
  They are constants in `protocol.ts`; `benchmark-parity.test.ts` compares them with the values the
  Python adapter read from that file. The authors set nothing else: no maximum length, no seed, no
  response format.
- **Nine abilities.** One judge call per rubric nugget with `unified_llm_judge_base_prompt`. The judge
  returns a score (the prompt asks for 0, 0.5 or 1) and a reason. The question's score is the mean of
  its nugget scores (`llm_judge_score`).
- **Event ordering.** The response is split on newlines; each line is a predicted event. For each line,
  the rubric items not yet matched are tried in rubric order with the authors' yes/no "same event"
  question (system prompt "You are a binary classifier..."); the first "yes" matches. Kendall tau-b
  (scipy's `kendalltau`, ported in `compute-metrics.ts`) is computed between rubric order and
  predicted order over the union of both lists, items missing from a list ranked last. The
  question's score is `tau_norm = (tau + 1) / 2`, the field `report_results.py` reads. The official function also judges each nugget for these questions and
  stores `llm_judge_score`, precision, recall, F1 and `final_score`; none of those is reported.
- **Aggregation.** As `report_results.py`: mean over a conversation's questions of an ability, then mean
  over the tier's conversations. The headline `average` is the unweighted mean of the ten ability
  scores, as in the paper's Table 1 (the script itself stops at the ten columns). No pass rate.
- **Recheck.** The official scores (`report.json`, under `official`) → `official_format_export` writes `official/<tier>/<n>/results-memorybench.json`
  (the authors' answer-file format) and `evaluation-results-memorybench.json` (their evaluation-file
  format) and gives the command that runs their `report_results.py` on them.

Tests hold the port to the authors' functions. `benchmark-parity.test.ts` runs a sample answer to
every question of the 100K, 500K and 1M tiers through this adapter against a stand-in judge and
requires every judge request, every per-question result and the tier aggregate to equal what the
Python adapter recorded with the authors' functions executed from the pinned files.
`semantics.test.ts` compares the ports of json_repair and `kendalltau` with what the Python packages
returned. `upstream.test.ts` compares the judge prompt and the two event-alignment messages with
the text recorded from the pinned files.

## 3. What the protocol leaves free, and what we chose

| Choice | What we do | Why |
|---|---|---|
| Document unit | One document per session. A session is one top-level element of the chat file (the paper's "sub-plan"): 3 to 5 per conversation at 100K, 10 at 500K, 7 to 10 at 1M, about 90 at 10M. | It is the dataset's own unit and the only one that has a date. |
| Oversized sessions | A session whose document would pass 900,000 bytes is split between turns (a turn is a main user message and the exchange that follows it, as grouped in the file); a turn that alone is too large is split between messages; a message is never cut. Parts are labelled "Part i of n". | Supermemory documents a 1 MB text limit per document. The margin allows for JSON escaping. Two sessions at 1M are affected. |
| `max_doc_bytes` | Default 900,000; can be lowered in the run's settings (same splitting rule). | See the size note in section 5. |
| Session date | The `time_anchor` of the session's first message (for example `March-15-2024`), sent as `2024-03-15T00:00:00Z` and shown as "March 15, 2024". | Every session has exactly one anchor, on its first message. The data has no time of day. |
| Ingestion order | Conversation order. | It is the order the chat happened in. At 100K, 500K and 1M it is also date order. In 10M conversation 1 the ten plans' date ranges overlap, so there it is not. |
| Document text | `Session date:` line, then each message as `user: ...` / `assistant: ...`, content unaltered. | The authors' own baselines pass message content unaltered. |
| What is never ingested | Message `id`, `index`, `question_type`; the conversation plan, narratives, user profile, user-question lists; the probing questions. | Generation scaffolding and gold. The gold labels cite message ids. |
| Document ids and metadata | `session-003`, `session-003-part-02`; `sessionDate`, `sessionDateISO`, `sessionNumber` (and `part`, `parts` when split). | Ordinals only. |
| `supportingContext` | One fixed description of the data format, the same for every conversation. | Written from the format and the paper's list of abilities. |
| Search query | The question text. | |
| Reader prompt | One prompt for all questions (`READER_SYSTEM`, `READER_TEMPLATE`). It does not see or branch on the ability. | The ability label is gold-adjacent. |
| Answer handed to the judge | The reader is asked to output its reply to the user and nothing else. The judge receives that whole output. | The official evaluator treats every line of the response as a predicted event and applies format rubrics to the response, so reasoning must not be part of it. |
| Reader model | From the run's settings, with a written rationale. | |

**What the reader prompt asks for, and where that comes from.** The paper's Appendix D states the
expected behaviour for each ability. The prompt turns these into general rules: follow standing
instructions and preferences; answer questions about the past only from retrieved material and say
"no information" when it is absent; use the latest value when a fact was updated; when two of the
user's statements contradict each other, state both and ask which is correct (Appendix D: "detect the
contradiction and state both contradictory information while requesting clarification"); give a
requested ordering as one item per line with nothing else; give durations with their two endpoints.
The one-item-per-line rule exists because of the newline split described above.

**Development exposure.** The probing questions of conversation 100K/1 were read while the adapter
and prompt were written. For a 100K run, put `100K-01` in `[run].dev_unit_keys`; the run then also
reports the score without it.

## 4. Ambiguities in the official code and how we read them

1. **The judge prompt refers to a question it is not given** ("If the response does not address the
   QUESTION, score 0.0"). We send the prompt as it is.
2. **Judge output that cannot be used.** The official parser tries `json.loads`, then a regex, then
   `json_repair`. If the result still has no usable `score` (empty reply, a list, `"score": [1.0]`),
   the official function raises and its driver stops evaluating that conversation; no score is
   defined. We do not invent one: the evaluate phase stops with the judge's text in the error, and
   continuing the run asks again (every call is in the ledger).
3. **Scores are not checked.** A judge reply of 0.75 or 2 is averaged as it is, as in the official code.
4. **`json_repair`** is the authors' fallback parser (0.44.1 in their requirements). The harness
   carries a TypeScript port of that version (`src/protocol/json-repair.ts`), so the fallback is
   always available; `semantics.test.ts` compares the port with what the package returned on
   malformed JSON.
5. **Event lines.** Blank lines, a heading line, or numbering are all "events" to the official split.
   Nothing is cleaned on our side; the reader prompt asks for a bare list.
6. **Undefined tau.** `kendalltau` returns nan when a rank list is constant; the official code would
   carry the nan into the tier mean. That needs a one-item rubric. Every event-ordering rubric in
   the three tiers that were run has at least three distinct items.
7. **Event ordering reports `tau_norm`**, not `final_score` (`tau_norm × F1`), although both are
   computed. We follow `report_results.py`.
8. **Rubrics are matched to answers by position** in the probing-questions file. Our export keeps
   that order; `pipeline-parity.test.ts` requires the export files of an offline run to equal the
   ones the Python runner wrote.
9. **File naming.** `run_evaluation.py` writes `evaluation-<answers file>`; `report_results.py` only
   reads names containing `evaluation-results`. Our names (`results-memorybench.json`) satisfy both.
10. **Unpinned judge snapshot.** The official model id is the alias `gpt-4.1-mini`. Each trace records
    the snapshot the provider served. With no seed, repeated judging can differ slightly.
11. **Partial runs.** `report_results.py` assumes ten abilities in every conversation. For a subset
    run we apply the same nested mean to what is present and mark `complete_tier: false`.
12. **Markers in the text.** Most user messages end with a generation marker such as `->-> 3,12`. It
    is part of the message content the authors feed to their baselines, and we leave it in.

## 5. Size of a run (measured from the pinned files)

Tokens are counted with tiktoken `o200k_base` on the document text.

| Tier | Conversations | Sessions | Documents | Characters | Tokens | Tokens per conversation (mean) | Tokens per document (median / max) |
|---|---|---|---|---|---|---|---|
| 100K | 20 | 82 | 82 | 10.8M | 2.31M | 116K | 25K / 64K |
| 500K | 35 | 350 | 350 | 78.0M | 17.7M | 506K | 47K / 117K |
| 1M | 35 | 336 | 338 | 147.9M | 33.6M | 960K | 95K / 194K |
| 10M | 10 | (89 in conv. 1) | (89) | (43.9M) | (9.68M) | about 10M | (108K / 162K) |

**Size note.** Supermemory's guidance is that medium-sized, self-contained documents work best. BEAM
sessions are far larger than that: a median document is 25K tokens at 100K and 95K tokens at 1M. One
document per session is the default because it is the dataset's unit. Lowering `max_doc_bytes` cuts
sessions into consecutive groups of turns: at 20,000 bytes the three tiers become 666 / 4,804 / 9,011
documents with a median of about 17,000 bytes. That is a free choice, recorded in the manifest.

Model calls: one search and one reader call per question. Judge calls are one per nugget, plus the
alignment calls for the two event-ordering questions of each conversation. With a rubric of N events
and an answer of N lines, alignment takes from N calls (every line right, in order) to N² (nothing
matches); extra lines in the answer add up to N calls each.

| Tier | Questions | Nuggets (= nugget judge calls) | Alignment calls, N-line answers | Judge calls in total |
|---|---|---|---|---|
| 100K | 400 | 1,051 | 213 to 1,191 | 1,264 to 2,242 |
| 500K | 700 | 1,959 | 503 to 3,977 | 2,462 to 5,936 |
| 1M | 700 | 2,415 | 598 to 5,298 | 3,013 to 7,713 |
| 10M | 200 | 621 | 222 to 2,930 | 843 to 3,551 |

## 6. Run configuration

```toml
[benchmark]
tier = "100K"                 # "100K" | "500K" | "1M" | "10M"; one tier per run
# chat_variant = "official"   # "full" = untruncated chats; listed as a deviation
# max_doc_bytes = 900000      # lower to cut sessions into smaller documents
# judge_model_override = ...  # listed as a deviation; needs [judge].override_rationale
```

The judge provider must serve `gpt-4.1-mini`.
