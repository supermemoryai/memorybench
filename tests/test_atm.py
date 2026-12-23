"""ATM-Bench adapter: data handling, parity with the authors' scorers, judge and aggregation, offline end to end.

Needs the pinned files (`protocol fetch`); skipped if they are absent. No network or paid calls. The authors'
own evaluator is run unmodified in `python -I` subprocesses on files this adapter exports.
"""

from __future__ import annotations

import json
import os
import random
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

import pytest

from protocol import official
from protocol.fakes import FAKE_ENV, FakeLLM, FakeSupermemory, fake_config, fake_http
from protocol.llm import extract_text
from protocol.pipeline import Run, trace_to_row
from protocol.types import Question
from protocol.verify import verify_run

try:
    from benchmarks.atmbench import adapter as atm_module
    for _path in atm_module.EXECUTED + atm_module.CITED:
        official.ensure("atm_code", _path, download=False)
    for _path in [*atm_module.QUESTION_FILES.values(), atm_module.EMAILS, atm_module.IMAGES, atm_module.VIDEOS]:
        official.ensure("atm_data", _path, download=False)
except official.PinError:
    pytest.skip("pinned ATM-Bench files not fetched", allow_module_level=True)

from benchmarks.atmbench.adapter import (
    READER_TEMPLATE,
    SUPPORTING_CONTEXT,
    AtmBench,
    extract_final_answer,
    retrieved_item_ids,
)
from protocol.context import format_context

JUDGE_TRUE = '{"explanation": "matches", "accuracy": "true"}'
JUDGE_FALSE = '{"explanation": "does not match", "accuracy": "false"}'

# Runs one of the authors' scripts as `__main__` with the pinned package root importable (`-I` leaves the
# script's directory and the working directory off sys.path).
DRIVER = """
import runpy, sys
root, script = sys.argv[1], sys.argv[2]
sys.path.insert(0, root)
sys.argv = [script] + sys.argv[3:]
runpy.run_path(script, run_name="__main__")
"""


def pinned_text(path: str) -> str:
    return official.local_path("atm_code", path).read_text(encoding="utf-8")


