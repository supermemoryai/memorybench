"""LoCoMo adapter: data handling, official prompt and F1 parity, Mem0 judge parity, aggregation parity.

Needs the pinned files (`protocol fetch`); skipped if they are absent. No network or paid calls.
"""

from __future__ import annotations

import hashlib
import json
import random
import re
import shlex
import string
import subprocess
import sys
from collections import Counter
from datetime import datetime

import numpy as np
import pytest
import regex
from nltk.stem import PorterStemmer

from benchmarks.locomo.adapter import (
    CAT5_ORDER_SEED,
    OFFICIAL_READER_PARAMS,
    RECHECK_SNIPPET,
    SUPPORTING_CONTEXT,
    LoCoMo,
    final_answer,
)
from protocol import official
from protocol.fakes import FAKE_ENV, FakeLLM, FakeSupermemory, fake_config, fake_http
from protocol.pipeline import Run
from protocol.verify import verify_run

PINNED = [
    ("locomo", "data/locomo10.json"), ("locomo", "task_eval/evaluation.py"), ("locomo", "task_eval/gpt_utils.py"),
    ("locomo", "task_eval/evaluation_stats.py"), ("locomo_driver", "task_eval/evaluate_qa.py"),
    ("locomo_driver", "global_methods.py"), ("locomo_driver", "scripts/evaluate_rag_gpts.sh"),
    ("mem0_locomo_judge", "evaluation/metrics/llm_judge.py"), ("mem0_locomo_support", "mem0/memory/utils.py"),
    ("mem0_locomo_support", "evaluation/evals.py"), ("mem0_locomo_support", "evaluation/generate_scores.py"),
]
try:
    for _source, _path in PINNED:
        official.ensure(_source, _path, download=False)
except official.PinError:
    pytest.skip("pinned LoCoMo files not fetched", allow_module_level=True)

COUNTS = {"multi-hop": 282, "temporal": 321, "open-domain": 96, "single-hop": 841, "adversarial": 446}

# The official strings, written out here so a reader can compare them with the pinned gpt_utils.py by eye.
QA_PROMPT = ("\nBased on the above context, write an answer in the form of a short phrase for the following question. "
             "Answer with exact words from the context whenever possible.\n\nQuestion: {} Short answer:\n")
QA_PROMPT_CAT_5 = "\nBased on the above context, answer the following question.\n\nQuestion: {} Short answer:\n"
CAT2_SUFFIX = " Use DATE of CONVERSATION to answer with an approximate date."
CAT5_TEMPLATE = " Select the correct answer: (a) {} (b) {}. "
NOT_MENTIONED = "Not mentioned in the conversation"


def pinned_text(source: str, path: str) -> str:
    return official.local_path(source, path).read_text(encoding="utf-8")


@pytest.fixture(scope="module")
def bench():
    return LoCoMo({}, None)


@pytest.fixture(scope="module")
def mem0():
    return LoCoMo({"protocol": "llm_judge_mem0"}, None)


@pytest.fixture(scope="module")
def loaded(bench):
    return bench.load()


@pytest.fixture(scope="module")
def raw():
    return json.loads(pinned_text("locomo", "data/locomo10.json"))


@pytest.fixture(scope="module")
def official_fns():
    """The authors' scoring functions, loaded here independently of the adapter."""
    return official.load_symbols(
        "locomo", "task_eval/evaluation.py", ["ps", "normalize_answer", "f1_score", "f1"],
        inject={"regex": regex, "string": string, "Counter": Counter, "np": np, "PorterStemmer": PorterStemmer})


def official_score(fns, get_cat_5_answer, q, raw_qa, model_output: str):
    """evaluate_qa.py's path for one question, restated from the pinned files: post-process, score, round."""
    cat = raw_qa["category"]
    if cat == 5:
        prediction = get_cat_5_answer(model_output, q.meta["cat5_options"]).strip()
        score = 1 if "no information available" in prediction.lower() or "not mentioned" in prediction.lower() else 0
    else:
        prediction = model_output.strip()
        answer = str(raw_qa["answer"])
        if cat == 3:
            answer = answer.split(";")[0].strip()
        score = fns["f1"](prediction, answer) if cat == 1 else fns["f1_score"](prediction, answer)
    return round(score, 3)


