"""ATM-Bench (Mei et al., "According to Me: Long-Term Personalized Referential
Memory QA", arXiv 2603.01990). Text mode: the memory system is given what the
authors' own memory-system baselines are given.

What the official protocol fixes, and how this adapter follows it:

* Data: the authors' Hugging Face release, pinned by revision and sha256. One
  person's archive of 3,759 photos, 533 videos and 6,742 emails, and two question
  files that are reported separately: `atm-bench.json` (1,013 questions) and
  `atm-bench-hard.json` (31 questions, disjoint). `cfg["question_set"]` is "full"
  or "hard"; both are asked against the same store.
* Scoring ("QS"): the authors' `evaluate_qa.py`. Each question is scored by
  calling the authors' own `run_atm` on that one question: `number` questions by
  their exact match after normalisation, `list_recall` questions by their Jaccard
  similarity over the listed items, `open_end` questions by their LLM judge. The
  judge prompt, the judge request (model `gpt-5-mini`, reasoning effort
  `minimal`, 600 output tokens), the response parsing and the retry rule (after
  3 failed attempts switch to `gpt-4o-mini`, give up after 10) are all the
  authors' code, executed unmodified from the pinned files. The model, the
  fallback model and the thresholds are read from their `EVALUATOR_CONFIG` and
  their argument parser, given the flags their `common_eval.sh` passes. The
  request goes to the OpenAI Responses API, as theirs does, with exactly the
  body their client builds; a refusal is recognised by their own code. A switch
  to the fallback model is never silent here: it is written to the question's
  trace and counted in the reported result.
* Aggregation: the authors' `summarize_atm`: mean score over all questions (the
  headline, QS) and per question type.
* Retrieval diagnostics: Recall@k and Joint@k by the authors'
  `comprehensive_eval.py` and `joint_accuracy.py`, over the item ids of the
  retrieved results. Recall@k is what their code computes: the fraction of a
  question's evidence items among the top k, averaged over questions.

One harness rule differs from the authors' script on purpose. Their judge loop
treats an HTTP error like an empty reply: three of them switch the judge model,
ten score the answer wrong. Here an HTTP failure (after the transport's own
retries) stops that question until the judge stage is resumed, so an outage can
neither change which model judged a question nor become a verdict.

What the memory system is given. The authors' memory-system baselines (A-Mem,
mem0, MemoryOS, HippoRAG2, MemPalace, SimpleMem) and their own ATM-RAG do not
see pixels. They ingest one text record per item, built from the precomputed
captions the authors distribute (`image_batch_results.json`,
`video_batch_results.json`; Qwen3-VL-2B-Instruct) and from `emails.json`, and
rendered by `format_media_text` / `format_email_text` in `memqa/retrieve/utils.py`.
This adapter calls those two functions, loaded from the pinned file, with the
authors' default field set (`cfg["memory_text"] = "sgm"`: ID, Type, Timestamp,
Location, Short Caption, Caption, OCR, Tags; emails: ID, Timestamp, Summary,
Detail), which is what the canonical run scripts of A-Mem, MemoryOS, MemPalace,
SimpleMem and ATM-RAG use. `"short_caption"` drops Caption, OCR and Tags, as the
canonical mem0 script does. Raw-media upload is not implemented; see
PROTOCOL.md beside this file.

What the protocol leaves free: the memory system, the answering model, and the
answer prompt. The question type is part of the question record but the authors'
baselines and agent harness do not show it to the answerer, so neither does this
adapter: there is one reader prompt for every question, and it never sees
`qtype`. `cfg["reader_prompt"]` is "ours" (the prompt in this file, used by the
reported runs), "neutral" (the same prompt without its sentence on how to write
a time of day; an analysis variant) or "authors" (the answer prompt of the
authors' baselines, loaded from the pinned file and used verbatim). Those
choices are in this file and in the run config, and are recorded in every trace.
"""

from __future__ import annotations

import argparse
import ast
import json
import re
import sys
import threading
import time
import types
import typing
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Optional

from protocol import official
from protocol.ledger import sha256_text
from protocol.types import Doc, JudgeOutcome, Question, Unit, call_to_judgecall

CODE = "atm_code"
DATA = "atm_data"
QUESTION_FILES = {"full": "data/atm-bench/atm-bench.json", "hard": "data/atm-bench/atm-bench-hard.json"}
EMAILS = "data/raw_memory/email/emails.json"
IMAGES = "data/processed_memory/image_batch_results.json"
VIDEOS = "data/processed_memory/video_batch_results.json"

EVAL = "memqa/utils/evaluator/evaluate_qa.py"
EVAL_CONFIG = "memqa/utils/evaluator/config.py"
NORMALIZER = "memqa/utils/evaluator/normalizer.py"
QTYPE_UTILS = "memqa/utils/evaluator/qtype_utils.py"
RETRIEVAL_EVAL = "memqa/utils/evaluator/evaluate_retrieval/comprehensive_eval.py"
JOINT_EVAL = "memqa/utils/evaluator/evaluate_retrieval/joint_accuracy.py"
RENDER = "memqa/retrieve/utils.py"
GLOBAL_CONFIG = "memqa/global_config.py"
PACKAGE_INIT = "memqa/__init__.py"
EVAL_SCRIPT = "scripts/QA_Agent/common_eval.sh"
AUTHORS_PROMPTS = "memqa/qa_agent_baselines/MMRag/config.py"  # PROMPTS: the answer prompt of the authors' baselines
EXECUTED = [EVAL, EVAL_CONFIG, NORMALIZER, QTYPE_UTILS, RETRIEVAL_EVAL, JOINT_EVAL, RENDER, GLOBAL_CONFIG, PACKAGE_INIT]
# Read for the protocol facts they fix; not executed, except that the PROMPTS constant of AUTHORS_PROMPTS
# is loaded (and used only when reader_prompt = "authors"). See pins.toml beside this file.
CITED = [
    EVAL_SCRIPT,
    "scripts/QA_Agent/MMRAG/run.sh", "scripts/QA_Agent/mem0/run.sh", "scripts/QA_Agent/A-Mem/run.sh",
    "scripts/QA_Agent/MemoryOS/run.sh", "scripts/QA_Agent/Mempalace/run.sh", "scripts/QA_Agent/SimpleMem/run.sh",
    "scripts/QA_Agent/HippoRag2/run.sh",
    AUTHORS_PROMPTS, "memqa/qa_agent_baselines/MMRag/mmrag_utils.py",
    "memqa/qa_agent_baselines/HippoRag2/data_adapter.py", "memqa/qa_agent_baselines/MemoryOS/memoryos_baseline.py",
    "memqa/qa_agent_baselines/Mempalace/data_adapter.py",
    "agent_systems/prompts/system_prompt.txt", "agent_systems/prepare_sandbox.py",
    "docs/metrics.md", "docs/reproducibility.md", "docs/baseline.md", "README.md",
]