def pinned_json(path: str):
    return json.loads(official.local_path("atm_data", path).read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def bench():
    return AtmBench({}, None)


@pytest.fixture(scope="module")
def hard():
    return AtmBench({"question_set": "hard"}, None)


@pytest.fixture(scope="module")
def loaded(bench):
    return bench.load()


@pytest.fixture(scope="module")
def upstream(tmp_path_factory):
    """A copy of the pinned package files, so that what the authors' code writes on import stays out of the cache."""
    root = tmp_path_factory.mktemp("atm_upstream")
    for path in atm_module.EXECUTED:
        dest = root / path
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(official.local_path("atm_code", path), dest)
    return root


def run_official(upstream: Path, script: str, *args: str) -> subprocess.CompletedProcess:
    env = {"PATH": os.environ.get("PATH", "")}  # no API key reaches the authors' config module
    return subprocess.run([sys.executable, "-I", "-c", DRIVER, str(upstream), str(upstream / script), *args],
                          capture_output=True, text=True, check=True, env=env, cwd=upstream)


def responses_body(reply, model: str) -> dict:
    """A Responses API response body. `reply` is the output text, or {"refusal": "..."} for a refusal."""
    part = {"type": "refusal", "refusal": reply["refusal"]} if isinstance(reply, dict) else {"type": "output_text", "text": reply}
    return {"object": "response", "model": model, "status": "completed",
            "output": [{"type": "reasoning", "summary": []}, {"type": "message", "role": "assistant", "content": [part]}]}


class FakeResult:
    """What the harness's judge callable returns for a Responses API call (protocol.llm.ChatResult)."""

    usage = None

    def __init__(self, body: dict, raw: dict, seq: int):
        self.request, self.raw, self.seq = body, raw, seq
        self.text, self.served_model = extract_text(raw), raw["model"]


def scripted_chat(replies):
    """A judge callable that answers Responses API calls with `replies` in order (the last one repeats)."""
    calls: list[dict] = []
    pending = list(replies)

    def chat(*, model=None, messages=None, params=None, tags=None, api="chat", body=None):
        calls.append({"api": api, "body": body, "tags": tags, "model": model, "messages": messages, "params": params})
        assert api == "responses" and model is None and messages is None and params is None
        reply = pending.pop(0) if len(pending) > 1 else pending[0]
        return FakeResult(body, responses_body(reply, body["model"]), len(calls))

    chat.calls = calls
    return chat


def first_of_type(questions, qtype):
    return next(q for q in questions if q.qtype == qtype)


# ------------------------------------------------------------------ data
def test_question_counts_match_the_release(bench, hard):
    counts = {}
    for name, b in (("full", bench), ("hard", hard)):
        _, questions = b.load()
        counts[name] = {}
        for q in questions:
            counts[name][q.qtype] = counts[name].get(q.qtype, 0) + 1
        assert all(q.unit == "archive" and q.question_date is None for q in questions)
    assert counts == {"full": {"open_end": 514, "number": 360, "list_recall": 139},
                      "hard": {"open_end": 13, "number": 6, "list_recall": 12}}
    full_ids, hard_ids = ({q.qid for q in b.load()[1]} for b in (bench, hard))
    assert len(full_ids) == 1013 and len(hard_ids) == 31 and not (full_ids & hard_ids)


def test_one_namespace_holds_every_item_once_oldest_first(loaded):
    units, _ = loaded
    assert len(units) == 1
    docs = units[0].docs
    kinds = {}
    for d in docs:
        kinds[d.metadata["itemType"]] = kinds.get(d.metadata["itemType"], 0) + 1
    assert kinds == {"email": 6742, "image": 3759, "video": 533} and len(docs) == 11034
    assert len({d.id for d in docs}) == len({d.metadata["itemId"] for d in docs}) == 11034
    dates = [d.date for d in docs]
    assert dates == sorted(dates)
    assert all(re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", d) for d in dates)
    assert all(re.fullmatch(r"[A-Za-z0-9_-]+", d.id) for d in docs)
    changed = [d for d in docs if d.id != d.metadata["itemId"]]
    assert len(changed) == 23 and all(re.fullmatch(r"\d{8}_\d{6}\(\d\)", d.metadata["itemId"]) for d in changed)
    # Sizes: far below the documented 1 MB text limit.
    sizes = [len(d.content.encode("utf-8")) for d in docs]
    assert max(sizes) == 9212 and sum(len(d.content) for d in docs) == 12_825_413


def test_the_store_is_the_same_for_both_question_sets(bench, hard):
    (full_unit,), _ = bench.load()
    (hard_unit,), _ = hard.load()
    assert full_unit.key == hard_unit.key and full_unit.supporting_context == hard_unit.supporting_context
    assert [(d.id, d.content, d.date, d.metadata) for d in full_unit.docs] == \
           [(d.id, d.content, d.date, d.metadata) for d in hard_unit.docs]


def test_item_text_is_the_authors_rendering(loaded):
    """Each document is exactly what format_media_text / format_email_text return with the authors' default fields."""
    syms = official.load_symbols(
        "atm_code", "memqa/retrieve/utils.py", ["MediaTextConfig", "EmailTextConfig", "format_media_text", "format_email_text"],
        inject={"dataclass": dataclass, "Dict": dict, "Any": Any, "List": list, "Optional": Optional})
    by_item = {d.metadata["itemId"]: d for d in loaded[0][0].docs}
    for entry in pinned_json(atm_module.EMAILS):
        doc = by_item[entry["id"]]
        assert doc.content == syms["format_email_text"](entry, syms["EmailTextConfig"]())
        assert doc.metadata["sessionDate"] == entry["timestamp"]
    for kind, path, key in (("image", atm_module.IMAGES, "image_path"), ("video", atm_module.VIDEOS, "video_path")):
        for entry in pinned_json(path):
            item_id = Path(entry[key]).stem
            assert by_item[item_id].content == syms["format_media_text"](entry, item_id, kind, syms["MediaTextConfig"]())
    photo = by_item["20220703_210745"]
    assert photo.content.startswith("ID: 20220703_210745\nType: image\nTimestamp: 2022-07-03 21:07:45\nLocation: ")
    assert [line.split(":")[0] for line in photo.content.split("\n")] == [
        "ID", "Type", "Timestamp", "Location", "Short Caption", "Caption", "OCR", "Tags"]
    assert photo.date == "2022-07-03T21:07:45Z"
    video = by_item["20220502_172850"]  # video timestamps carry an offset and are converted to UTC
    assert video.metadata["sessionDate"] == "2022-05-02 16:28:54+00:00" and video.date == "2022-05-02T16:28:54Z"


def test_field_sets_are_the_ones_the_baseline_scripts_use():
    """The claims in the module docstring about what the authors' memory-system baselines ingest, checked at the pin."""
    for system in ("MMRAG", "A-Mem", "MemoryOS", "Mempalace", "SimpleMem"):
        script = pinned_text(f"scripts/QA_Agent/{system}/run.sh")
        assert "batch_results.json" in script and "emails.json" in script
        assert "--no-include" not in script and "--caption-only" not in script and "--construct-from-raw" not in script
    mem0 = pinned_text("scripts/QA_Agent/mem0/run.sh")
    assert all(flag in mem0 for flag in ("--no-include-caption", "--no-include-ocr-text", "--no-include-tags"))
    assert 'AUGMENTATION_LEVEL="${AUGMENTATION_LEVEL:-short_caption_only}"' in pinned_text("scripts/QA_Agent/HippoRag2/run.sh")
    short = AtmBench({"memory_text": "short_caption"}, None)
    doc = next(d for d in short.load()[0][0].docs if d.metadata["itemId"] == "20220703_210745")
    assert [line.split(":")[0] for line in doc.content.split("\n")] == ["ID", "Type", "Timestamp", "Location", "Short Caption"]
    assert len(short.load()[0][0].docs) == 11034
    with pytest.raises(ValueError):
        AtmBench({"memory_text": "pixels"}, None)
    with pytest.raises(ValueError):
        AtmBench({"question_set": "niah"}, None)


def test_no_gold_reaches_the_memory_system_or_the_reader(bench, hard, loaded):
    (unit,), questions = loaded
    _, hard_questions = hard.load()
    everything = questions + hard_questions
    evidence = {e for q in everything for e in q.meta["evidence_ids"]}
    doc_ids = {d.id for d in unit.docs}
    # Evidence ids are corpus item ids, which lets the official Recall@k be computed ...
    assert evidence <= doc_ids and evidence <= {d.metadata["itemId"] for d in unit.docs}
    # ... and an id says nothing about being evidence: 13% of items are evidence, every item has an id of the
    # same form (file name / email id), and the 23 ids that had to be changed are not evidence.
    assert len(evidence) == 1438

    def shape(value):
        return re.sub(r"\d", "0", value)

    assert {shape(e) for e in evidence} == {"00000000_000000", "email000000000000"}
    assert {shape(d.id) for d in unit.docs if d.id not in evidence} >= {shape(e) for e in evidence}
    assert not any(word in d.id.lower() for d in unit.docs for word in ("answer", "evidence", "gold"))
    # Every document carries the same four metadata keys, all taken from the corpus files.
    assert {tuple(sorted(d.metadata)) for d in unit.docs} == {("itemId", "itemType", "sessionDate", "sessionDateISO")}
    question_ids = {q.qid for q in everything}
    assert not any(str(v) in question_ids for d in unit.docs for v in d.metadata.values())
    assert unit.supporting_context == SUPPORTING_CONTEXT and len(SUPPORTING_CONTEXT) <= 1500
    # It describes the data only: nothing about questions, answers or what an answer should contain.
    assert not re.search(r"question|answer|keep each item|traced back", SUPPORTING_CONTEXT, re.IGNORECASE)
    # The annotators' notes on the hard questions explain the gold answers; they are not loaded at all.
    notes = [e["notes"] for e in pinned_json(atm_module.QUESTION_FILES["hard"]) if e["notes"]]
    assert len(notes) == 10 and all(set(q.meta) == {"question_set", "evidence_ids"} for q in everything)
    # The reader request and the scored string depend on the question text only: not on type, gold or evidence.
    q = first_of_type(questions, "list_recall")
    other = Question(qid="x", unit=q.unit, text=q.text, gold="something else", qtype="number", meta={})
    authors = AtmBench({"reader_prompt": "authors"}, None)
    for b in (bench, authors):
        request = b.answer_request(q, "CONTEXT", None)
        assert request == b.answer_request(other, "CONTEXT", None)
        sent = json.dumps(request)
        assert not any(e in sent for e in q.meta["evidence_ids"]) and q.gold not in sent and q.qtype not in sent
        assert b.hypothesis(q, "work\nAnswer: a, b") == b.hypothesis(other, "work\nAnswer: a, b")
        assert b.search_query(q) == b.search_query(other) == q.text
    assert bench.hypothesis(q, "work\nAnswer: a, b") == "a, b"


def test_the_authors_do_not_show_the_question_type_to_the_answerer():
    """Why the reader prompt is not allowed to branch on qtype."""
    prompts = official.load_symbols("atm_code", "memqa/qa_agent_baselines/MMRag/config.py", ["RECALL_KS", "PROMPTS"])["PROMPTS"]
    assert "evidence IDs only, comma-separated" in prompts["SYSTEM"] and "answer 'Unknown'" in prompts["SYSTEM"]
    assert set(re.findall(r"\{(\w+)\}", prompts["USER_TEXT"])) == {"question", "evidence"}
    assert "qtype" not in pinned_text("memqa/qa_agent_baselines/MMRag/config.py")
    assert "qtype" not in pinned_text("memqa/qa_agent_baselines/MMRag/mmrag_utils.py")
    assert "question.json (sanitized: {id, question} only)" in pinned_text("agent_systems/prepare_sandbox.py")
    assert "qtype" not in pinned_text("agent_systems/prompts/system_prompt.txt")


# ---------------------------------------------------------------- reader
def test_reader_prompt_and_final_answer_extraction(bench, loaded):
    (unit,), questions = loaded
    q = questions[0]
    # The context is what the harness's formatter produces with this adapter's options: every entry, memory or
    # excerpt, is headed by the id and the time of its item, taken from the document metadata.
    assert bench.context_options() == {"id_field": "itemId", "date_label": "item time", "memory_title": "Memories",
                                       "excerpt_title": "Item excerpts"}
    doc = next(d for d in unit.docs if d.metadata["itemId"] == "email202411160004")
    context = format_context([{"memory": "Paid {amount} for a hotel.", "metadata": doc.metadata},
                              {"chunk": doc.content, "metadata": doc.metadata}], bench.context_options())
    assert "## Memories\n[M1] (id: email202411160004; item time: 2024-11-16 " in context
    assert "## Item excerpts\n[E1] (id: email202411160004; item time: 2024-11-16 " in context
    req = bench.answer_request(q, context, "- likes tea")
    system, user = req["messages"]
    assert system["role"] == "system" and user["role"] == "user"
    assert user["content"].count(context) == 1 and '"Item excerpts"' in READER_TEMPLATE and '("item time")' in READER_TEMPLATE
    assert user["content"].count(f"Question: {q.text}") == 1 and "## User profile\n- likes tea" in user["content"]
    assert "Current date" not in user["content"]  # the dataset has no question date; some questions state one themselves
    assert set(re.findall(r"\{(\w+)\}", READER_TEMPLATE)) == {"context", "question"}
    assert extract_final_answer("1. email A says £799.74\n2. so\nAnswer: £799.74") == "£799.74"
    assert extract_final_answer("Answer: draft\nmore work\n**Answer:** 20231217_142922, 20231217_142934") == \
        "20231217_142922, 20231217_142934"
    assert extract_final_answer("  no marker at all ") == "no marker at all"
    assert extract_final_answer("thinking\nAnswer:") == "thinking\nAnswer:"
    assert bench.provenance()["free_choices"]["reader_prompt"] == "ours" and bench.deviations() == []


def test_the_authors_answer_prompt_can_be_used_verbatim(loaded):
    _, questions = loaded
    q = questions[0]
    authors = AtmBench({"reader_prompt": "authors"}, None)
    prompts = official.load_symbols("atm_code", "memqa/qa_agent_baselines/MMRag/config.py", ["PROMPTS"])["PROMPTS"]
    req = authors.answer_request(q, "## Memories\n[M1] (id: a; item time: t) paid {amount}", None)
    assert req["messages"] == [
        {"role": "system", "content": prompts["SYSTEM"]},
        {"role": "user", "content": prompts["USER_TEXT"].format(
            question=q.text, evidence="## Memories\n[M1] (id: a; item time: t) paid {amount}")}]
    assert req["messages"][1]["content"].startswith(f"Question: {q.text}\n\nEvidence:\n## Memories")
    assert authors.hypothesis(q, "  £799.74\n") == "£799.74"  # their answerer replies with only the answer
    assert authors.hypothesis(q, "work\nAnswer: 5") == "work\nAnswer: 5"
    choices = authors.provenance()["free_choices"]
    assert choices["reader_prompt"] == "authors" and choices["reader_system_prompt"] == prompts["SYSTEM"]
    assert choices["reader_prompt_template"] == prompts["USER_TEXT"]
    assert authors.deviations() == []  # the answer prompt is a free choice under either setting
    with pytest.raises(ValueError):
        AtmBench({"reader_prompt": "mine"}, None)


# ----------------------------------------------------------------- judge
def test_judge_uses_the_official_prompt_model_and_parameters(bench, loaded):
    _, questions = loaded
    q = first_of_type(questions, "open_end")
    template = official.load_symbols(
        "atm_code", "memqa/utils/evaluator/config.py", ["LLM_JUDGE_PROMPT"])["LLM_JUDGE_PROMPT"]
    chat = scripted_chat([JUDGE_TRUE])
    outcome = bench.judge(q, "a model answer", chat)
    (call,) = chat.calls
    expected = template.replace("{{question}}", q.text).replace("{{answer}}", q.gold).replace("{{prediction}}", "a model answer")
    # One call to the Responses API, with exactly the request the authors' client builds.
    assert call["api"] == "responses"
    assert call["body"] == {"model": "gpt-5-mini", "input": expected, "reasoning": {"effort": "minimal"},
                            "max_output_tokens": 600} == bench.judge_request(prompt=expected)
    assert outcome.score == 1.0 and outcome.label is True and len(outcome.calls) == 1
    assert outcome.calls[0].request == call["body"] and outcome.calls[0].response_text == JUDGE_TRUE
    assert outcome.detail["judge_model_used"] == "gpt-5-mini" and outcome.detail["judge_fallback_model_used"] is False
    # The values above are not typed into the adapter: they come from these lines of the pinned files.
    config, script, evaluator = (pinned_text(p) for p in (
        "memqa/utils/evaluator/config.py", "scripts/QA_Agent/common_eval.sh", "memqa/utils/evaluator/evaluate_qa.py"))
    for line in ('"model": "gpt-5-mini"', '"fallback_model": "gpt-4o-mini"', '"fallback_after_retries": 3', '"max_tokens": 600'):
        assert line in config
    assert 'JUDGE_MODEL_GPT="${JUDGE_MODEL_GPT:-gpt-5-mini}"' in script and "--judge-reasoning-effort minimal" in script
    assert re.search(r'"--judge-max-retries",\s+type=int,\s+default=10,', evaluator)
    assert bench.judge_max_retries == 10 and bench.judge_config["fallback_after_retries"] == 3
    # The request as the authors' client builds it for the judge model and for their fallback model.
    assert bench.judge_request(prompt="P") == {"model": "gpt-5-mini", "input": "P", "reasoning": {"effort": "minimal"},
                                               "max_output_tokens": 600}
    assert bench.judge_request("gpt-4o-mini", "P") == {"model": "gpt-4o-mini", "input": "P", "reasoning": {"effort": "minimal"},
                                                       "max_output_tokens": 600, "temperature": 0.2}
    assert "self.openai_client.responses.create(**kwargs)" in evaluator
    protocol = bench.provenance()["official_protocol"]
    assert protocol["judge_model"] == "gpt-5-mini" and protocol["judge_fallback_model"] == "gpt-4o-mini"
    json.dumps(bench.provenance())


def test_label_rule_matches_official_script(bench, loaded):
    _, questions = loaded
    q = first_of_type(questions, "open_end")
    cases = [(JUDGE_TRUE, 1.0, False), (JUDGE_FALSE, 0.0, False), ('{"explanation": "x", "accuracy": true}', 1.0, False),
             ('```json\n{"accuracy": "false", "explanation": "x"}\n```', 0.0, False),
             ("The prediction is correct.", 1.0, True), ("They differ.", 0.0, True)]
    for text, score, parse_fallback in cases:
        outcome = bench.judge(q, "x", scripted_chat([text]))
        parsed = bench.official["parse_judge_response"](text)
        assert outcome.score == score == float(str(parsed.get("accuracy", "false")).lower() == "true")
        assert outcome.detail["judge_parse_fallback"] is parse_fallback
        assert outcome.detail["official_row"]["raw_response"] == text


def test_a_switch_to_the_fallback_judge_is_recorded_and_counted(bench, loaded):
    _, questions = loaded
    q = first_of_type(questions, "open_end")
    # Three empty replies from the judge model, then the authors' loop switches to their fallback model.
    chat = scripted_chat(["", "  ", "", JUDGE_TRUE])
    outcome = bench.judge(q, "x", chat)
    assert [c["body"]["model"] for c in chat.calls] == ["gpt-5-mini"] * 3 + ["gpt-4o-mini"]
    assert {k: v for k, v in chat.calls[3]["body"].items() if k != "input"} == {
        "model": "gpt-4o-mini", "reasoning": {"effort": "minimal"}, "max_output_tokens": 600, "temperature": 0.2}
    assert [c["tags"] for c in chat.calls] == [{"judge_attempt": n} for n in (1, 2, 3, 4)]
    assert outcome.score == 1.0 and len(outcome.calls) == 4
    assert [c.served_model for c in outcome.calls] == ["gpt-5-mini"] * 3 + ["gpt-4o-mini"]
    assert outcome.detail["judge_fallback_model_used"] is True and outcome.detail["judge_model_used"] == "gpt-4o-mini"
    assert outcome.detail["judge_attempts"] == 4 and outcome.detail["official_row"]["retry_count"] == 3
    # One empty reply is retried on the same model.
    retried = bench.judge(q, "x", scripted_chat(["", JUDGE_FALSE]))
    assert retried.detail["judge_attempts"] == 2 and retried.detail["judge_fallback_model_used"] is False
    # Ten empty replies: no verdict exists; scored 0 and labelled, as the authors' script scores a failed judge call.
    empty_chat = scripted_chat([""])
    failed = bench.judge(q, "x", empty_chat)
    assert len(empty_chat.calls) == 10 and failed.score == 0.0 and failed.label == "judge_failed"
    # A refusal is recognised by the authors' code in the raw response and switches to the fallback model at once.
    refusal_chat = scripted_chat([{"refusal": "I can't help with that."}, JUDGE_FALSE])
    refused = bench.judge(q, "x", refusal_chat)
    assert [c["body"]["model"] for c in refusal_chat.calls] == ["gpt-5-mini", "gpt-4o-mini"]
    assert refused.score == 0.0 and refused.label is False and refused.detail["judge_fallback_model_used"] is True
    assert refused.detail["judge_fallback_trigger"] == "I can't help with that." and refused.detail["judge_attempts"] == 2
    # A refusal from both models leaves no verdict.
    twice = scripted_chat([{"refusal": "no"}])
    refused_twice = bench.judge(q, "x", twice)
    assert len(twice.calls) == 2 and refused_twice.label == "judge_failed" and refused_twice.score == 0.0
    plain = bench.judge(q, "x", scripted_chat([JUDGE_TRUE]))
    rows = [{"qid": str(i), "qtype": "open_end", "score": o.score, "detail": o.detail}
            for i, o in enumerate([outcome, retried, failed, refused, refused_twice, plain])]
    assert bench.aggregate(rows)["judge"] == {
        "n_llm_judged": 6, "n_fallback_model_used": 4, "n_more_than_one_attempt": 5,
        "n_response_parsed_by_fallback_rule": 0, "n_failed_scored_zero": 2}
    assert bench.aggregate(rows)["retrieval"] is None  # these rows carry no search results


def test_a_failed_judge_call_is_not_turned_into_a_verdict_or_a_model_switch(bench, loaded):
    _, questions = loaded
    q = first_of_type(questions, "open_end")
    attempts = []

    class Outage(Exception):
        pass

    def chat(**kwargs):
        attempts.append(kwargs["body"]["model"])
        raise Outage("llm/judge failed after 8 attempt(s); last status 429")

    with pytest.raises(Outage):
        bench.judge(q, "x", chat)
    assert attempts == ["gpt-5-mini"]  # the authors' loop went on, but nothing more was sent


def test_number_and_list_questions_need_no_model_and_use_the_official_scorers(bench, loaded):
    _, questions = loaded

    def no_chat(**kwargs):
        raise AssertionError("deterministic question types must not call a model")

    em, jaccard = bench.official["_deterministic_accuracy_core"], bench.official["_list_jaccard_core"]
    cases = {
        "£799.74": [("£799.74", 1.0), ("799.74 pounds", 1.0), ("£799.47", 0.0), ("Unknown", 0.0)],
        # A stray number in the answer breaks the match, which is why only the reader's final answer line is scored.
        "140": [("140", 1.0), ("about 140", 1.0), ("141", 0.0), ("Step 1: 3 emails. 140", 0.0)],
        # Dates are matched after normalisation, but only in the forms the authors' normaliser parses.
        "On May 25, 2024.": [("May 25, 2024", 1.0), ("2024-05-25", 1.0), ("May 26, 2024", 0.0), ("On 25/05/2024", 0.0)],
    }
    for gold, predictions in cases.items():
        q = next(x for x in questions if x.qtype == "number" and x.gold == gold)
        for prediction, expected in predictions:
            outcome = bench.judge(q, prediction, no_chat)
            assert outcome.score == expected == float(em(q.gold, prediction, question=q.text)[0])
            assert outcome.detail["metric"] == "em" and outcome.calls == []
    q = next(x for x in questions if x.qtype == "list_recall" and x.gold.startswith("20231217_142922, 20231217_142934, 20231217_143645"))
    for prediction, expected in [("20231217_142922, 20231217_142934, 20231217_143645", 1.0),
                                 ("The photos are 20231217_143645 and 20231217_142922.", 2 / 3),
                                 ("20231217_142922, 20231217_142934, 20231217_143645, email202201040001", 3 / 4),
                                 ("20240101_000000", 0.0), ("Unknown", 0.0)]:
        outcome = bench.judge(q, prediction, no_chat)
        assert outcome.score == pytest.approx(expected) and outcome.score == jaccard(q.gold, prediction)[0]
        assert outcome.detail["metric"] == "jaccard" and outcome.calls == []


def test_known_properties_of_the_official_scorers(bench, loaded):
    """Recorded so that nobody is surprised by them; the adapter does not correct the authors' scorers."""
    _, questions = loaded
    # Three list_recall gold answers are separated by spaces, which the official splitter does not split on:
    # no answer that names item ids can score on them, the gold answer included.
    unsplit = [q for q in questions if q.qtype == "list_recall" and bench.judge(q, q.gold, None).score < 1.0]
    assert sorted(q.gold for q in unsplit) == ["20220521_162940 20220521_162617", "20220522_195503 20220522_195505",
                                              "20220613_194726 20220613_194951"]
    assert all(bench.judge(q, q.gold.replace(" ", ", "), None).score == 0.0 for q in unsplit)
    # Every `number` gold answer matches itself.
    numbers = [q for q in questions if q.qtype == "number"]
    assert all(bench.judge(q, q.gold, None).score == 1.0 for q in numbers)
    # Thirteen `number` questions whose gold answer is a time of day are marked correct for any answer that
    # contains no time and no abstention phrase, including an empty one.
    assert sum(bench.judge(q, "", None).score for q in numbers) == 13.0
    assert sum(bench.judge(q, "Unknown", None).score for q in numbers) == 0.0


# ----------------------------------------- parity with the authors' script
def synthetic_run(bench, questions, seed):
    """Synthetic answers and search results for every question, scored by the adapter. Returns (rows, traces);
    the rows are built from the traces exactly as the pipeline and `protocol verify` build them."""
    rng = random.Random(seed)
    rows, traces = [], []
    for q in questions:
        kind = rng.choice(["gold", "gold", "wrapped", "partial", "wrong", "empty"])
        ids = re.findall(r"\d{8}_\d{6}|email\d+", q.gold)
        if kind == "gold":
            answer = q.gold
        elif kind == "wrapped":
            answer = f"Based on the records, the answer is {q.gold}"
        elif kind == "partial" and q.qtype == "list_recall":
            answer = ", ".join(ids[: max(1, len(ids) - 1)] + ["20200101_000000"] * rng.randint(0, 2))
        elif kind == "partial":
            answer = " ".join(q.gold.split()[: max(1, len(q.gold.split()) // 2)])
        elif kind == "wrong":
            answer = rng.choice(["Unknown", "42", "June 3, 2021 at 14:00", "£12.50", "a banana", "email202201010001"])
        else:
            answer = ""
        hypothesis = bench.hypothesis(q, f"1. working with numbers 1, 2 and 3\nAnswer: {answer}" if answer else "")
        verdict = rng.random() < 0.6
        outcome = bench.judge(q, hypothesis, scripted_chat([JUDGE_TRUE if verdict else JUDGE_FALSE]))
        if q.qtype == "open_end":
            assert outcome.score == float(verdict)
        results = [{"id": f"r{n}", "chunk": "text", "metadata": {"itemId": item}}
                   for n, item in enumerate([*rng.sample(q.meta["evidence_ids"], rng.randint(0, len(q.meta["evidence_ids"]))),
                                             "email202201010001", "20220703_210745"])]
        rng.shuffle(results)
        traces.append({"qid": q.qid, "unit": q.unit, "qtype": q.qtype, "question": q.text, "gold": q.gold, "meta": q.meta,
                       "hypothesis": hypothesis, "search": {"request": {"query": q.text, "limit": 10}, "response": {"results": results}},
                       "judge": {"score": outcome.score, "label": outcome.label, "detail": outcome.detail}})
        rows.append(trace_to_row(traces[-1], bench.row_extras))
    return rows, traces


@pytest.mark.parametrize("question_set", ["full", "hard"])
def test_scores_and_aggregation_match_the_authors_evaluator(question_set, tmp_path, upstream):
    """Every question is scored twice: by this adapter, and by the authors' unmodified evaluate_qa.py run as a
    script on the exported files (which holds the recorded judge verdicts, so it calls no model)."""
    bench = AtmBench({"question_set": question_set}, None)
    _, questions = bench.load()
    rows, traces = synthetic_run(bench, questions, seed=11)
    mine = bench.aggregate(rows)
    export = bench.export_official(tmp_path, traces)
    assert export["files"][:3] == ["official/predictions.jsonl", "official/eval/llm_judge_gpt-5-mini.json",
                                   "official/retrieval_recall_details.json"]
    assert mine["headline"] == "qs" and mine["retrieval"]["recall"]["count"] == len(questions)
    assert "ground_truth_subset.json" not in " ".join(export["files"])  # a complete run is checked against the pinned file
    assert str(official.local_path("atm_data", atm_module.QUESTION_FILES[question_set])) in export["recheck"]
    flags = re.search(r"--metrics atm .*", export["recheck"]).group(0).split()
    run_official(upstream, "memqa/utils/evaluator/evaluate_qa.py",
                 "--ground-truth", str(official.local_path("atm_data", atm_module.QUESTION_FILES[question_set])),
                 "--predictions", str(tmp_path / "official/predictions.jsonl"),
                 "--output-dir", str(tmp_path / "official/eval"), *flags)
    theirs = json.loads((tmp_path / export["recheck_output"]).read_text())
    assert theirs["count"] == mine["n"] == len(questions)
    assert theirs["accuracy"] == pytest.approx(mine["qs"], abs=1e-12)
    assert theirs["correct"] == pytest.approx(mine["score_sum"], abs=1e-9)
    for qtype in ("number", "list_recall", "open_end"):
        assert theirs["by_qtype"][qtype]["count"] == mine["by_question_type"][qtype]["count"] > 0
        assert theirs["by_qtype"][qtype]["accuracy"] == pytest.approx(mine["by_question_type"][qtype]["accuracy"], abs=1e-12)
    per_question = {r["id"]: r for r in json.loads((tmp_path / "official/eval/atm_gpt-5-mini.json").read_text())}
    assert set(per_question) == {r["qid"] for r in rows}
    metric = {"number": "em", "list_recall": "jaccard", "open_end": "llm"}
    for r in rows:
        official_row = per_question[r["qid"]]
        assert official_row["metric"] == metric[r["qtype"]] and float(official_row["accuracy"]) == r["score"]
    assert 0.2 < mine["qs"] < 0.8 and len({r["score"] for r in rows}) > 2  # the synthetic answers exercise every outcome


def test_retrieval_metrics_match_the_authors_scripts(hard, tmp_path, upstream):
    """Recall@k and Joint@k in the results equal what the authors' two retrieval scripts print for the same run."""
    _, questions = hard.load()
    rows, traces = synthetic_run(hard, questions, seed=5)
    hard.export_official(tmp_path, traces)
    mine = hard.aggregate(rows)["retrieval"]
    assert mine["search_limit"] == 10 and mine["recall"]["k_values"] == [1, 5, 10] and mine["joint"]["k_values"] == [5, 10]
    assert mine["n_results_without_item_id"] == 0
    details = tmp_path / "official/retrieval_recall_details.json"
    atm_rows = tmp_path / "atm_rows.json"
    atm_rows.write_text(json.dumps([{"id": r["qid"], "accuracy": r["score"]} for r in rows]))
    run_official(upstream, "memqa/utils/evaluator/evaluate_retrieval/comprehensive_eval.py",
                 "--details", str(details), "--k-values", "1,5,10", "--output", str(tmp_path / "recall.json"))
    run_official(upstream, "memqa/utils/evaluator/evaluate_retrieval/joint_accuracy.py",
                 "--retrieval-details", str(details), "--atm-details", str(atm_rows), "--output", str(tmp_path / "joint.json"))
    assert json.loads((tmp_path / "recall.json").read_text())["metrics"] == mine["recall"]["metrics"]
    assert json.loads((tmp_path / "joint.json").read_text())["metrics"] == mine["joint"]["metrics"]
    assert 0 < mine["recall"]["metrics"]["recall@10"] < 1
    # Ranked item ids: one per item, first rank kept; results without the harness metadata are counted, not guessed.
    results = [{"metadata": {"itemId": "a"}}, {"included": {"document": {"metadata": {"itemId": "b"}}}},
               {"metadata": {"itemId": "a"}}, {"memory": "no metadata"}, {"metadata": {"itemId": "c"}}]
    assert retrieved_item_ids(results) == (["a", "b", "c"], 1)
    trace = {"qid": "q", "unit": "archive", "qtype": "list_recall", "meta": {"evidence_ids": ["a", "c", "z"]},
             "judge": {"score": 0.5, "label": 0.5}, "search": {"request": {"limit": 5}, "response": {"results": results}}}
    row = trace_to_row(trace, hard.row_extras)
    assert row["retrieved_item_ids"] == ["a", "b", "c"] and row["search_limit"] == 5 and row["n_results_without_item_id"] == 1
    metrics = hard.aggregate([row])["retrieval"]
    # The definition the authors' code uses: the fraction of the question's evidence found in the top k.
    assert metrics["recall"]["metrics"] == {"recall@1": 1 / 3, "recall@5": 2 / 3, "recall@gt": 2 / 3, "hit@1": 1.0}
    assert metrics["joint"]["metrics"] == {"joint_strict@5": 0.0, "joint_partial@5": 2 / 3}
    assert "fraction of its evidence items" in metrics["definitions"]["recall@k"]
    # A question whose search failed has no results: it stays in the denominator with nothing retrieved.
    failed = trace_to_row({**trace, "qid": "f", "judge": {"score": 0.0, "label": "failed_search"},
                           "search": {"request": {"limit": 5}, "error": "boom"}}, hard.row_extras)
    assert failed["retrieved_item_ids"] == [] and hard.aggregate([row, failed])["retrieval"]["recall"]["metrics"]["recall@5"] == 1 / 3


# ------------------------------------------------------------ end to end
def test_end_to_end_offline_on_a_slice_of_the_corpus(tmp_path):
    def responder(body):
        prompt = body["messages"][-1]["content"]
        if prompt.startswith("You are an evaluator"):
            return JUDGE_TRUE if "ANSWER-A" in prompt else JUDGE_FALSE
        return "1. entries\n2. reasoning\nAnswer: " + ("ANSWER-A" if len(prompt) % 2 == 0 else "20220501_120000, email202201010001")

    bench_cfg = {"question_set": "hard", "max_items": 150}
    cfg = fake_config("atm_bench", "atm-offline", subset={"max_questions_per_unit": 12})
    cfg["benchmark"] = bench_cfg
    sm, llm = FakeSupermemory(), FakeLLM(responder)
    run = Run(tmp_path / "atm", cfg, AtmBench, http_client=fake_http(sm, llm), env=FAKE_ENV,
              sleep=lambda s: None, log=lambda m: None)
    try:
        run.run()
    finally:
        run.close()
    plan = json.loads((run.dir / "plan.json").read_text())
    manifest = json.loads((run.dir / "manifest.json").read_text())
    scores = json.loads((run.dir / "scores.json").read_text())
    assert plan["n_units"] == 1 and plan["n_questions"] == 12 and len(plan["units"][0]["docs"]) == 150
    assert sum(len(v) for v in sm.namespaces.values()) == 150 and len(sm.namespaces) == 1
    assert {q["qtype"] for q in plan["questions"]} == {"number", "list_recall", "open_end"}
    deviations = manifest["deviations_from_official_protocol"]
    assert len(deviations) == 2 and deviations[0].startswith("PARTIAL CORPUS") and deviations[1].startswith("PARTIAL RUN")
    checker = AtmBench(bench_cfg, None)
    report = verify_run(run.dir, checker.aggregate, checker.row_extras)
    assert report["ok"], [c for c in report["checks"] if not c["ok"]]
    from protocol.cli import main

    assert main(["export-envelope", str(run.dir)]) == 0
    exported = json.loads((run.dir / "envelope/run.json").read_text())
    aggregate = json.loads((run.dir / "scores.json").read_text())["results"]
    assert exported["scoreboard"]["primary_metric"] == aggregate["headline"]
    assert exported["scoreboard"]["score"] == aggregate[aggregate["headline"]]
    assert exported["scoreboard"]["passed"] is None
    assert set(exported["bricks"]) == {"task_set", "memory_target", "agent_harness", "grader"}
    assert sum(r["total"] for r in exported["scoreboard"]["categories"]) == exported["scoreboard"]["total"]

    ingested = [json.loads(r.content) for r in sm.requests if r.method == "POST" and r.url.path.endswith("/document")]
    assert all(set(b["metadata"]) == {"itemId", "itemType", "sessionDate", "sessionDateISO"} for b in ingested)
    assert [b["date"] for b in ingested] == sorted(b["date"] for b in ingested)
    # The judge is called on the Responses API with the body the authors' client builds.
    judge_bodies = [b for b in llm.requests if "input" in b]
    n_open = sum(q["qtype"] == "open_end" for q in plan["questions"])
    assert len(judge_bodies) == n_open == scores["results"]["judge"]["n_llm_judged"] > 0
    assert all(set(b) == {"model", "input", "reasoning", "max_output_tokens"} and b["model"] == "gpt-5-mini"
               and b["reasoning"] == {"effort": "minimal"} and b["max_output_tokens"] == 600
               and b["input"].startswith("You are an evaluator") for b in judge_bodies)
    ledger = [json.loads(line) for line in (run.dir / "ledger.jsonl").read_text().splitlines()]
    judge_urls = {rec["request"]["url"] for rec in ledger if rec["purpose"] == "judge"}
    assert len(judge_urls) == 1 and judge_urls.pop().endswith("/v1/responses")
    reader_bodies = [b for b in llm.requests if "messages" in b]
    assert len(reader_bodies) == 12 and all(b["model"] == "fake-reader" for b in reader_bodies)
    results = scores["results"]
    assert results["headline"] == "qs" and results["n"] == 12 and results["question_set"] == "hard"
    assert results["retrieval"]["search_limit"] == 5 and results["retrieval"]["recall"]["k_values"] == [1, 5]
    assert results["retrieval"]["joint"]["k_values"] == [5] and results["retrieval"]["n_results_without_item_id"] == 0
    export = scores["official_format_export"]
    assert "official/ground_truth_subset.json" in export["files"] and all((run.dir / f).exists() for f in export["files"])
    assert "retrieval" not in export
    traces = [json.loads(path.read_text()) for path in (run.dir / "questions").glob("*.json")]
    for trace in traces:
        assert trace["hypothesis"] in ("ANSWER-A", "20220501_120000, email202201010001")
        assert trace["answer"]["response_text"].endswith("Answer: " + trace["hypothesis"])
        # The reader sees each retrieved entry headed by its item's id and time; nothing from Question.meta.
        prompt = trace["answer"]["request"]["messages"][1]["content"]
        assert trace["context"] in prompt and trace["search"]["request"] == {"query": trace["question"], "limit": 5}
        for result in trace["search"]["response"]["results"]:
            assert f"(id: {result['metadata']['itemId']}; item time: {result['metadata']['sessionDate']})" in trace["context"]
    assert any("## Item excerpts" in t["context"] for t in traces)


def test_reference_date_is_read_from_the_question_text_only():
    from benchmarks.atmbench.adapter import stated_today
    assert stated_today("Today is April 7, 2022. Why was Fitzwilliam Street closed?") == "2022-04-07"
    assert stated_today("Today is April 24th, 2023. I remember a meal.") == "2023-04-24"
    assert stated_today("The current date is July 18, 2023. If the Chapel is closed?") == "2023-07-18"
    assert stated_today("Today is May 2, 2024, I had a formal last week") == "2024-05-02"
    assert stated_today("Today is February 30, 2024. What?") is None
    assert stated_today("When did I make cream chicken soup?") is None
