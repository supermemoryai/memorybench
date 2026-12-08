# ATM-Bench protocol sheet

Adapter: `protocol.ts` in this folder (prompt texts in `protocol-prompts.ts`; scoring in `evaluate-qa.ts` and `normalizer.ts`; item rendering in `memory-text.ts`), built by the `protocol()` hook of `index.ts` and run by the orchestrator like any other benchmark. Tests: `src/protocol/tests/`. Pins: `pins.toml`. Settings files (presets): `configs/`.
Benchmark: Mei, Chen, Yang, Hou, Li, Byrne, "According to Me: Long-Term Personalized Referential
Memory QA", arXiv 2603.01990. One person's photos, videos and emails over about four years, and
questions about them.

The reported runs were made with a Python adapter (in this repository's history) that executed the
authors' code directly from the pinned files. `protocol.ts` is its port to TypeScript.

What the authors fix is the same for every provider. The free choices described below (how documents
are sent, the search call, the context format) are the published Supermemory settings, used when a
run's settings have a `[supermemory]` table; any other provider ingests and searches in its own way.

## 1. Sources

The corpus and the question files are read at run time from the authors' files, fetched at a fixed
commit and checked against a recorded sha256 (`pins.toml`). Neither is copied into this repository.
The scorer test fixture `src/protocol/tests/fixtures/atm_scorers.json` has inputs made of questions
and reference answers; they are stored enciphered with a keystream taken from the pinned question
files, so they can be read only beside the dataset.
The authors' prompts and scoring code are carried in this repository as TypeScript:
`protocol-prompts.ts` holds their judge prompt (`memqa/utils/evaluator/config.py`) and the answer
prompt of their baselines (`memqa/qa_agent_baselines/MMRag/config.py`); `evaluate-qa.ts` holds ports
of the scoring, judge and aggregation code of `memqa/utils/evaluator/evaluate_qa.py` (with the
question-type names of `qtype_utils.py`) and of the retrieval metrics of
`evaluate_retrieval/comprehensive_eval.py` and `joint_accuracy.py`; `normalizer.ts` is a port of
`memqa/utils/evaluator/normalizer.py` (with the abstention phrases of `config.py`); `memory-text.ts`
is a port of the item rendering of `memqa/retrieve/utils.py`. The three prompt texts are also
recorded in the test fixture `src/protocol/tests/fixtures/upstream.json`. The pinned code files are
still fetched, and the adapter checks their sha256 when it loads. Line numbers below refer to these
pins.

| Source | Pin | License | Used for |
|---|---|---|---|
| `github.com/JingbiaoMei/ATM-Bench` | commit `ef4e5dff` | MIT | scoring, judge, aggregation, item rendering (ported); run scripts, prompts, docs (read) |
| `huggingface.co/datasets/Jingbiao/ATM-Bench` | revision `78e826dc` | CC BY-NC 4.0 | two question files, `emails.json`, the authors' precomputed image and video memory |

**License.** The data is CC BY-NC 4.0. Publishing results in commercial material should be cleared
with the authors first. The raw media (about 3.1 GB) is not downloaded.

## 2. What the protocol fixes, and how it is followed

- **Questions.** `atm-bench.json`: 1,013 (open_end 514, number 360, list_recall 139).
  `atm-bench-hard.json`: 31 (13 / 6 / 12), disjoint. The authors report them separately and so do
  we: `[benchmark].question_set = "full" | "hard"`, one run each, against the same store.
- **Score (QS).** The authors' `run_atm` (`evaluate_qa.py:996`), ported in `evaluate-qa.ts`, is
  applied to one question at a time. It dispatches on the question's `qtype`:
  `number` to their exact match after normalisation (`:181`), `list_recall` to their Jaccard
  similarity (`:317`), `open_end` to their LLM judge (`:636`).
- **List answers are item IDs.** The gold answer of a `list_recall` question is a list of corpus
  item IDs, and the scorer pulls IDs out of the prediction with a regular expression (`:56`).
- **Judge.** Prompt: `LLM_JUDGE_PROMPT` (`config.py:32`). Model `gpt-5-mini`, 600 output tokens,
  fallback `gpt-4o-mini` after 3 failed attempts (`config.py:76-82`); reasoning effort `minimal`
  (`common_eval.sh:26`); at most 10 attempts (`evaluate_qa.py:1240`). The model and the reasoning
  effort are read from the pinned `common_eval.sh` when the adapter loads. The prompt is carried in
  `protocol-prompts.ts`, the other values are constants in `protocol.ts`, and the request is built by
  a port of the authors' judge client (`judgeRequestBody` in `evaluate-qa.ts`).
  `benchmark-parity.test.ts` requires every judge request to equal the one the authors' own argument
  parser, config builder and judge client produced in the Python adapter. The request goes to the
  OpenAI Responses API, as theirs does (`:505`), with the body their client builds. Correct means
  `str(accuracy).lower() == "true"` (`:750`).
- **Fallback is never silent.** The authors' loop is ported as written: three empty replies, or one
  refusal (recognised in the raw response as their code recognises it), switch the judge to
  `gpt-4o-mini`. Each
  attempt is a recorded call; the trace says which model gave the verdict and why it switched;
  `results.judge` counts fallbacks, retries, heuristic parses and failures.
- **Aggregation.** The authors' `summarize_atm` (`:963`), ported in `evaluate-qa.ts`: mean score over
  all questions (the headline, `qs`) and per type.
- **Re-check.** `official/predictions.jsonl` is the authors' input format. The command in
  the official scores (`report.json`, under `official`) runs their `evaluate_qa.py` on it. `benchmark-parity.test.ts` scores a sample answer
  to each of the 1,044 questions and requires every per-question result and the summary to equal
  what the Python adapter recorded with the authors' `run_atm` and `summarize_atm` executed from the
  pinned file. `atm-scorers.test.ts` compares the ported scorers with what the authors' functions
  returned on adversarial inputs.

## 3. How the paper's memory systems receive the corpus, and what we ingest

They receive text, not pixels. Each run script passes `--media-source batch_results`, the two
`batch_results.json` files and `emails.json` (for example `scripts/QA_Agent/mem0/run.sh:45-46,69`);
`docs/baseline.md:30` defines that mode as "treat images/videos as text via precomputed
`batch_results.json` (captions/OCR/tags)". The files are the ones the authors distribute
(`README.md:260`), captioned with Qwen3-VL-2B-Instruct. Every baseline but HippoRAG2 builds its items
with `build_retrieval_items` (`memqa/retrieve/utils.py:282`), which renders one text record per item:

```
ID: 20220703_210745                      ID: email202201010001
Type: image                              Timestamp: 2022-01-01 17:35:00
Timestamp: 2022-07-03 21:07:45           Summary: ...
Location: West Quay Road, ... UK         Detail: Date: ... Subject: ... Content: ...
Short Caption: ...
Caption: ...
OCR: ...
Tags: ...
```

| Baseline | Fields (canonical `run.sh`) |
|---|---|
| A-Mem, MemoryOS, MemPalace, SimpleMem, ATM-RAG | all of the above (the defaults, `utils.py:44-61`) |
| mem0 | no Caption, OCR, Tags (`mem0/run.sh:87-89`) |
| HippoRAG2 | its own template: `id \| timestamp \| location`, then the short caption (`HippoRag2/data_adapter.py:144`) |

We render each item with a port (`memory-text.ts`) of the authors' `format_media_text` /
`format_email_text` (`utils.py:207, 240`): one document per item, 11,034 in all (6,742 emails, 3,759
photos, 533 videos), in one namespace. `[benchmark].memory_text = "sgm"` (default) is the first row;
`"short_caption"` is the mem0 row. `benchmark-parity.test.ts` requires the documents, in both modes,
to hash the same as the ones the Python adapter built by calling the authors' functions from the
pinned file.

Two caveats a reviewer should know. Each baseline then wraps the record in its own way (MemoryOS:
"Help me remember this image [id]: ...", `memoryos_baseline.py:689`); we send the record as it is.
And the preprint (section 5.1) says the answerer also received the raw images and video frames,
while the released scripts answer from text only; we answer from text only.

## 4. Free choices

| Choice | What we do | Why |
|---|---|---|
| Namespaces | one, for the whole archive; identical for both question sets | one person, one memory |
| Document id | the corpus item id (23 photo ids with `(n)` have it replaced by `-n-`) | enables the official Recall@k. Ids are file names and email ids; all 11,034 items have one and 1,438 are evidence, so an id reveals nothing |
| Metadata | `itemId`, `itemType`, the item's timestamp | from the corpus files only |
| `date` | the item's timestamp. Videos carry an offset and are converted to UTC; emails and photos carry none and are sent as written with `Z` | the authors merge the three sources on one time line the same way (`memoryos_baseline.py:599`) |
| Order | oldest first | Supermemory's ingestion guidance |
| `supportingContext` | `SUPPORTING_CONTEXT`, 1,042 characters | describes the file format only; nothing from questions, answers or the answer format |
| Reader's context | each retrieved entry is headed by its item's id and time, from the document metadata (`context_options`) | list questions are answered with item ids, so the reader must see them |
| Reader prompt | `[benchmark].reader_prompt = "ours"` (default), `"neutral"` or `"authors"` | see below |
| Scored string | `ours` and `neutral`: the text after the last line starting with `Answer:`, or the whole reply when no line matches. `authors`: the whole reply | the scorers compare the answer string; a stray number breaks exact match |
| Search | `[search]` in the run's settings | the paper's systems give the answerer 10 items |

**The reader never sees `qtype`.** It is in the question record, but the authors withhold it: their
answer prompt takes only the question and the evidence (`MMRag/config.py:79-90`), and their agent
harness strips questions to `{id, question}` (`agent_systems/prepare_sandbox.py:7`). Nor does it see
the evidence ids, which stay in the local trace for the retrieval metrics.

**Three reader prompts; the manifest says which one a run used** (`provenance.free_choices.reader_prompt`).
None is a deviation: the protocol leaves the answer prompt free. `neutral` is `ours` without its
sentence on how to write a time of day, which was written after tabulating how reference answers
write times; the reported runs use `ours`.
- `ours`: the prompt in `protocol-prompts.ts`. The reader reasons, then gives a last line `Answer:`,
  which is the scored string. It carries the authors' two rules: item IDs only, comma-separated, when
  asked to find items; `Unknown` when the retrieved information is insufficient.
- `authors`: the system and user prompt of the authors' baselines (`PROMPTS` in
  `MMRag/config.py`), carried in `protocol-prompts.ts` and used verbatim; `upstream.test.ts` checks
  them against the text recorded from the pinned file. Our retrieved context stands
  where they put `Evidence 1: ...`. The whole reply is scored, as theirs is.