UNIT_KEY = "archive"
READER_PROMPTS = ("ours", "neutral", "authors")

# How this corpus should be shown to the reader (defaults for the harness's context formatter; a run's
# [context] section can override them). Each retrieved entry is headed by the id and the time of its item.
CONTEXT_OPTIONS = {"id_field": "itemId", "date_label": "item time", "memory_title": "Memories",
                   "excerpt_title": "Item excerpts"}

# cfg["memory_text"] -> keyword arguments for the authors' MediaTextConfig. Emails use the
# authors' default EmailTextConfig in both. "short_caption" is the field set of the canonical
# mem0 script (scripts/QA_Agent/mem0/run.sh: --no-include-caption --no-include-ocr-text --no-include-tags).
MEMORY_TEXT = {
    "sgm": {},
    "short_caption": {"include_caption": False, "include_ocr_text": False, "include_tags": False},
}

# Describes the data to Supermemory's memory extraction (the documented per-namespace
# `supportingContext`). Written from the format of the corpus files alone; it contains
# nothing from any question or answer, and nothing motivated by the answer format.
SUPPORTING_CONTEXT = (
    "This namespace holds one person's personal archive from about four years: their photos, their videos and "
    "their emails. Each document is one item, written as a short text record. A photo or video record has the "
    "lines ID, Type (image or video), Timestamp (when it was taken), Location (where it was taken, as an address), "
    "Short Caption and Caption (what the photo or video shows), OCR (text visible in it) and Tags. An email record "
    "has the lines ID, Timestamp (when it was sent), Summary and Detail (date, subject and content). Captions and "
    "OCR were produced automatically by a vision model. The memories belong to the owner of the archive: a photo or "
    "video is something they saw or did at that time and place, and an email is one from their mailbox. Record what "
    "happened, when and where: events, trips, meals, purchases, bookings, appointments, deadlines, and the people, "
    "organisations and places involved. Keep exact names, places, dates and times, amounts and prices with their "
    "currency, quantities, and order, booking and reference numbers."
)

READER_SYSTEM = (
    "You are a personal assistant with long-term memory of one person's photos, videos and emails. You answer "
    "their question using only what your memory system retrieved from that archive."
)

READER_TEMPLATE = """Here is what your memory system retrieved from the user's personal archive of photos, videos \
and emails. Every item in the archive is a text record. A photo or video record has the fields ID, Type, Timestamp, \
Location, Short Caption, Caption, OCR (text read from the picture) and Tags. An email record has the fields ID, \
Timestamp, Summary and Detail. Captions and OCR were produced automatically and can contain mistakes. An item's ID \
looks like 20200101_120000 for a photo or video and like email202001010001 for an email. "Memories" are facts \
recorded from the items; "Item excerpts" are verbatim passages of the item records. Every entry is headed by the \
ID ("id") and the Timestamp ("item time") of the item it comes from: when the photo or video was taken or the email \
was sent. A memory can also show an event date: the date the memory system worked out for when the thing it \
describes happens (for example the day of a booking that an earlier email confirms). It is shown when it differs \
from the item time. To say when something happens, use the event date where one is shown; where none is shown, \
work it out from the item's own words and its item time. A memory marked "inferred" was deduced by the memory \
system, not stated outright. Indented lines under a memory are other memories the system linked to it: an earlier \
version it replaced, a later version that replaces it, or related detail. Where two versions of a fact differ, the \
one from the later item is the current state.

{context}

Question: {question}

Work through it step by step:
1. List the retrieved entries that bear on the question, each with its item ID and its time.
2. Reason over them. "I" and "my" in the question refer to the owner of the archive. If the question states \
today's date, resolve expressions such as "last week" or "yesterday" against that date. For a question that needs \
counting or adding up, go through every relevant item and show the arithmetic. If items give conflicting \
information, decide which one settles the question and say why.
3. Give the final answer on a last line starting with "Answer:". That line holds the answer and nothing else:
   - If the question asks you to find, recall, show or list photos, videos or emails, the answer is the IDs of \
those items only, exactly as shown with the entries, separated by commas, with no other text.
   - If the answer is an amount, a number, a date, a time or a duration, give only that value, with its currency \
symbol or unit. Write a date with the month name, for example "May 25, 2024". For a question about when something \
takes place, give the date and also the time of day if the item states one, copying the time exactly as the item \
writes it (do not convert between 12-hour and 24-hour forms).
   - Otherwise give a short phrase or sentence.
   - If the retrieved information does not contain what the question asks for, the answer is "Unknown"."""

# reader_prompt = "neutral": the same prompt without the sentence on how to write a time of day, which was written
# after looking at how reference answers write times.
_TIME_RULE = (" For a question about when something takes place, give the date and also the time of day if the item "
              "states one, copying the time exactly as the item writes it (do not convert between 12-hour and 24-hour "
              "forms).")