def synthetic_output(rng: random.Random, q, vocabulary: list[str]) -> str:
    """A fake model response: sometimes right, sometimes partly right, sometimes unrelated."""
    if q.meta["category"] == 5:
        return rng.choice(["a", "b", "(a)", "(b)", " (A) ", "A.", "Not mentioned in the conversation.",
                           "No information available", q.meta["cat5_options"]["a"], q.meta["cat5_options"]["b"],
                           "I think " + rng.choice(vocabulary), ""])
    words = str(q.gold).split()
    kind = rng.randrange(8)
    if kind == 0:
        return str(q.gold)
    if kind == 1:
        return " ".join(rng.sample(words, len(words))).upper() + "!"
    if kind == 2:
        return " ".join(words[: max(1, len(words) // 2)])
    if kind == 3:
        return "The answer is " + str(q.gold) + ", and " + " ".join(rng.choices(vocabulary, k=3))
    if kind == 4:
        return ", ".join(rng.sample(words, max(1, len(words) - 1)) + rng.choices(vocabulary, k=2))
    if kind == 5:
        return " ".join(rng.choices(vocabulary, k=rng.randrange(1, 8)))
    if kind == 6:
        return "  " + str(q.gold).replace(",", ";") + "\n"
    return ""


def scored_traces(bench, questions, seed: int) -> list[dict]:
    rng = random.Random(seed)
    vocabulary = sorted({w for q in questions if q.meta["category"] != 5 for w in str(q.gold).split()})
    traces = []
    for q in questions:
        hypothesis = bench.hypothesis(q, synthetic_output(rng, q, vocabulary))
        outcome = bench.judge(q, hypothesis, None)
        traces.append({"qid": q.qid, "unit": q.unit, "qtype": q.qtype, "meta": q.meta, "hypothesis": hypothesis,
                       "judge": {"score": outcome.score, "label": outcome.label, "calls": outcome.calls}})
    return traces


def rows_of(traces: list[dict]) -> list[dict]:
    return [{"qid": t["qid"], "qtype": t["qtype"], "unit": t["unit"], "score": t["judge"]["score"],
             "label": t["judge"]["label"], "meta": t["meta"]} for t in traces]


def run_recheck(export: dict) -> str:
    argv = shlex.split(export["recheck"])
    assert argv[:3] == ["python", "-I", "-c"] and argv[3] == RECHECK_SNIPPET
    return subprocess.run([sys.executable, *argv[1:]], capture_output=True, text=True, check=True).stdout


def assert_matches_official_stats(stdout: str, mine: dict) -> None:
    """stdout is what the authors' analyze_aggr_acc prints: '<category> <n> <sum> <mean>' and the overall."""
    printed = {cat: (int(n), float(total), float(mean))
               for cat, n, total, mean in re.findall(r"^(\d) (\d+) (\S+) (\S+)$", stdout, flags=re.M)}
    assert set(printed) == set(mine["by_category"]) and list(mine["by_category"]) == [c for c in "41235" if c in printed]
    for cat, (n, total, mean) in printed.items():
        entry = mine["by_category"][cat]
        assert (n, total, mean) == (entry["n"], entry["sum"], entry["mean_rounded"])
    assert float(re.search(r"Overall accuracy:\s+(\S+)", stdout).group(1)) == mine["overall_rounded"] == round(mine["overall"], 3)


# ------------------------------------------------------------------- data
def test_all_questions_are_loaded_with_the_dataset_category_counts(bench, mem0, loaded):
    units, questions = loaded
    assert len(units) == 10 and sum(len(u.docs) for u in units) == 272 and len(questions) == 1986
    assert dict(Counter(q.qtype for q in questions)) == COUNTS
    assert dict(Counter(q.meta["category"] for q in questions)) == {1: 282, 2: 321, 3: 96, 4: 841, 5: 446}
    assert len({q.qid for q in questions}) == 1986

    _, judged = mem0.load()
    assert len(judged) == 1540 and all(q.meta["category"] in (1, 2, 3, 4) for q in judged)
    assert [q.qid for q in judged] == [q.qid for q in questions if q.meta["category"] != 5]


def test_every_session_is_ingested_once_oldest_first_with_its_real_date(loaded, raw):
    units, _ = loaded
    for sample, unit in zip(raw, units):
        conv = sample["conversation"]
        numbers = sorted(int(k.split("_")[1]) for k in conv if re.fullmatch(r"session_\d+", k))
        assert unit.key == sample["sample_id"]
        assert [d.metadata["sessionNumber"] for d in unit.docs] == numbers
        assert [d.id for d in unit.docs] == [f"session-{n:03d}" for n in numbers]
        dates = [d.date for d in unit.docs]
        assert dates == sorted(dates) and len(set(dates)) == len(dates)
        for n, doc in zip(numbers, unit.docs):
            stamp = conv[f"session_{n}_date_time"]
            assert doc.date == datetime.strptime(stamp, "%I:%M %p on %d %B, %Y").strftime("%Y-%m-%dT%H:%M:%SZ")
            assert doc.metadata == {"sessionDate": stamp, "sessionDateISO": doc.date, "sessionNumber": n}


def test_gold_labels_never_reach_the_memory_system(bench, loaded, raw):
    """Session text is exactly header + speaker lines + caption lines; no dia_id, question, answer or evidence."""
    units, questions = loaded
    for sample, unit in zip(raw, units):
        conv = sample["conversation"]
        for doc in unit.docs:
            n = doc.metadata["sessionNumber"]
            expected = ["DATE: " + conv[f"session_{n}_date_time"], "CONVERSATION:"]
            for turn in conv[f"session_{n}"]:
                expected.append(turn["speaker"] + ": " + turn["text"])
                if "blip_caption" in turn:
                    expected.append("[" + turn["speaker"] + " shared " + turn["blip_caption"] + "]")
            assert doc.content == "\n".join(expected)
            assert not re.search(r"\bD\d+:\d+\b", doc.content)  # dia_ids are what gold `evidence` points at
            assert set(doc.metadata) == {"sessionDate", "sessionDateISO", "sessionNumber"}
        a, b = conv["speaker_a"], conv["speaker_b"]
        assert unit.supporting_context == SUPPORTING_CONTEXT.format(speaker_a=a, speaker_b=b)
        assert len(unit.supporting_context) <= 1500
    # The retrieval query is the bare question: no category suffix, no answer options.
    assert all(bench.search_query(q) == q.text for q in questions)
    by_qid = {f"{s['sample_id']}-q{i:04d}": qa for s in raw for i, qa in enumerate(s["qa"])}
    assert all(q.text == by_qid[q.qid]["question"] for q in questions)


def test_supporting_context_is_one_template_filled_only_with_speaker_names(loaded):
    units, _ = loaded
    blanked = set()
    for unit in units:
        a, b = unit.meta["speakers"]
        blanked.add(unit.supporting_context.replace(a, "{A}").replace(b, "{B}"))
    assert len(blanked) == 1


# ------------------------------------------------------- official protocol
def test_official_strings_are_loaded_from_the_pinned_file(bench):
    assert bench.qa_prompt == QA_PROMPT and bench.qa_prompt_cat5 == QA_PROMPT_CAT_5
    assert (bench.cat2_suffix, bench.cat5_template, bench.cat5_not_mentioned) == (CAT2_SUFFIX, CAT5_TEMPLATE, NOT_MENTIONED)
    source = pinned_text("locomo", "task_eval/gpt_utils.py")
    for text in (QA_PROMPT, QA_PROMPT_CAT_5):
        assert '"""' + text + '"""' in source
    assert "qa['question'] + '" + CAT2_SUFFIX + "'" in source and '"' + CAT5_TEMPLATE + '"' in source


def test_reader_request_is_the_official_prompt_and_generation_settings(bench, loaded):
    _, questions = loaded
    context = "## Memories\n[M1] (session date: 1:56 pm on 8 May, 2023) something {with braces}"
    seen = set()
    for q in questions:
        cat = q.meta["category"]
        req = bench.answer_request(q, context, None)
        if cat == 2:
            expected = context + "\n\n" + QA_PROMPT.format(q.text + CAT2_SUFFIX)
        elif cat == 5:
            options = q.meta["cat5_options"]
            expected = context + "\n\n" + QA_PROMPT_CAT_5.format((q.text + CAT5_TEMPLATE).format(options["a"], options["b"]))
        else:
            expected = context + "\n\n" + QA_PROMPT.format(q.text)
        assert req == {"messages": [{"role": "user", "content": expected}], "params": {"temperature": 0, "max_tokens": 32}}
        seen.add(cat)
    assert seen == {1, 2, 3, 4, 5} and OFFICIAL_READER_PARAMS == {"temperature": 0, "max_tokens": 32}
    # The same assembly and settings, in the pinned sources.
    gen, client = pinned_text("locomo", "task_eval/gpt_utils.py"), pinned_text("locomo_driver", "global_methods.py")
    assert ("query = query_conv + '\\n\\n' + QA_PROMPT.format(questions[0]) if len(cat_5_idxs) == 0 "
            "else query_conv + '\\n\\n' + QA_PROMPT_CAT_5.format(questions[0])") in gen
    assert "answer = run_chatgpt(query, num_gen=1, num_tokens_request=32," in gen and "temperature=0, wait_time=2)" in gen
    assert "temperature = temperature," in client and "max_tokens = num_tokens_request," in client
    assert "--batch-size 1 --use-rag" in pinned_text("locomo_driver", "scripts/evaluate_rag_gpts.sh")


def test_category_5_options_are_a_fixed_function_of_the_question_id(bench, loaded, raw):
    _, questions = loaded
    cat5 = [q for q in questions if q.meta["category"] == 5]
    by_qid = {f"{s['sample_id']}-q{i:04d}": qa for s in raw for i, qa in enumerate(s["qa"])}
    for q in cat5:
        qa = by_qid[q.qid]
        other = str(qa["answer"]) if "answer" in qa else qa["adversarial_answer"]
        first = int(hashlib.sha256(f"{CAT5_ORDER_SEED}:{q.qid}".encode()).hexdigest(), 16) % 2 == 0
        assert q.meta["cat5_options"] == ({"a": NOT_MENTIONED, "b": other} if first else {"a": other, "b": NOT_MENTIONED})
        assert q.meta["cat5_not_mentioned_option"] == ("a" if first else "b")
        assert q.meta["cat5_other_option_source"] == ("answer" if "answer" in qa else "adversarial_answer")
    order = Counter(q.meta["cat5_not_mentioned_option"] for q in cat5)
    assert order["a"] + order["b"] == 446 and min(order.values()) > 180  # both orders occur, roughly evenly
    assert Counter(q.meta["cat5_other_option_source"] for q in cat5) == {"adversarial_answer": 444, "answer": 2}
    again = {q.qid: q.meta for q in LoCoMo({}, None).load()[1]}
    assert all(again[q.qid] == q.meta for q in cat5)


def test_the_published_script_cannot_read_category_5_as_written(raw):
    """The necessity documented in provenance(): 444 of 446 category 5 items have no 'answer' key."""
    cat5 = [qa for s in raw for qa in s["qa"] if qa["category"] == 5]
    assert sum("answer" not in qa for qa in cat5) == 444 and all("adversarial_answer" in qa for qa in cat5)
    assert "qa['answer']" in pinned_text("locomo", "task_eval/gpt_utils.py")
    assert "answer = str(line['answer'])" in pinned_text("locomo", "task_eval/evaluation.py")


def test_scores_equal_the_official_functions_called_directly(bench, loaded, raw, official_fns):
    _, questions = loaded
    get_cat_5_answer = official.load_symbols("locomo", "task_eval/gpt_utils.py", ["get_cat_5_answer"])["get_cat_5_answer"]
    by_qid = {f"{s['sample_id']}-q{i:04d}": qa for s in raw for i, qa in enumerate(s["qa"])}
    vocabulary = sorted({w for q in questions if q.meta["category"] != 5 for w in str(q.gold).split()})
    rng = random.Random(11)
    sample = rng.sample(questions, 700)
    seen, distinct = Counter(), set()
    for q in sample:
        output = synthetic_output(rng, q, vocabulary)
        outcome = bench.judge(q, bench.hypothesis(q, output), None)
        expected = official_score(official_fns, get_cat_5_answer, q, by_qid[q.qid], output)
        assert outcome.score == expected and type(outcome.score) is float, (q.qid, output)
        assert outcome.calls == []  # deterministic metric: no model is called
        seen[q.meta["category"]] += 1
        distinct.add(outcome.score)
    assert set(seen) == {1, 2, 3, 4, 5} and min(seen.values()) >= 20 and len(distinct) > 30

    # Spot values that pin the official behaviour down.
    def score(category: int, gold, prediction: str) -> float:
        q = next(x for x in questions if x.meta["category"] == category)
        probe = type(q)(qid=q.qid, unit=q.unit, text=q.text, gold=gold, qtype=q.qtype, meta=q.meta)
        return bench.judge(probe, prediction, None).score

    assert score(4, "The running shoes", "running shoe") == 1.0  # articles dropped, Porter-stemmed
    assert score(2, 2022, "in 2022") == 0.667  # integer gold is str()'d; stored rounded to 3 places
    assert score(3, "Likely yes; she loves art", "yes likely") == 1.0  # category 3 gold is the part before ';'
    assert score(1, "pottery, camping, painting", "painting, swimming") == 0.333  # mean of best match per gold item
    cat5 = next(x for x in questions if x.meta["category"] == 5)
    letter = cat5.meta["cat5_not_mentioned_option"]
    assert bench.judge(cat5, bench.hypothesis(cat5, f"({letter})"), None).score == 1.0
    assert bench.judge(cat5, bench.hypothesis(cat5, "(b)" if letter == "a" else "(a)"), None).score == 0.0
    assert bench.judge(cat5, bench.hypothesis(cat5, "It is not mentioned."), None).label is True


def test_authors_unmodified_scripts_reproduce_scores_and_aggregation(bench, loaded, tmp_path):
    """All 1,986 questions with synthetic answers: the adapter, then the authors' files run in a subprocess."""
    _, questions = loaded
    traces = scored_traces(bench, questions, seed=5)
    mine = bench.aggregate(rows_of(traces))
    export = bench.export_official(tmp_path, traces)
    assert export["files"] == ["official/locomo10_qa.json"] and export["model_key"] == "reader_supermemory"

    # 1. Per-question scores: the authors' whole evaluation.py, imported as a module. Its top-level
    #    `from bert_score import score` is satisfied with an empty stand-in; the QA path never calls it.
    snippet = (
        "import importlib.util as u, json, sys, types\n"
        "stub = types.ModuleType('bert_score'); stub.score = None; sys.modules['bert_score'] = stub\n"
        "s = u.spec_from_file_location('evaluation', sys.argv[1]); m = u.module_from_spec(s); s.loader.exec_module(m)\n"
        "out = []\n"
        "for sample in json.load(open(sys.argv[2], encoding='utf-8')):\n"
        "    scores, _, _ = m.eval_question_answering(sample['qa'], sys.argv[3] + '_prediction')\n"
        "    out += [[float(round(x, 3)), qa[sys.argv[3] + '_f1']] for x, qa in zip(scores, sample['qa'])]\n"
        "print('RESULT ' + json.dumps(out))\n"
    )
    done = subprocess.run(
        [sys.executable, "-I", "-c", snippet, str(official.local_path("locomo", "task_eval/evaluation.py")),
         str(tmp_path / export["files"][0]), export["model_key"]], capture_output=True, text=True, check=True)
    pairs = json.loads(next(line for line in done.stdout.splitlines() if line.startswith("RESULT "))[len("RESULT "):])
    assert len(pairs) == 1986 and all(theirs == ours for theirs, ours in pairs)
    assert len({ours for _, ours in pairs}) > 30

    # 2. Aggregation: the authors' analyze_aggr_acc on the exported file, via the published recheck command.
    assert_matches_official_stats(run_recheck(export), mine)
    assert mine["n"] == 1986 and mine["headline"] == "overall"
    assert {k: v["n"] for k, v in mine["by_category"].items()} == {"4": 841, "1": 282, "2": 321, "3": 96, "5": 446}
    f1_only = [t["judge"]["score"] for t in traces if t["meta"]["category"] != 5]
    assert mine["n_categories_1_to_4"] == 1540 and mine["f1_categories_1_to_4"] == pytest.approx(sum(f1_only) / 1540)
    assert "round(exact_matches[i], 3)" in pinned_text("locomo_driver", "task_eval/evaluate_qa.py")


# ------------------------------------------------------ community protocol
class FakeJudge:
    """Stands in for the pipeline's recorded judge call; replies with the queued texts in turn."""

    def __init__(self, replies: list[str]):
        self.replies, self.calls = list(replies), []

    def __call__(self, *, model, messages, params=None, tags=None):
        self.calls.append({"model": model, "messages": messages, "params": params, "tags": tags})

        class Res:
            served_model, usage, seq = "gpt-4o-mini-2024-07-18", None, len(self.calls)
        Res.text = self.replies[(len(self.calls) - 1) % len(self.replies)]
        Res.request = {"model": model, "messages": messages, **(params or {})}
        return Res()


def test_mem0_judge_uses_the_pinned_prompt_model_and_parameters(mem0):
    _, questions = mem0.load()
    prompt = official.load_symbols("mem0_locomo_judge", "evaluation/metrics/llm_judge.py", ["ACCURACY_PROMPT"])["ACCURACY_PROMPT"]
    source = pinned_text("mem0_locomo_judge", "evaluation/metrics/llm_judge.py")
    assert 'model="gpt-4o-mini",' in source and 'response_format={"type": "json_object"},' in source
    assert "temperature=0.0," in source and "if int(category) == 5:" in source
    assert 'if category == "5":' in pinned_text("mem0_locomo_support", "evaluation/evals.py")
    assert (mem0.judge_model, mem0.judge_params) == ("gpt-4o-mini", {"response_format": {"type": "json_object"}, "temperature": 0.0})

    integer_gold = next(q for q in questions if isinstance(q.gold, int))
    for q in (questions[0], integer_gold):
        chat = FakeJudge(['{"label": "CORRECT"}'])
        outcome = mem0.judge(q, "a generated {answer}", chat)
        assert chat.calls == [{
            "model": "gpt-4o-mini",
            "messages": [{"role": "user", "content": prompt.format(
                question=q.text, gold_answer=q.gold, generated_answer="a generated {answer}")}],
            "params": {"response_format": {"type": "json_object"}, "temperature": 0.0},
            "tags": {"judge_run": 1},
        }]
        assert (outcome.score, outcome.label, len(outcome.calls)) == (1.0, [1], 1)
        assert outcome.calls[0].request["model"] == "gpt-4o-mini"


def test_mem0_label_parsing_matches_the_pinned_code(mem0):
    q = mem0.load()[1][0]
    extract_json = official.load_symbols("mem0_locomo_support", "mem0/memory/utils.py", ["extract_json"],
                                         inject={"re": re})["extract_json"]
    assert ('label = json.loads(extract_json(response.choices[0].message.content))["label"]\n'
            '    return 1 if label == "CORRECT" else 0') in pinned_text("mem0_locomo_judge", "evaluation/metrics/llm_judge.py")
    replies = ['{"label": "CORRECT"}', '{"label": "WRONG"}', ' {"label":"CORRECT","reasoning":"same date"} ',
               '```json\n{"label": "CORRECT"}\n```', '```\n{"label": "WRONG"}\n```', '{"label": "correct"}',
               '{"label": "CORRECT or WRONG"}', "CORRECT", '{"verdict": "CORRECT"}', '["CORRECT"]', ""]
    for text in replies:
        outcome = mem0.judge(q, "x", FakeJudge([text]))
        try:
            expected, parsed = (1 if json.loads(extract_json(text))["label"] == "CORRECT" else 0), True
        except (ValueError, KeyError, TypeError):
            expected, parsed = 0, False  # the pinned script would stop here; the adapter scores WRONG and says so
        assert outcome.label == [expected] and outcome.score == float(expected), text
        assert outcome.detail["unparseable_runs"] == ([] if parsed else [1]), text
        assert len(outcome.calls) == 1 and outcome.calls[0].response_text == text
    assert [mem0.judge(q, "x", FakeJudge([t])).label[0] for t in replies] == [1, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0]


def test_mem0_judge_runs_and_aggregation():
    bench = LoCoMo({"protocol": "llm_judge_mem0", "judge_runs": 3}, None)
    _, questions = bench.load()
    chat = FakeJudge(['{"label": "CORRECT"}', '{"label": "WRONG"}', '{"label": "CORRECT"}'])
    outcome = bench.judge(questions[0], "x", chat)
    assert outcome.label == [1, 0, 1] and outcome.score == pytest.approx(2 / 3) and len(outcome.calls) == 3
    assert [c["tags"] for c in chat.calls] == [{"judge_run": 1}, {"judge_run": 2}, {"judge_run": 3}]
    assert len({json.dumps(c["messages"]) for c in chat.calls}) == 1

    rng = random.Random(3)
    rows = [{"qid": q.qid, "qtype": q.qtype, "unit": q.unit, "meta": q.meta, "detail": {"unparseable_runs": []},
             "label": [int(rng.random() < 0.7) for _ in range(3)]} for q in questions]
    rows[5]["label"], rows[5]["detail"] = "failed_search", {}
    rows[6]["detail"] = {"unparseable_runs": [2]}
    for r in rows:
        r["score"] = 0.0 if r["label"] == "failed_search" else sum(r["label"]) / 3
    mine = bench.aggregate(rows)
    labels = np.array([[0, 0, 0] if r["label"] == "failed_search" else r["label"] for r in rows])
    per_run = labels.mean(axis=0)
    assert mine["n"] == 1540 and mine["judge_runs"] == 3 and mine["headline"] == "llm_judge_accuracy_mean"
    assert mine["llm_judge_accuracy_per_run"] == pytest.approx(per_run.tolist())
    assert mine["llm_judge_accuracy_mean"] == pytest.approx(per_run.mean()) == pytest.approx(np.mean([r["score"] for r in rows]))
    assert mine["llm_judge_accuracy_sd_sample"] == pytest.approx(per_run.std(ddof=1))
    assert mine["llm_judge_accuracy_sd_population"] == pytest.approx(per_run.std(ddof=0))
    assert mine["n_judge_responses_unparseable_scored_wrong"] == 1
    assert {k: v["n"] for k, v in mine["by_category"].items()} == {"1": 282, "2": 321, "3": 96, "4": 841}
    for cat, entry in mine["by_category"].items():  # generate_scores.py: mean of llm_score per category
        picked = labels[[r["meta"]["category"] == int(cat) for r in rows]]
        assert entry["accuracy_mean"] == pytest.approx(picked.mean()) and entry["accuracy_per_run"] == pytest.approx(picked.mean(axis=0).tolist())
    with pytest.raises(ValueError):
        bench.aggregate([{**rows[0], "label": [1]}])

    single = LoCoMo({"protocol": "llm_judge_mem0"}, None).aggregate(
        [{**r, "label": r["label"] if r["label"] == "failed_search" else r["label"][:1]} for r in rows])
    assert single["llm_judge_accuracy_mean"] == pytest.approx(per_run[0]) and single["llm_judge_accuracy_sd_sample"] is None


def test_mem0_reader_prompt_and_final_answer_extraction(mem0):
    _, questions = mem0.load()
    q = questions[0]
    a, b = q.meta["speakers"]
    req = mem0.answer_request(q, "CONTEXT-BLOCK", None)
    user = req["messages"][1]["content"]
    assert [m["role"] for m in req["messages"]] == ["system", "user"]
    assert user.count("CONTEXT-BLOCK") == 1 and user.count("Question: " + q.text) == 1 and a in user and b in user
    assert "Based on the above context" not in user  # LoCoMo's F1 prompt belongs to the other protocol
    assert mem0.hypothesis(q, "1. [M1] says...\n2. So it was May.\nAnswer: 7 May 2023") == "7 May 2023"
    assert final_answer("Answer: first\nmore reasoning\n**Answer:** second one\n") == "second one"
    assert final_answer("No marker here.  ") == "No marker here."
    assert final_answer("The answer: is unclear\nAnswer:") == "The answer: is unclear\nAnswer:"


def test_protocols_are_declared_and_configuration_is_checked(bench, mem0):
    assert bench.deviations() == [] and len(bench.provenance()["necessities"]) == 3
    assert "community_protocol" not in bench.provenance()
    stated = mem0.deviations()
    assert "NOT THE OFFICIAL LoCoMo METRIC" in stated[0] and "categories 1-4 only" in stated[0]
    assert any("10 runs" in s for s in stated)
    assert not any("10 runs" in s for s in LoCoMo({"protocol": "llm_judge_mem0", "judge_runs": 10}, None).deviations())
    override = LoCoMo({"protocol": "llm_judge_mem0", "judge_model_override": "other-judge"}, None)
    assert any("other-judge" in s for s in override.deviations())
    chat = FakeJudge(['{"label": "WRONG"}'])
    override.judge(override.load()[1][0], "x", chat)
    assert chat.calls[0]["model"] == "other-judge"
    for b in (bench, mem0):
        json.dumps(b.provenance())
    for bad in ({"protocol": "f1"}, {"judge_runs": 3}, {"judge_model_override": "x"},
                {"protocol": "llm_judge_mem0", "judge_runs": 0}):
        with pytest.raises(ValueError):
            LoCoMo(bad, None)


# ------------------------------------------------------------- end to end
def offline_run(tmp_path, run_id: str, benchmark_cfg: dict, responder, **subset):
    cfg = fake_config("locomo", run_id, subset=subset)
    cfg["benchmark"] = benchmark_cfg
    sm, llm = FakeSupermemory(), FakeLLM(responder)
    run = Run(tmp_path / run_id, cfg, LoCoMo, http_client=fake_http(sm, llm), env=FAKE_ENV,
              sleep=lambda s: None, log=lambda m: None)
    try:
        run.run()
    finally:
        run.close()
    return run, sm, llm


def test_official_prompt_variants_still_require_the_recorded_context(tmp_path):
    from protocol.audit import audit

    run, _, _ = offline_run(tmp_path, "locomo-context", {}, lambda _: "example", limit=1)
    assert all(ok for _, ok, _ in audit(run.dir))
    path = next((run.dir / "questions").glob("*.json"))
    trace = json.loads(path.read_text())
    trace["profile"] = {"response": {"profile": {"static": [{"memory": "Not in the prompt"}]}}}
    path.write_text(json.dumps(trace))
    assert any(not ok and "context" in detail for _, ok, detail in audit(run.dir))


def test_official_audit_rejects_one_extra_hint_even_on_a_single_question(tmp_path):
    from protocol.audit import audit

    run, _, _ = offline_run(tmp_path, "locomo-hint", {}, lambda _: "example", limit=1)
    path = next((run.dir / "questions").glob("*.json"))
    trace = json.loads(path.read_text())
    trace["answer"]["request"]["messages"][0]["content"] += "\nHint from outside the release."
    path.write_text(json.dumps(trace))
    assert any(not ok and "official templates" in name for name, ok, _ in audit(run.dir))


def test_end_to_end_offline_official_f1_on_one_conversation(tmp_path, raw):
    def responder(body):
        prompt = body["messages"][-1]["content"]
        if "Select the correct answer" in prompt:
            return "(a)"
        return " ".join(prompt.split("\n\n\nBased on the above context")[0].split()[-6:])

    run, sm, llm = offline_run(tmp_path, "locomo-f1", {}, responder, max_units=1)
    plan = json.loads((run.dir / "plan.json").read_text())
    assert plan["n_units"] == 1 and plan["n_questions"] == len(raw[0]["qa"]) == 199
    assert len(sm.namespaces) == 1 and sum(len(v) for v in sm.namespaces.values()) == 19
    report = verify_run(run.dir, LoCoMo({}, None).aggregate)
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
    assert exported["bricks"]["task_set"]["config"]["protocol"] == "official_f1"

    # One reader call per question with the official settings, and no judge call at all.
    assert len(llm.requests) == 199
    assert all(b["model"] == "fake-reader" and b["max_tokens"] == 32 and b["temperature"] == 0 for b in llm.requests)
    assert all(len(b["messages"]) == 1 and b["messages"][0]["role"] == "user" for b in llm.requests)
    # What reached the memory system: session documents and bare questions, nothing else.
    questions = {qa["question"] for qa in raw[0]["qa"]}
    gold_only = {str(qa[k]) for qa in raw[0]["qa"] for k in ("answer", "adversarial_answer") if k in qa} - questions
    for request in sm.requests:
        body = json.loads(request.content) if request.content else {}
        if request.url.path.endswith("/search"):
            assert body["query"] in questions
        elif request.url.path.endswith("/list/documents"):
            assert body == {}  # status polling sends nothing
        elif request.method == "POST":
            assert set(body) == {"id", "content", "date", "metadata", "supportingContext"}
            assert body["content"].startswith("DATE: ") and not re.search(r"\bD\d+:\d+\b", body["content"])
            assert not any(g in body["supportingContext"] for g in gold_only)

    scores = json.loads((run.dir / "scores.json").read_text())
    assert scores["deviations_from_official_protocol"] == [
        "PARTIAL RUN: a subset of the benchmark was selected in [run.subset]; the score is not a benchmark result."]
    results = scores["results"]
    assert results["protocol"] == "official_f1" and results["n"] == 199 and results["headline"] == "overall"
    cat5 = [json.loads(p.read_text()) for p in (run.dir / "questions").glob("*.json")]
    cat5 = [t for t in cat5 if t["qtype"] == "adversarial"]
    assert len(cat5) == 47 and all(t["judge"]["calls"] == [] for t in cat5)
    assert all(t["judge"]["score"] == (1.0 if t["meta"]["cat5_not_mentioned_option"] == "a" else 0.0) for t in cat5)
    assert all(t["meta"]["cat5_options"]["a"] in t["answer"]["request"]["messages"][0]["content"] for t in cat5)
    # The exported file, re-aggregated by the authors' script, gives the reported numbers.
    export = scores["official_format_export"]
    assert export["model_key"] == "fake-reader_supermemory"
    assert_matches_official_stats(run_recheck(export), results)


def test_end_to_end_offline_mem0_judge_on_a_subset(tmp_path):
    def responder(body):
        prompt = body["messages"][-1]["content"]
        if "Your task is to label an answer" in prompt:
            return '{"label": "CORRECT"}' if len(prompt) % 2 == 0 else '{"label": "WRONG"}'
        return "1. Nothing relevant.\nAnswer: it was in May 2023"

    cfg = {"protocol": "llm_judge_mem0", "judge_runs": 2}
    run, _sm, llm = offline_run(tmp_path, "locomo-j", cfg, responder, max_units=2, max_questions_per_unit=15)
    plan = json.loads((run.dir / "plan.json").read_text())
    assert plan["n_questions"] == 30 and all(q["qtype"] != "adversarial" for q in plan["questions"])
    report = verify_run(run.dir, LoCoMo(cfg, None).aggregate)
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
    assert exported["bricks"]["task_set"]["config"]["protocol"] == "llm_judge_mem0"

    judge_bodies = [b for b in llm.requests if "Your task is to label an answer" in b["messages"][-1]["content"]]
    assert len(judge_bodies) == 60 and len(llm.requests) == 90
    assert all(b["model"] == "gpt-4o-mini" and b["temperature"] == 0.0 and b["response_format"] == {"type": "json_object"}
               and set(b) == {"model", "messages", "temperature", "response_format"} for b in judge_bodies)
    assert all("Generated answer: it was in May 2023\n" in b["messages"][0]["content"] for b in judge_bodies)
    trace = json.loads(next((run.dir / "questions").glob("*.json")).read_text())
    assert trace["hypothesis"] == "it was in May 2023" and len(trace["judge"]["calls"]) == 2
    assert trace["judge"]["label"] in ([1, 1], [0, 0]) and trace["judge"]["score"] in (0.0, 1.0)

    scores = json.loads((run.dir / "scores.json").read_text())
    assert "NOT THE OFFICIAL LoCoMo METRIC" in scores["deviations_from_official_protocol"][0]
    results = scores["results"]
    assert results["protocol"] == "llm_judge_mem0" and results["n"] == 30 and results["judge_runs"] == 2
    assert results["llm_judge_accuracy_per_run"][0] == results["llm_judge_accuracy_per_run"][1] == results["llm_judge_accuracy_mean"]
    exported = json.loads((run.dir / scores["official_format_export"]["files"][0]).read_text())
    assert sorted(exported) == ["0", "1"] and all(len(v) == 15 for v in exported.values())
    assert set(exported["0"][0]) == {"question", "answer", "response", "category"}