**Answering model.** The paper's memory-system rows use Qwen3-VL-8B-Instruct to answer and
Qwen3-VL-2B-Instruct to caption. `docs/reproducibility.md:92` says "Prefer keeping the same model
versions, judge model, and decoding settings for comparisons": a preference, and the authors'
own table has a row with other models (`README.md:133`). We keep the captions and the judge. The answering model is
chosen per run and recorded with its written rationale in `manifest.json`; a result with another
answerer is not the same experiment as the paper's rows, and must be presented that way.

## 5. Deviations

None in a standard run. `judge_model_override` and `max_items` are listed in the manifest when set.

**One deliberate harness rule (in every manifest under `provenance.harness_rules`).** The authors'
judge loop treats an HTTP error like an empty reply: three switch the judge model, ten score the
answer wrong. Here an HTTP failure, after the transport's own retries, stops that question until
the run is continued. This is a traceability choice: an infrastructure outage must not decide
which model judged a question, and must not become a verdict. Empty replies and refusals follow the
authors' logic exactly, and every fallback is recorded and counted.

The fallback request, as the authors' code builds it, carries `reasoning.effort` for `gpt-4o-mini`. We
send it unchanged and have not exercised it against the live API; if the provider rejects it the
run stops at that question. The authors' 10-second pause between judge calls is not applied.