assert READER_TEMPLATE.count(_TIME_RULE) == 1
READER_TEMPLATE_NEUTRAL = READER_TEMPLATE.replace(_TIME_RULE, "")

# "Today is April 7, 2022." / "The current date is July 18, 2023." at the start of some questions.
STATED_TODAY = re.compile(
    r"\b(?:today is|the current date is)\s+([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b", re.IGNORECASE)
MONTH_NUMBERS = {name: i for i, name in enumerate(
    ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november",
     "december"], 1)}
MONTH_NUMBERS.update({name[:3]: i for name, i in list(MONTH_NUMBERS.items())})  # "Feb 9, 2023"
MONTH_NUMBERS["sept"] = 9


def stated_today(question: str) -> str | None:
    """The date a question says it is asked on, as YYYY-MM-DD, or None. Read from the question text only."""
    m = STATED_TODAY.search(question)
    if not m or m.group(1).lower() not in MONTH_NUMBERS:
        return None
    try:
        return date(int(m.group(3)), MONTH_NUMBERS[m.group(1).lower()], int(m.group(2))).isoformat()
    except ValueError:
        return None


ANSWER_MARKER = re.compile(r"^[ \t>*_#-]*answer[ \t*_]*:[ \t*_]*", re.IGNORECASE | re.MULTILINE)
ITEM_TIME = re.compile(r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}([+-]\d{2}:\d{2})?")


def parse_item_time(value: str) -> datetime:
    """'2022-07-03 21:07:45' (emails, photos: no zone) or '2022-05-02 16:28:54+00:00' (videos) -> naive datetime.

    A value with an offset is converted to UTC; a value without one is taken as written. This is the rule the
    authors' MemoryOS and SimpleMem baselines use to put the three sources on one time line.
    """
    if not isinstance(value, str) or not ITEM_TIME.fullmatch(value.strip()):
        raise ValueError(f"unexpected ATM-Bench timestamp format: {value!r}")
    parsed = datetime.fromisoformat(value.strip())
    if parsed.tzinfo is not None:
        parsed = parsed.astimezone(UTC).replace(tzinfo=None)
    return parsed


def document_id(item_id: str) -> str:
    """The corpus item id, with any character outside [A-Za-z0-9_-] replaced by '-'.

    Item ids are the file names of the photos and videos (`20220703_210745`) and the ids in emails.json
    (`email202201010001`). 23 photo file names end in a suffix such as `(0)`; only those are changed, and none
    of them is evidence for any question. The exact item id is always in the document text and in `itemId`.
    """
    return re.sub(r"[^A-Za-z0-9_-]", "-", item_id)


def extract_final_answer(answer_text: str) -> str:
    """The text after the last line-initial "Answer:" marker; the whole response if there is none."""
    text = answer_text.strip()
    matches = list(ANSWER_MARKER.finditer(text))
    if matches:
        final = text[matches[-1].end():].strip().strip("*`").strip()
        if final:
            return final
    return text


def result_item_id(result: dict) -> str | None:
    """Item id of one search result, from the metadata this harness attached to the document at ingestion."""
    document = ((result.get("included") or {}).get("document") or {})
    for meta in (result.get("metadata"), document.get("metadata")):
        if isinstance(meta, dict) and meta.get("itemId"):
            return str(meta["itemId"])
    return None


def retrieved_item_ids(results: list[dict]) -> tuple[list[str], int]:
    """Ranked, de-duplicated item ids of a result list, and the number of results with no recoverable id.

    Several results can come from one item, so ids are de-duplicated keeping the first (highest) rank, as the
    authors do for chunk-level hits (Mempalace/data_adapter.py, search_results_to_item_ids).
    """
    ordered: list[str] = []
    seen: set[str] = set()
    unknown = 0
    for result in results:
        item_id = result_item_id(result)
        if item_id is None:
            unknown += 1
        elif item_id not in seen:
            seen.add(item_id)
            ordered.append(item_id)
    return ordered, unknown


def _top_level_names(path: str) -> list[str]:
    """Every function, class and constant a pinned file defines at top level (imports are not included)."""
    tree = ast.parse(official.local_path(CODE, path).read_text(encoding="utf-8"))
    names: list[str] = []
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.ClassDef)):
            names.append(node.name)
        elif isinstance(node, ast.Assign):
            names.extend(t.id for t in node.targets if isinstance(t, ast.Name))
    return names


def _quiet(*args: Any, **kwargs: Any) -> None:
    """Stands in for print() inside the authors' functions, which report progress on stdout."""


def _no_progress(iterable: Any = None, **kwargs: Any) -> Any:
    """Stands in for tqdm() inside the authors' functions."""
    return iterable


class _NeverRaised(Exception):
    """Stands in for requests.HTTPError, which the authors' retry loop tests for. This harness does not use requests."""


class _FixedArgv(argparse.ArgumentParser):
    """An ArgumentParser that parses a given list instead of this process's command line."""

    argv: list[str] = []

    def parse_args(self, args=None, namespace=None):
        return super().parse_args(list(self.argv) if args is None else args, namespace)


def _official_cli_args(path: str, argv: list[str], inject: dict | None = None) -> argparse.Namespace:
    """Run the authors' own parse_args() of a pinned script on `argv`, to obtain its defaults."""
    parser = type("_Parser", (_FixedArgv,), {"argv": argv})
    stand_in = types.SimpleNamespace(ArgumentParser=parser, Namespace=argparse.Namespace)
    syms = official.load_symbols(CODE, path, ["parse_args"], inject={"argparse": stand_in, **(inject or {})})
    return syms["parse_args"]()


class _JudgeState:
    """What one judge() call collects while the authors' loop runs."""

    def __init__(self, chat):
        self.chat = chat
        self.calls: list = []
        self.error: BaseException | None = None