## 6. Retrieval diagnostics

`results.retrieval` in the official scores (`report.json`, under `official`), recomputed by `protocol verify`. The authors' `compute_metrics`
and `compute_joint_accuracy`, ported in `evaluate-qa.ts`, are applied to the distinct item ids of the
returned results in rank order (`itemId` from the result metadata), for k up to the search limit.

- **Recall@k is the fraction of a question's evidence items found in the top k, averaged over
  questions.** That is what the code computes (`comprehensive_eval.py:51`) and what the paper
  defines. `docs/metrics.md:39` words it as "fraction of questions where at least one GT evidence
  is retrieved", a hit rate; the code does not compute that, and we follow the code.
- `joint_partial@k` treats any non-zero score as correct (`joint_accuracy.py:57`), where the paper's
  formula multiplies by QS. We report the code's value under the code's name.
- Several results can come from one item, so the top k results may hold fewer than k items. This
  can only lower our Recall@k against a system that returns k whole items.

## 7. Known properties of the official scorers (not corrected)

- Three `list_recall` gold answers are space-separated; the splitter does not split them, so no
  answer scores on them (0.3 points of QS on the full set).
- Thirteen `number` questions whose gold answer is a time of day are marked correct for any answer
  with no time and no abstention phrase in it, an empty one included. Our reader answers `Unknown`
  when it lacks the information, which scores 0 on them.

## 8. Paper against release

The preprint reports 1,038 questions: 1,013 plus a hard set of 25 (open_end 7). The release has a
hard set of 31 (open_end 13), 1,044 in all; the README says hard-set results "may differ from the
original preprint". The preprint counts 6,741 emails; the release has 6,742. We run the release.

## 9. Raw media: not implemented

A raw-media mode would upload the 3,759 JPEG and 533 MP4 files through the documented
`POST /ns/{namespace}/document/file` (multipart: `file`, `fileType` image|video, `mimeType`, `date`,
`metadata`). It would not be comparable with the memory-system table, whose systems ingest text.
It needs: a multipart path in the client, ledger and verifier; 3.07 GiB of pinned media; and a
decision on location, which the text records carry as a reverse-geocoded address. Two product
limits found in the source apply. Uploaded video over about 5.5 MiB is rejected despite a
documented 50 MB limit: by the file listing at the pinned revision, 81 of the 533 videos (61% of
the video bytes) are over 5.5 MiB, and one is over 50 MB. And a video becomes its speech transcript,
with the visual description kept in metadata. No photo is over 1.3 MiB.

## 10. Run size

| | |
|---|---|
| Documents | 11,034 in one namespace; 12.8 M characters, about 3.2 M tokens (`short_caption`: 6.2 M, 1.5 M) |
| Largest document | 9,212 bytes (limit 1 MB) |
| Ingestion | 11,034 POSTs, strictly one at a time (order within a namespace matters); no time measured yet |
| Waiting for processing | about 111 list calls per polling round (100 documents per page) |
| Searches and reader calls | 1,013 (full) + 31 (hard) |
| Judge calls | 514 + 13, more only on an empty reply or a refusal |

`max_items` (tests only) ingests the oldest N items and is recorded as a deviation.