class AtmBench:
    name = "atm_bench"

    def __init__(self, cfg: dict, data_dir: Path):
        self.cfg = cfg
        self.question_set = cfg.get("question_set", "full")
        if self.question_set not in QUESTION_FILES:
            raise ValueError(f"[benchmark].question_set must be one of {sorted(QUESTION_FILES)}, got {self.question_set!r}")
        self.memory_text = cfg.get("memory_text", "sgm")
        if self.memory_text not in MEMORY_TEXT:
            raise ValueError(f"[benchmark].memory_text must be one of {sorted(MEMORY_TEXT)}, got {self.memory_text!r}")
        self.reader_prompt = cfg.get("reader_prompt", "ours")
        if self.reader_prompt not in READER_PROMPTS:
            raise ValueError(f"[benchmark].reader_prompt must be one of {list(READER_PROMPTS)}, got {self.reader_prompt!r}")
        self.max_items = cfg.get("max_items")
        self._judge_override = cfg.get("judge_model_override")
        for path in EXECUTED + CITED:
            official.ensure(CODE, path)
        self.questions_path = official.ensure(DATA, QUESTION_FILES[self.question_set])
        self._corpus_paths = {name: official.ensure(DATA, path) for name, path in
                              (("email", EMAILS), ("image", IMAGES), ("video", VIDEOS))}
        self._tls = threading.local()
        self._loaded: tuple[list[Unit], list[Question]] | None = None
        self._load_official()

    # ------------------------------------------------------- official code
    def _load_official(self) -> None:
        # The names the authors' files import from `typing`, given to them as the same objects
        typing_names = {"Any": Any, "Dict": typing.Dict, "Iterable": typing.Iterable, "List": typing.List,  # noqa: UP006
                        "Optional": Optional, "Tuple": typing.Tuple}  # noqa: UP006

        # How the authors render one memory item as text.
        render = official.load_symbols(
            CODE, RENDER, ["MediaTextConfig", "EmailTextConfig", "format_media_text", "format_email_text"],
            inject={"dataclass": dataclass, **typing_names})
        self._format_media, self._format_email = render["format_media_text"], render["format_email_text"]
        self.media_text_config = render["MediaTextConfig"](**MEMORY_TEXT[self.memory_text])
        self.email_text_config = render["EmailTextConfig"]()
        # The answer prompt shared by the authors' baselines (a constant; used when reader_prompt = "authors").
        self.authors_prompts = official.load_symbols(CODE, AUTHORS_PROMPTS, ["PROMPTS"])["PROMPTS"]

        # Judge configuration. The two key-reading helpers of global_config.py are replaced by
        # functions returning "", so loading the constants reads no environment variable or key file.
        base = official.load_symbols(CODE, GLOBAL_CONFIG, ["OPENAI_CONFIG", "VLLM_TEXT_CONFIG"],
                                     inject={"get_openai_api_key": lambda: "", "get_vllm_api_key": lambda: ""})
        conf = official.load_symbols(
            CODE, EVAL_CONFIG, ["ABSTENTION_PHRASES", "LLM_JUDGE_PROMPT", "EVALUATOR_CONFIG"],
            inject={"GLOBAL_OPENAI_CONFIG": base["OPENAI_CONFIG"], "VLLM_TEXT_CONFIG": base["VLLM_TEXT_CONFIG"],
                    "DEFAULT_OUTPUT_DIR": "", "DEFAULT_GROUND_TRUTH": "", "DEFAULT_PREDICTIONS": ""})
        self.judge_prompt_template = conf["LLM_JUDGE_PROMPT"]

        # Answer normalisation and question-type helpers: both files hold definitions only and are loaded whole.
        norm = official.load_symbols(
            CODE, NORMALIZER, _top_level_names(NORMALIZER),
            inject={"re": re, "dataclass": dataclass, "date": date, "timedelta": timedelta, "Decimal": Decimal,
                    "InvalidOperation": InvalidOperation, "ABSTENTION_PHRASES": conf["ABSTENTION_PHRASES"], **typing_names})
        qtypes = official.load_symbols(CODE, QTYPE_UTILS, _top_level_names(QTYPE_UTILS),
                                       inject={"re": re, **norm, **typing_names})
        self.qtypes = [qtypes["QTYPE_NUMBER"], qtypes["QTYPE_LIST"], qtypes["QTYPE_OPEN"]]

        # The command the authors' baseline scripts run for evaluation (common_eval.sh), reduced to
        # the flags that affect scoring; then their own argument parser and judge-config builder.
        script = official.local_path(CODE, EVAL_SCRIPT).read_text(encoding="utf-8")
        model = re.search(r'^JUDGE_MODEL_GPT="\$\{JUDGE_MODEL_GPT:-([\w.-]+)\}"', script, re.MULTILINE)
        effort = re.search(r"--judge-reasoning-effort (\w+)", script)
        k_values = re.search(r'^RETRIEVAL_K_VALUES="\$\{RETRIEVAL_K_VALUES:-([\d,]+)\}"', script, re.MULTILINE)
        if not (model and effort and k_values and "--judge-provider openai" in script and "--metrics em atm" in script):
            raise official.PinError(f"{EVAL_SCRIPT} no longer contains the evaluation flags this adapter reads")
        self.official_judge_model = model.group(1)
        self.official_eval_argv = ["--metrics", "em", "atm", "--judge-provider", "openai", "--judge-model",
                                   self.official_judge_model, "--judge-reasoning-effort", effort.group(1)]
        self.retrieval_k_values = [int(k) for k in k_values.group(1).split(",")]
        args = _official_cli_args(EVAL, self.official_eval_argv, {"EVALUATOR_CONFIG": conf["EVALUATOR_CONFIG"]})
        build = official.load_symbols(CODE, EVAL, ["build_judge_config"],
                                      inject={"EVALUATOR_CONFIG": conf["EVALUATOR_CONFIG"], "argparse": argparse, **typing_names})
        self.judge_config = build["build_judge_config"](args)
        self.judge_provider = args.judge_provider
        self.judge_max_retries = args.judge_max_retries
        if self._judge_override:
            self.judge_config["model"] = self._judge_override
        joint_args = _official_cli_args(JOINT_EVAL, ["--retrieval-details", "-", "--atm-details", "-"])
        self.joint_k_values = [int(k) for k in joint_args.k_values.split(",")]

        # The authors' judge client. Its request construction and its handling of the response (text,
        # empty reply, refusal) run as written; only the OpenAI SDK object it would call is replaced by
        # one that sends the same request body through this harness's recorded Responses API call.
        quiet = {"print": _quiet, "sys": sys, "json": json, "requests": types.SimpleNamespace(HTTPError=_NeverRaised)}
        client = official.load_symbols(
            CODE, EVAL, ["JudgeResponseError", "OpenAIEmptyResponseError", "OpenAIRefusalError", "_coerce_openai_obj",
                         "_extract_openai_response_text_and_refusal", "EvaluatorLLM"],
            inject={**quiet, **typing_names})
        adapter = self

        class HarnessJudgeLLM(client["EvaluatorLLM"]):  # type: ignore[misc, valid-type]
            def __init__(self, provider: str, config: dict):
                self.provider, self.config = provider, config
                self.openai_client = types.SimpleNamespace(responses=types.SimpleNamespace(create=adapter._responses_create))

        self._judge_llm = HarnessJudgeLLM
        evaluator = official.load_symbols(
            CODE, EVAL,
            ["_RE_MEDIA_ID", "_RE_EMAIL_ID", "_extract_list_ids_from_text", "load_json", "load_existing_results",
             "write_json_list", "write_incremental_result", "safe_filename", "date_component_match", "date_token_match",
             "dates_match", "tokens_match", "_deterministic_accuracy_core", "_prediction_list_items", "_list_jaccard_core",
             "build_judge_prompt", "parse_judge_response", "run_llm_judge", "normalize_qtype_value", "merge_atm_row",
             "_coerce_accuracy", "summarize_atm", "run_atm"],
            inject={**norm, **qtypes, **quiet, **typing_names, "re": re, "time": time, "threading": threading,
                    "Counter": Counter, "ThreadPoolExecutor": ThreadPoolExecutor, "as_completed": as_completed,
                    "Path": Path, "tqdm": _no_progress, "LLM_JUDGE_PROMPT": conf["LLM_JUDGE_PROMPT"],
                    "EvaluatorLLM": HarnessJudgeLLM, "JudgeResponseError": client["JudgeResponseError"]})
        self._run_atm = evaluator["run_atm"]
        self._summarize_atm = evaluator["summarize_atm"]
        self._coerce_accuracy = evaluator["_coerce_accuracy"]
        self._safe_filename = evaluator["safe_filename"]
        self.official = evaluator  # the loaded functions, for tests and for reviewers

        self._recall_metrics = official.load_symbols(CODE, RETRIEVAL_EVAL, ["compute_metrics"],
                                                     inject=typing_names)["compute_metrics"]
        self._joint_metrics = official.load_symbols(CODE, JOINT_EVAL, ["compute_joint_accuracy"],
                                                    inject=typing_names)["compute_joint_accuracy"]

    def judge_request(self, model: str | None = None, prompt: str = "") -> dict:
        """The request the authors' judge client builds for `model` (default: the judge model), as their code
        would pass it to `OpenAI().responses.create`. Nothing is sent."""
        captured: dict = {}

        def capture(**kwargs: Any):
            captured.update(kwargs)
            return types.SimpleNamespace(output_text="{}", output=[])

        llm = self._judge_llm(self.judge_provider, {**self.judge_config, "model": model or self.judge_config["model"]})
        llm.openai_client = types.SimpleNamespace(responses=types.SimpleNamespace(create=capture))
        llm.chat([{"role": "user", "content": prompt}])
        return captured

    def _responses_create(self, **kwargs: Any):
        """Stands where the authors' client calls `OpenAI().responses.create(**kwargs)`: the same body is sent to
        the Responses API through the harness's recorded judge call, and the reply is handed back in the two
        attributes their code reads (`output_text`, as the SDK aggregates it, and the raw `output` items, where
        their code looks for a refusal)."""
        state: _JudgeState = self._tls.state
        if state.error is not None:
            # An infrastructure failure is not an answer. The authors' loop would go on to its next
            # attempt (and, after three, to the fallback model); here nothing more is sent and judge() re-raises.
            raise state.error
        try:
            res = state.chat(api="responses", body=dict(kwargs), tags={"judge_attempt": len(state.calls) + 1})
        except Exception as exc:
            state.error = exc
            raise
        state.calls.append(call_to_judgecall(res))
        output = (getattr(res, "raw", None) or {}).get("output")
        return types.SimpleNamespace(output_text=res.text, output=output if isinstance(output, list) else [])

    # ---------------------------------------------------------- provenance
    def provenance(self) -> dict:
        primary = self.judge_request(self.official_judge_model)
        fallback = self.judge_request(self.judge_config["fallback_model"])
        system_prompt, user_template = self._reader_prompts()
        return {
            "paper": "arXiv:2603.01990",
            "dataset": official.provenance(DATA, [QUESTION_FILES["full"], QUESTION_FILES["hard"], EMAILS, IMAGES, VIDEOS]),
            "official_evaluation": official.provenance(CODE, EXECUTED),
            "official_references_read_not_executed": official.provenance(CODE, CITED),
            "question_set": self.question_set,
            "official_protocol": {
                "metric": "QS: number = exact match after normalisation, list_recall = Jaccard, open_end = LLM judge",
                "scoring": "run_atm() from the pinned evaluate_qa.py, called unmodified on one question at a time",
                "aggregation": "summarize_atm() from the pinned evaluate_qa.py: mean over all questions, and per question type",
                "evaluation_command_flags": self.official_eval_argv,
                "judge_model": self.official_judge_model,
                "judge_fallback_model": self.judge_config["fallback_model"],
                "judge_fallback_after_failed_attempts": self.judge_config["fallback_after_retries"],
                "judge_max_attempts": self.judge_max_retries,
                "judge_prompt": "build_judge_prompt() with LLM_JUDGE_PROMPT from the pinned config.py",
                "judge_prompt_sha256": sha256_text(self.judge_prompt_template),
                "judge_api": "OpenAI Responses API; the body sent is exactly what the authors' client passes to "
                             "responses.create",
                "judge_request_built_by_official_code": {k: v for k, v in primary.items() if k != "input"},
                "judge_fallback_request_built_by_official_code": {k: v for k, v in fallback.items() if k != "input"},
                "label_rule": "parse_judge_response(); correct when str(accuracy).lower() == 'true'",
                "retrieval_metrics": "compute_metrics() and compute_joint_accuracy() from the pinned evaluate_retrieval scripts",
            },
            "harness_rules": {
                "judge_http_failure": "A judge call that fails at HTTP level (after the transport's retries) stops that "
                                      "question until the judge stage is resumed. The authors' loop would count it as a "
                                      "failed attempt (fallback model after 3, answer scored wrong after 10). Deliberate: "
                                      "an outage must not change which model judged a question, or become a verdict.",
                "judge_empty_reply_or_refusal": "handled by the authors' loop as written (retry; fallback model after 3 "
                                                "empty replies or at once on a refusal); recorded per question and "
                                                "counted in results.judge",
                "judge_pacing": "the authors' 10 s pause between judge calls is not applied; the harness rate limiter paces calls",
            },
            "memory_text": {
                "mode": self.memory_text,
                "rendered_by": "format_media_text() / format_email_text() from the pinned memqa/retrieve/utils.py",
                "media_fields": {k: getattr(self.media_text_config, k)
                                 for k in self.media_text_config.__dataclass_fields__},
                "email_fields": {k: getattr(self.email_text_config, k)
                                 for k in self.email_text_config.__dataclass_fields__},
                "captions": "the authors' precomputed image_batch_results.json and video_batch_results.json (Qwen3-VL-2B-Instruct)",
            },
            "free_choices": {
                "reader_prompt": self.reader_prompt,
                "reader_prompt_source": ("this adapter" if self.reader_prompt != "authors" else
                                         f"PROMPTS['SYSTEM'] and PROMPTS['USER_TEXT'] of the pinned {AUTHORS_PROMPTS}, verbatim; "
                                         "the retrieved context stands where the authors put their evidence text"),
                "reader_system_prompt": system_prompt,
                "reader_prompt_template": user_template,
                "reader_prompt_sha256": sha256_text(system_prompt + "\n" + user_template),
                "reader_sees_question_type": False,
                "hypothesis": ("text after the last line-initial 'Answer:' in the reader's response"
                               if self.reader_prompt != "authors" else "the reader's whole response, stripped"),
                "context_options": dict(CONTEXT_OPTIONS),
                "supporting_context": SUPPORTING_CONTEXT,
                "namespaces": "one, for the whole archive; identical for question_set full and hard",
                "document_id": "corpus item id, characters outside [A-Za-z0-9_-] replaced by '-'",
                "document_order": "oldest first by item timestamp",
                "document_date": "item timestamp; values without a zone (emails, photos) are sent as written with a Z suffix",
            },
        }

    def deviations(self) -> list[str]:
        out = []
        if self._judge_override:
            out.append(f"Judge model overridden to {self._judge_override}; the official judge is {self.official_judge_model}.")
        if self.max_items is not None:
            out.append(f"PARTIAL CORPUS: only the {self.max_items} oldest items were ingested (benchmark.max_items, "
                       "a test setting); the score is not a benchmark result.")
        return out

    # ---------------------------------------------------------------- data
    def _read(self, path: Path) -> Any:
        return json.loads(path.read_text(encoding="utf-8"))

    def corpus(self) -> list[Doc]:
        """One Doc per memory item, oldest first. Reads the corpus files only; never the question files."""
        rows: list[tuple[datetime, int, Doc]] = []

        def add(item_id: str, kind: str, timestamp: str, text: str) -> None:
            when = parse_item_time(timestamp)
            iso = when.strftime("%Y-%m-%dT%H:%M:%SZ")
            # `sessionDate` / `sessionDateISO` are the keys this harness's context formatter reads for the time
            # shown with a result and for chronological ordering. Here they hold the item's own timestamp.
            rows.append((when, len(rows), Doc(
                id=document_id(item_id), content=text, date=iso,
                metadata={"itemId": item_id, "itemType": kind, "sessionDate": timestamp, "sessionDateISO": iso},
            )))

        # Same order as the authors' build_retrieval_items: emails, images, videos, each in file order.
        for entry in self._read(self._corpus_paths["email"]):
            add(str(entry["id"]), "email", entry["timestamp"], self._format_email(entry, self.email_text_config))
        for kind, key in (("image", "image_path"), ("video", "video_path")):
            for entry in self._read(self._corpus_paths[kind]):
                item_id = Path(str(entry[key])).stem  # the authors' rule: the id is the file name without extension
                add(item_id, kind, entry["timestamp"], self._format_media(entry, item_id, kind, self.media_text_config))
        rows.sort(key=lambda row: (row[0], row[1]))  # oldest first; ties keep the authors' order
        docs = [doc for _, _, doc in rows]
        for label, values in (("item", [d.metadata["itemId"] for d in docs]), ("document", [d.id for d in docs])):
            if len(set(values)) != len(values):
                raise ValueError(f"duplicate {label} ids in the ATM-Bench corpus")
        if self.max_items is not None:
            docs = docs[: self.max_items]
        return docs

    def load(self) -> tuple[list[Unit], list[Question]]:
        if self._loaded is None:
            unit = Unit(key=UNIT_KEY, docs=self.corpus(), supporting_context=SUPPORTING_CONTEXT)
            questions = [
                Question(qid=str(entry["id"]), unit=UNIT_KEY, text=entry["question"], gold=entry["answer"],
                         qtype=entry["qtype"],
                         meta={"question_set": self.question_set, "evidence_ids": list(entry["evidence_ids"])})
                for entry in self._read(self.questions_path)
            ]
            unknown = {q.qtype for q in questions} - set(self.qtypes)
            if unknown:
                raise ValueError(f"unexpected ATM-Bench question types: {sorted(unknown)}")
            self._loaded = ([unit], questions)
        units, questions = self._loaded
        return list(units), list(questions)

    # -------------------------------------------------------------- reader
    def search_query(self, q: Question) -> str:
        return q.text

    def reference_date(self, q: Question) -> str | None:
        """Used only when a run opts into the reference-date header: the date the question itself states
        ("Today is April 7, 2022."). Questions that state none fall back to the latest item in the archive."""
        return stated_today(q.text)

    def context_options(self) -> dict:
        return dict(CONTEXT_OPTIONS)

    def _reader_prompts(self) -> tuple[str, str]:
        """(system prompt, user template) of the selected reader prompt."""
        if self.reader_prompt == "authors":
            return self.authors_prompts["SYSTEM"], self.authors_prompts["USER_TEXT"]
        return READER_SYSTEM, (READER_TEMPLATE_NEUTRAL if self.reader_prompt == "neutral" else READER_TEMPLATE)

    def answer_request(self, q: Question, context: str, profile: str | None) -> dict:
        # Only the question text is used: not the question type, the gold answer or anything in q.meta.
        if profile:
            context = f"## User profile\n{profile}\n\n{context}"
        system, template = self._reader_prompts()
        if self.reader_prompt == "authors":
            prompt = template.format(question=q.text, evidence=context)
        else:
            prompt = template.format(context=context, question=q.text)
        return {
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": prompt}],
            "params": {"temperature": 0, "max_tokens": 1000},
        }

    def hypothesis(self, q: Question, answer_text: str) -> str:
        if self.reader_prompt == "authors":  # their answerer is told to respond with only the answer
            return answer_text.strip()
        # The official scorers compare the answer string itself, so the reader's working is dropped and its
        # final answer line is scored.
        return extract_final_answer(answer_text)

    # --------------------------------------------------------------- judge
    def judge(self, q: Question, hypothesis: str, chat) -> JudgeOutcome:
        state = _JudgeState(chat)
        self._tls.state = state
        qa = {"id": q.qid, "question": q.text, "answer": q.gold, "qtype": q.qtype}
        try:
            # request_delay is the authors' pause between judge calls (10 s by default); pacing is the harness's job.
            rows, _ = self._run_atm([qa], {q.qid: hypothesis}, provider=self.judge_provider, config=dict(self.judge_config),
                                    max_workers=1, request_delay=0.0, output_path=None, llm_cache_path=None,
                                    max_retries=self.judge_max_retries)
        finally:
            self._tls.state = None
        if state.error is not None:
            raise state.error
        row = rows[0]
        failed = bool(row.get("failed"))
        detail = {
            "metric": row["metric"],
            # The authors' result row for this question, minus the fields the trace already holds.
            "official_row": {k: v for k, v in row.items() if k not in ("question", "ground_truth", "prediction")},
        }
        if row["metric"] == "llm":
            detail.update({
                "judge_model_requested": self.judge_config["model"],
                "judge_model_used": row.get("judge_model"),
                "judge_attempts": len(state.calls),
                "judge_fallback_model_used": bool(row.get("fallback_model_used")),
                "judge_fallback_trigger": row.get("fallback_trigger"),
                "judge_parse_fallback": bool(row.get("parse_fallback")),
                "judge_failed": failed,
            })
        return JudgeOutcome(score=float(self._coerce_accuracy(row["accuracy"])),
                            label="judge_failed" if failed else row["accuracy"], detail=detail, calls=state.calls)

    def row_extras(self, trace: dict) -> dict:
        """What `aggregate` needs from a trace beyond the judge outcome: the item ids search returned, in rank
        order. Built the same way when scoring and when verifying."""
        search = trace.get("search") or {}
        ids, missing = retrieved_item_ids((search.get("response") or {}).get("results") or [])
        return {"retrieved_item_ids": ids, "n_results_without_item_id": missing,
                "search_limit": (search.get("request") or {}).get("limit")}

    def aggregate(self, rows: list[dict]) -> dict:
        summary = self._summarize_atm([{"qtype": r["qtype"], "accuracy": r["score"]} for r in rows])
        details = [r.get("detail") or {} for r in rows]
        judged = [d for d in details if d.get("metric") == "llm"]
        return {
            "question_set": self.question_set,
            "qs": summary["accuracy"],
            "n": summary["count"],
            "score_sum": summary["correct"],
            "by_question_type": summary["by_qtype"],
            # Never silent: how often the judge left its primary path.
            "judge": {
                "n_llm_judged": len(judged),
                "n_fallback_model_used": sum(bool(d.get("judge_fallback_model_used")) for d in judged),
                "n_more_than_one_attempt": sum(d.get("judge_attempts", 1) > 1 for d in judged),
                "n_response_parsed_by_fallback_rule": sum(bool(d.get("judge_parse_fallback")) for d in judged),
                "n_failed_scored_zero": sum(bool(d.get("judge_failed")) for d in judged),
            },
            "retrieval": self.retrieval(rows),
            "headline": "qs",
        }

    @staticmethod
    def retrieval_details(rows: list[dict]) -> list[dict]:
        """Rows in the format of the authors' retrieval_recall_details.json. Evidence ids come from Question.meta,
        which stays on this machine: it is not part of the search query, the reader prompt or any document."""
        return [{"id": r["qid"], "gt_evidence_ids": list((r.get("meta") or {}).get("evidence_ids") or []),
                 "retrieval_ids": list(r["retrieved_item_ids"])} for r in rows]

    def retrieval(self, rows: list[dict]) -> dict | None:
        """Recall@k and Joint@k exactly as the authors' scripts compute them, for k up to the search depth.
        None when the rows carry no search results (rows built without `row_extras`)."""
        if not rows or any("retrieved_item_ids" not in r for r in rows):
            return None
        details = self.retrieval_details(rows)
        depths = [len(d["retrieval_ids"]) for d in details]
        limits = {r.get("search_limit") for r in rows}
        limit = next(iter(limits)) if len(limits) == 1 else None
        depth = limit if isinstance(limit, int) else max(depths)
        recall_k = [k for k in self.retrieval_k_values if k <= depth]
        joint_k = [k for k in self.joint_k_values if k <= depth]
        scores = {r["qid"]: {"accuracy": r["score"]} for r in rows}
        return {
            "search_limit": limit,
            "max_rank_reported": depth,
            "unit_of_retrieval": "distinct corpus items among the returned results, in rank order",
            "mean_distinct_items_retrieved": sum(depths) / len(depths),
            "n_results_without_item_id": sum(r.get("n_results_without_item_id", 0) for r in rows),
            "recall": {"k_values": recall_k, **self._recall_metrics(details, recall_k)},
            "joint": {"k_values": joint_k, **self._joint_metrics(details, scores, joint_k)},
            "definitions": {
                "recall@k": "as the authors' code computes it (comprehensive_eval.compute_metrics): for each question, "
                            "the fraction of its evidence items among the top k retrieved items; then the mean over "
                            "questions. Not a hit rate.",
                "recall@gt": "the same with k = the number of evidence items of the question",
                "hit@1": "share of questions whose first retrieved item is evidence",
                "joint_partial@k": "as the authors' code computes it (joint_accuracy.compute_joint_accuracy): mean over "
                                   "questions of [score > 0] x recall@k; any non-zero score counts as correct",
                "joint_strict@k": "the same function: share of questions with score > 0 and every evidence item in the top k",
            },
        }

    def export_official(self, run_dir: Path, traces: list[dict]) -> dict:
        """Write the run in the authors' own file formats so their scripts can re-check it.

        `official/predictions.jsonl` is the input format of evaluate_qa.py. `official/eval/llm_judge_<model>.json`
        is that script's own cache of judge verdicts; with it in place the script recomputes every `number` and
        `list_recall` score and the aggregate without calling a model. Delete it to have their script judge again.
        `official/retrieval_recall_details.json` is the input format of their two retrieval scripts
        (comprehensive_eval.py, joint_accuracy.py), whose metrics are already in the run's results.
        """
        run_dir = Path(run_dir)
        out = run_dir / "official"
        eval_dir = out / "eval"
        eval_dir.mkdir(parents=True, exist_ok=True)
        tag = self._safe_filename(str(self.judge_config["model"]))
        predictions, cache = out / "predictions.jsonl", eval_dir / f"llm_judge_{tag}.json"
        retrieval = out / "retrieval_recall_details.json"
        with open(predictions, "w", encoding="utf-8") as fh:
            for t in traces:
                fh.write(json.dumps({"id": t["qid"], "answer": t["hypothesis"]}, ensure_ascii=False) + "\n")
        verdicts = []
        for t in traces:
            if t["qtype"] != self.qtypes[2]:
                continue
            row = dict((t["judge"].get("detail") or {}).get("official_row") or {})
            if row.pop("failed", None) or "accuracy" not in row:
                # No verdict exists (the search failed, or every judge attempt came back empty). The harness
                # scored 0. A row marked "failed" would make the authors' script call the judge again.
                row["harness_note"] = f"no judge verdict ({t['judge']['label']}); scored 0 by the harness"
            verdicts.append({"id": t["qid"], "question": t["question"], "ground_truth": t["gold"],
                             "prediction": t["hypothesis"], "qtype": t["qtype"], "accuracy": False, **row})
        cache.write_text(json.dumps(verdicts, ensure_ascii=False, indent=2), encoding="utf-8")
        details = [{"id": t["qid"], "question": t["question"],
                    "gt_evidence_ids": list((t.get("meta") or {}).get("evidence_ids") or []),
                    "retrieval_ids": self.row_extras(t)["retrieved_item_ids"]} for t in traces]
        retrieval.write_text(json.dumps(details, ensure_ascii=False, indent=2), encoding="utf-8")

        official_questions = self._read(self.questions_path)
        asked = {t["qid"] for t in traces}
        ground_truth = self.questions_path
        files = [predictions, cache, retrieval]
        if asked != {str(e["id"]) for e in official_questions}:  # a subset run: the authors' script scores every entry it is given
            ground_truth = out / "ground_truth_subset.json"
            ground_truth.write_text(json.dumps([e for e in official_questions if str(e["id"]) in asked],
                                               ensure_ascii=False, indent=2), encoding="utf-8")
            files.append(ground_truth)
        root = official.local_path(CODE, PACKAGE_INIT).parent.parent
        script = official.local_path(CODE, EVAL)
        quoted = official.shell_path
        command = (f"PYTHONPATH={quoted(root)} python {quoted(script)} --ground-truth {quoted(ground_truth)} "
                   f"--predictions {quoted(predictions)} "
                   f"--output-dir {quoted(eval_dir)} --metrics atm --judge-provider {self.judge_provider} "
                   f"--judge-model {self.judge_config['model']} --judge-reasoning-effort {self.judge_config['reasoning_effort']}")
        return {
            "files": [str(f.relative_to(run_dir)) for f in files],
            "recheck": command,
            "recheck_output": str((eval_dir / f"atm_{tag}_summary.json").relative_to(run_dir)),
            "recheck_note": "Needs the authors' requirements (requests, tqdm). Uses the recorded judge verdicts and "
                            f"calls no model; delete {cache.relative_to(run_dir)} first to have the authors' script "
                            "judge the open_end answers again (needs OPENAI_API_KEY).",
        }
