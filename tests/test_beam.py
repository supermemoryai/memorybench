"""BEAM adapter: data handling, official judge parity, official aggregation parity.

Needs the pinned files (`protocol fetch`); skipped if they are absent. No network or paid calls.
Tiers whose chat files have not been fetched are skipped one by one.
"""

from __future__ import annotations

import ast
import json
import os
import random
import re
import subprocess
import sys
import tomllib
import types

import pytest
from scipy.stats import kendalltau

from protocol import official
from protocol.fakes import FAKE_ENV, FakeLLM, FakeSupermemory, fake_config, fake_http
from protocol.pipeline import Run
from protocol.verify import verify_run

CODE, CHATS = "beam_code", "beam_chats"
try:
    for _path in official.source_entry(CODE)["files"]:
        official.ensure(CODE, _path, download=False)
    for _path in official.source_entry(CHATS)["files"]:
        if _path.startswith("chats/100K/"):
            official.ensure(CHATS, _path, download=False)
except official.PinError:
    pytest.skip("pinned BEAM files not fetched", allow_module_level=True)

from benchmarks.beam import adapter as beam_mod
from benchmarks.beam.adapter import (
    ABILITIES,
    EVENT_ORDERING,
    SCORE_KEY,
    SUPERMEMORY_DOC_LIMIT_BYTES,
    TIERS,
    TRUNCATED,
    Beam,
    BeamJudgeError,
    parse_time_anchor,
    session_documents,
    sessions_of,
)

EXPECTED = {  # tier: (questions, rubric nuggets, sessions in the official chat files)
    "100K": (400, 1051, 82),
    "500K": (700, 1959, 350),
    "1M": (700, 2415, 336),
}


def _fetched(tier: str) -> bool:
    try:
        for path in official.source_entry(CHATS)["files"]:
            if path.startswith(f"chats/{tier}/"):
                official.ensure(CHATS, path, download=False)
    except official.PinError:
        return False
    return True


@pytest.fixture(scope="module", params=list(EXPECTED))
def tier(request):
    if not _fetched(request.param):
        pytest.skip(f"BEAM {request.param} files not fetched")
    return request.param


_BENCHES: dict = {}


def bench_for(tier: str, **cfg) -> Beam:
    key = (tier, tuple(sorted(cfg.items())))
    if key not in _BENCHES:
        _BENCHES[key] = Beam({"tier": tier, **cfg}, None)
    return _BENCHES[key]


@pytest.fixture(scope="module")
def bench():
    return bench_for("100K")


def raw_chat(tier: str, path: str):
    return json.loads(official.local_path(CHATS, path).read_text(encoding="utf-8"))


class Res:
    """What the harness's judge `chat` callable returns."""

    served_model, usage, seq = "gpt-4.1-mini-2025-04-14", None, 1

    def __init__(self, text: str, request: dict):
        self.text, self.request = text, request


def recording_chat(reply):
    """chat(model=, messages=, params=, tags=) that answers with reply(messages) and keeps every call."""
    calls = []

    def chat(*, model, messages, params=None, tags=None):
        calls.append({"model": model, "messages": messages, "params": params, "tags": tags})
        return Res(reply(messages), {"model": model, "messages": messages, **(params or {})})

    return chat, calls


def official_metrics(names: list[str]) -> dict:
    """The authors' functions, loaded here independently of the adapter."""
    from json_repair import repair_json
    prompt = official.load_symbols(CODE, "src/prompts.py", ["unified_llm_judge_base_prompt"])["unified_llm_judge_base_prompt"]
    return official.load_symbols(CODE, "src/evaluation/compute_metrics.py", names, inject={
        "re": re, "json": json, "List": list, "Tuple": tuple, "kendalltau": kendalltau, "repair_json": repair_json,
        "unified_llm_judge_base_prompt": prompt})


class LangchainLike:
    """A model object as the authors' code sees it: invoke(str | messages) -> object with .content."""

    def __init__(self, reply):
        self.reply, self.prompts = reply, []

    def invoke(self, prompt):
        self.prompts.append(prompt)
        messages = [{"role": "user", "content": prompt}] if isinstance(prompt, str) else prompt
        return types.SimpleNamespace(content=self.reply(messages))


def question(bench: Beam, ability: str, n: int = 0):
    _, questions = bench.load()
    return [q for q in questions if q.qtype == ability][n]


# ------------------------------------------------------------------------------------------------ data
def test_every_question_of_the_tier_is_loaded(tier):
    units, questions = bench_for(tier).load()
    n_questions, n_nuggets, _ = EXPECTED[tier]
    assert len(units) == TIERS[tier] and len(questions) == n_questions == TIERS[tier] * 20
    assert len({q.qid for q in questions}) == len(questions)
    assert sum(len(q.gold["rubric"]) for q in questions) == n_nuggets
    per_unit: dict = {}
    for q in questions:
        per_unit.setdefault(q.unit, {}).setdefault(q.qtype, []).append(q)
    assert set(per_unit) == {u.key for u in units}
    for abilities in per_unit.values():
        assert list(abilities) == ABILITIES and all(len(v) == 2 for v in abilities.values())


def test_chat_file_is_the_one_the_authors_answer_generation_reads(tier):
    source = official.local_path(CODE, "src/answer_probing_questions/answer_generation.py").read_text()
    assert 'if os.path.exists(os.path.join(chat_directory, "chat_trunecated.json")):' in source
    units, _ = bench_for(tier).load()
    pinned = official.source_entry(CHATS)["files"]
    truncated = 0
    for u in units:
        n = u.meta["conversation"]
        has_truncated = f"chats/{tier}/{n}/chat_trunecated.json" in pinned
        truncated += has_truncated
        assert u.meta["chat_file"] == f"chats/{tier}/{n}/" + ("chat_trunecated.json" if has_truncated else "chat.json")
    assert truncated == TRUNCATED[tier]
    full = Beam({"tier": tier, "chat_variant": "full"}, None)
    assert all(p.endswith("/chat.json") for p in full._chat_files.values())
    assert bool(full.deviations()) == bool(TRUNCATED[tier]) and bench_for(tier).deviations() == []


def test_one_document_per_session_in_order_with_the_session_date(tier):
    units, _ = bench_for(tier).load()
    sessions = 0
    for u in units:
        chat = raw_chat(tier, u.meta["chat_file"])
        raw_sessions = sessions_of(chat, tier)
        sessions += len(raw_sessions)
        assert len({d.id for d in u.docs}) == len(u.docs)
        assert [d.metadata["sessionNumber"] for d in u.docs] == sorted(d.metadata["sessionNumber"] for d in u.docs)
        assert {d.metadata["sessionNumber"] for d in u.docs} == set(range(1, len(raw_sessions) + 1))
        dates = [d.date for d in u.docs]
        assert dates == sorted(dates)  # conversation order is chronological in these three tiers
        assert all(re.fullmatch(r"\d{4}-\d{2}-\d{2}T00:00:00Z", d) for d in dates)
        for doc in u.docs:
            turns = raw_sessions[doc.metadata["sessionNumber"] - 1]
            anchor = turns[0][0]["time_anchor"]  # e.g. 'March-15-2024'
            # The first message is the only one in a session that carries a time anchor.
            assert sum(1 for t in turns for m in t if m.get("time_anchor")) == 1
            assert doc.date == parse_time_anchor(anchor).isoformat() + "T00:00:00Z" == doc.metadata["sessionDateISO"]
            month, day, year = anchor.split("-")
            assert doc.metadata["sessionDate"] == f"{month} {int(day)}, {year}"
            assert doc.content.startswith(f"Session date: {doc.metadata['sessionDate']}\n")
            assert len(doc.content.encode("utf-8")) <= bench_for(tier).max_doc_bytes < SUPERMEMORY_DOC_LIMIT_BYTES
    assert sessions == EXPECTED[tier][2]


def test_documents_hold_the_messages_verbatim_and_nothing_else(tier):
    """Rebuild every session from the raw chat file: role-prefixed message contents, in order. No ids,
    no question-type labels, no plan, no probing questions."""
    units, questions = bench_for(tier).load()
    assert len({u.supporting_context for u in units}) == 1 and len(units[0].supporting_context) <= 1500
    split = 0
    for u in units:
        raw_sessions = sessions_of(raw_chat(tier, u.meta["chat_file"]), tier)
        by_session: dict = {}
        for doc in u.docs:
            assert re.fullmatch(r"session-\d{3}(-part-\d{2})?", doc.id)
            assert set(doc.metadata) in ({"sessionDate", "sessionDateISO", "sessionNumber"},
                                         {"sessionDate", "sessionDateISO", "sessionNumber", "part", "parts"})
            by_session.setdefault(doc.metadata["sessionNumber"], []).append(doc)
        for number, turns in enumerate(raw_sessions, 1):
            docs = by_session[number]
            expected = "\n\n".join(f"{m['role']}: {m['content']}" for t in turns for m in t)
            header = f"Session date: {docs[0].metadata['sessionDate']}"
            if len(docs) == 1:
                assert docs[0].content == header + "\n\n" + expected
            else:
                split += 1
                bodies = []
                for i, doc in enumerate(docs, 1):
                    prefix = f"{header}\nPart {i} of {len(docs)} of this session\n\n"
                    assert doc.content.startswith(prefix) and doc.metadata["part"] == i
                    bodies.append(doc.content[len(prefix):])
                assert "\n\n".join(bodies) == expected
    assert split == {"100K": 0, "500K": 0, "1M": 2}[tier]
    # Gold stays in Question.gold; the reader request never contains it.
    q = questions[0]
    request = json.dumps(bench_for(tier).answer_request(q, "CONTEXT", None))
    assert all(nugget not in request for nugget in q.gold["rubric"])


def test_splitting_rule():
    turns = [[{"role": "user", "content": "u" * 300}, {"role": "assistant", "content": "a" * 300}] for _ in range(6)]
    header = "Session date: March 15, 2024"
    whole = session_documents(turns, header, 20_000)
    assert len(whole) == 1 and whole[0].count("user: ") == 6
    parts = session_documents(turns, header, 1_500)
    assert len(parts) == 3 and all(len(p.encode()) <= 1_500 for p in parts)
    assert all(p.count("user: ") == p.count("assistant: ") == 2 for p in parts)  # cut between turns only
    assert parts[1].startswith(header + "\nPart 2 of 3 of this session\n\n")
    # A turn that cannot fit is packed message by message; a message is never cut.
    big = [[{"role": "user", "content": "u" * 300}, {"role": "assistant", "content": "a" * 2_000}]]
    parts = session_documents(big, header, 1_500)
    assert len(parts) == 2 and parts[1].endswith("assistant: " + "a" * 2_000)
    with pytest.raises(ValueError, match="document limit"):
        session_documents([[{"role": "user", "content": "u" * SUPERMEMORY_DOC_LIMIT_BYTES}]], header, 900_000)
    with pytest.raises(ValueError):
        parse_time_anchor("2024-03-15")


def test_configuration_is_validated():
    for cfg in ({}, {"tier": "128K"}, {"tier": "100K", "chat_variant": "hf"}, {"tier": "100K", "max_doc_bytes": 2_000_000}):
        with pytest.raises(ValueError):
            Beam(cfg, None)


def test_10m_format_on_the_one_conversation_that_is_pinned():
    path = "chats/10M/1/chat_trunecated.json"
    try:
        official.ensure(CHATS, path, download=False)
    except official.PinError:
        pytest.skip("BEAM 10M conversation 1 not fetched")
    chat = raw_chat("10M", path)
    assert [list(plan) for plan in chat] == [[f"plan-{i}"] for i in range(1, 10)]  # the truncated file ends in plan 9
    sessions = sessions_of(chat, "10M")
    assert len(sessions) == 89
    docs = []
    for turns in sessions:
        day = beam_mod.session_date(turns)
        docs += session_documents(turns, f"Session date: {day.isoformat()}", beam_mod.DEFAULT_MAX_DOC_BYTES)
    assert len(docs) == 89 and max(len(d.encode()) for d in docs) < beam_mod.DEFAULT_MAX_DOC_BYTES
    # In this tier the ten plans' date ranges overlap: conversation order is not date order.
    days = [beam_mod.session_date(t) for t in sessions]
    assert days != sorted(days)
    truncated_pins = [p for p in official.source_entry(CHATS)["files"] if re.fullmatch(r"chats/10M/\d+/chat_trunecated\.json", p)]
    if len(truncated_pins) < TRUNCATED["10M"]:
        with pytest.raises(official.PinError, match="10M"):
            Beam({"tier": "10M"}, None)


# ------------------------------------------------------------------------------------- reader
def test_10m_default_matches_the_staging_manifest():
    from protocol.cli import load_config, resolve_config_path
    from protocol.ledger import canonical, sha256_text
    from protocol.pipeline import resolve_provider_config

    cfg = load_config(resolve_config_path(None, "beam", "beam10m"), "beam10m-sm-sonnet-5e5cdef")
    cfg["providers"] = {name: resolve_provider_config(p, {"OPENAI_API_KEY": "offline"})
                        for name, p in cfg["providers"].items()}
    assert sha256_text(canonical(cfg)) == "6820fa78e6c5a358178778080c65349a262b68f0754b485ccd8f9c024a06ab6e"


def test_default_and_experimental_prompts_are_explicit():
    from protocol.cli import resolve_config_path
    from protocol.ledger import sha256_text

    for preset in ("beam100k", "beam500k", "beam1m", "beam10m"):
        cfg = tomllib.loads(resolve_config_path(None, "beam", preset).read_text())
        template = beam_mod.READER_TEMPLATES[cfg["benchmark"].get("reader_prompt", "tuned")]
        # Pinned to the original 5e5cdef staging manifest.
        assert sha256_text(beam_mod.READER_SYSTEM + "\n" + template) == (
            "fd318b35b4522947cb8a944de8c4e5bdb4c7d6b58f09734e3862c8d768fe38f2")
        assert not cfg.get("recall", {}).get("profile") and cfg["search"]["limit"] == 30
    cfg = tomllib.loads(resolve_config_path(None, "beam", "beam10m-experimental").read_text())
    assert cfg["context"]["profile_sections"] == ["static"] and cfg["search"]["limit"] == 60
    assert "one concise paragraph" in beam_mod.READER_TEMPLATES[cfg["benchmark"]["reader_prompt"]]


def test_one_reader_prompt_for_every_ability(bench):
    requests = set()
    for ability in ABILITIES:
        q = question(bench, ability)
        req = bench.answer_request(q, "CONTEXT BLOCK", "PROFILE")
        assert req["params"] == {"temperature": 0, "max_tokens": 4000}
        user = req["messages"][1]["content"]
        assert user.count("CONTEXT BLOCK") == 1 and "## User profile\nPROFILE" in user and user.count(q.text) == 1
        assert ability not in json.dumps(req) or ability in q.text
        requests.add(json.dumps(req).replace(json.dumps(q.text)[1:-1], "<Q>"))
        assert bench.search_query(q) == q.text
    assert len(requests) == 1  # identical apart from the question text: nothing depends on the ability


def test_hypothesis_is_the_whole_reply(bench):
    q = question(bench, "abstention")
    assert bench.hypothesis(q, "\nfirst\nsecond\n") == "first\nsecond"


# -------------------------------------------------------------------------------------- judge
def test_judge_model_parameters_and_dispatch_come_from_the_pinned_files(bench):
    assert bench.judge_model == "gpt-4.1-mini" and bench.judge_params == {"temperature": 0}
    assert bench._dispatch == {a: f"evaluate_{a}" for a in ABILITIES}
    assert "model=gpt_llm" in official.local_path(CODE, "src/evaluation/run_evaluation.py").read_text()
    # Column order and the per-ability score key, as written in report_results.py.
    tree = ast.parse(official.local_path(CODE, "src/evaluation/report_results.py").read_text())
    columns = [ast.literal_eval(n.value) for n in ast.walk(tree) if isinstance(n, ast.Assign)
               and getattr(n.targets[0], "id", None) == "column_names"]
    assert columns == [ABILITIES]
    assert {a: "tau_norm" if a == EVENT_ORDERING else "llm_judge_score" for a in ABILITIES} == SCORE_KEY
    # The pinned prompt is the post-fix one: no question placeholder.
    assert "<question>" not in bench.judge_prompt and bench.judge_prompt.count("<rubric_item>") == 1
    assert bench.judge_prompt.count("<llm_response>") == 1
    prov = bench.provenance()
    assert prov["official_evaluation"]["commit"] == prov["dataset"]["commit"] == "b2da22eac88bb0874c64665f13457eb99835774a"
    assert prov["official_protocol"]["judge_model"] == "gpt-4.1-mini"


def test_nugget_judge_sends_the_official_prompt_once_per_nugget(bench):
    prompt = official.load_symbols(CODE, "src/prompts.py", ["unified_llm_judge_base_prompt"])["unified_llm_judge_base_prompt"]
    hypothesis = "Some answer.\nWith two lines and a <tag>."
    for ability in ABILITIES:
        if ability == EVENT_ORDERING:
            continue
        q = question(bench, ability, 1)
        chat, calls = recording_chat(lambda messages: '{"score": 1.0, "reason": "ok"}')
        outcome = bench.judge(q, hypothesis, chat)
        assert [c["messages"] for c in calls] == [
            [{"role": "user", "content": prompt.replace("<rubric_item>", nugget).replace("<llm_response>", hypothesis)}]
            for nugget in q.gold["rubric"]]
        assert all(c["model"] == "gpt-4.1-mini" and c["params"] == {"temperature": 0} for c in calls)
        assert q.text not in calls[0]["messages"][0]["content"] or q.text in hypothesis  # the judge is not shown the question
        assert outcome.score == 1.0 and len(outcome.calls) == len(q.gold["rubric"])
        assert outcome.detail["nuggets"] == [{"nugget": n, "score": 1.0, "reason": "ok"} for n in q.gold["rubric"]]
        assert outcome.detail["judge_calls"] == {"nugget": len(q.gold["rubric"]), "event_alignment": 0}


REPLIES = [  # (judge reply text, score the official parser reads from it)
    ('{"score": 1.0, "reason": "full"}', 1.0),
    ('{\n   "score": 0.5,\n   "reason": "partial {with braces}"\n}', 0.5),
    ('```json\n{"score": 0.0, "reason": "none"}\n```', 0.0),
    ('Here is my evaluation:\n{"score": 0.5, "reason": "prose first"}', 0.5),
    ('{"score": "1.0", "reason": "score as a string"}', 1.0),
    ('{"score": 0.75, "reason": "off-scale values are not clamped"}', 0.75),
    ('{"score": 1.0, "reason": "cut off', 1.0),  # not valid JSON: repaired by json_repair, as in the official code
]


def test_nugget_scores_match_the_official_function(bench):
    pytest.importorskip("json_repair")
    rng = random.Random(11)
    for ability in ABILITIES:
        if ability == EVENT_ORDERING:
            continue
        q = question(bench, ability)
        picks = [rng.choice(REPLIES) for _ in q.gold["rubric"]]
        replies = iter([text for text, _ in picks])
        chat, calls = recording_chat(lambda messages, replies=replies: next(replies))
        mine = bench.judge(q, "an answer", chat)
        replies2 = iter([text for text, _ in picks])
        model = LangchainLike(lambda messages, replies2=replies2: next(replies2))
        theirs = official_metrics([f"evaluate_{ability}"])[f"evaluate_{ability}"](
            rubric=q.gold["rubric"], llm_response="an answer", probing_question=q.text, model=model)
        assert mine.score == theirs["llm_judge_score"] == sum(s for _, s in picks) / len(picks)
        assert mine.detail["official_result"] == theirs
        assert [c["messages"][0]["content"] for c in calls] == model.prompts
        assert [n["score"] for n in mine.detail["nuggets"]] == [s for _, s in picks]


@pytest.mark.parametrize("reply", ["", "I cannot evaluate this.", '{"reason": "no score"}', '{"score": [1.0], "reason": "list"}',
                                   '[{"score": 1.0}]'])
def test_unusable_judge_reply_stops_as_the_official_driver_does(bench, reply):
    """The authors' functions raise on these; their driver then has no result for the conversation.
    The adapter does not invent a score either."""
    pytest.importorskip("json_repair")
    q = question(bench, "knowledge_update")
    fn = official_metrics(["evaluate_knowledge_update"])["evaluate_knowledge_update"]
    with pytest.raises(Exception):  # noqa: B017 - whatever the authors' function raises on a reply it cannot parse
        fn(rubric=q.gold["rubric"], llm_response="x", probing_question=q.text, model=LangchainLike(lambda m: reply))
    chat, _ = recording_chat(lambda messages: reply)
    with pytest.raises(BeamJudgeError, match=re.escape(q.qid)):
        bench.judge(q, "x", chat)


def test_without_json_repair_the_adapter_says_so_and_does_not_guess(monkeypatch):
    monkeypatch.setitem(sys.modules, "json_repair", None)  # makes `import json_repair` fail
    bench = Beam({"tier": "100K"}, None)
    assert any("json_repair is not installed" in d for d in bench.deviations())
    assert bench.provenance()["environment"]["json_repair"] == {"installed": None, "official": "0.44.1"}
    q = question(bench, "abstention")
    chat, _ = recording_chat(lambda messages: '{"score": 1.0, "reason": "valid JSON needs no repair"}')
    assert bench.judge(q, "x", chat).score == 1.0
    chat, _ = recording_chat(lambda messages: '{"score": 1.0, "reason": "cut off')
    with pytest.raises(BeamJudgeError, match="json_repair"):
        bench.judge(q, "x", chat)


def event_reply(same):
    """Judge stand-in: alignment calls get YES/NO from `same(reference, system)`, nugget calls get a score."""
    def reply(messages):
        if messages[0]["role"] == "system":
            m = re.fullmatch(r"First snippet: (.*) \n\n\s*Second snippet: (.*)\n\s*", messages[1]["content"], re.DOTALL)
            return "**YES**" if same(m.group(1), m.group(2)) else "NO"
        return '{"score": 0.5, "reason": "r"}'
    return reply


def test_event_ordering_matches_the_official_function_and_scipy(bench):
    q = question(bench, EVENT_ORDERING, 1)
    rubric = q.gold["rubric"]
    assert len(rubric) == 5
    same = lambda ref, line: bool(line) and line.split(". ", 1)[-1] == ref  # noqa: E731
    numbered = lambda items: "\n".join(f"{i}. {x}" for i, x in enumerate(items, 1))  # noqa: E731
    fn = official_metrics(["evaluate_event_ordering", "event_ordering_score", "align_with_llm", "llm_equivalence",
                           "parse_json_response"])["evaluate_event_ordering"]
    cases = {
        "perfect": (numbered(rubric), 1.0, 5),
        "reversed": (numbered(rubric[::-1]), 0.0, 15),
        "two swapped": (numbered([rubric[1], rubric[0], *rubric[2:]]), (0.8 + 1) / 2, 6),
        "intro line and blank line": ("Here is the order:\n\n" + numbered(rubric), None, 15),
        "one item missing": (numbered(rubric[:4]), None, 4),
        "nothing matches": ("first thing\nsecond thing", None, 10),
        "empty answer": ("", None, 5),
    }
    for name, (hypothesis, expected, alignment_calls) in cases.items():
        chat, calls = recording_chat(event_reply(same))
        mine = bench.judge(q, hypothesis, chat)
        model = LangchainLike(event_reply(same))
        theirs = fn(rubric=rubric, llm_response=hypothesis, probing_question=q.text, model=model)
        assert mine.score == theirs["tau_norm"], name  # the field report_results.py reads for this ability
        assert mine.detail["official_result"] == json.loads(json.dumps(theirs)), name
        assert mine.detail["judge_calls"] == {"nugget": 5, "event_alignment": alignment_calls}, name
        assert mine.detail["system_list"] == hypothesis.split("\n"), name
        # Same calls, in the same order, as the authors' code makes: alignment first, then the nuggets.
        assert [c["messages"] if len(c["messages"]) > 1 else c["messages"][0]["content"] for c in calls] == model.prompts, name
        assert all(c["model"] == "gpt-4.1-mini" and c["params"] == {"temperature": 0} for c in calls), name
        if expected is not None:
            assert mine.score == pytest.approx(expected), name
    # The alignment question is the authors' own, system prompt included.
    chat, calls = recording_chat(event_reply(same))
    bench.judge(q, rubric[0], chat)
    system, user = calls[0]["messages"]
    assert system["role"] == "system" and "You are a binary classifier." in system["content"]
    assert "If the TWO snippets describe the SAME event/fact, reply **YES**" in system["content"]
    assert user == {"role": "user", "content": f"First snippet: {rubric[0]} \n\n                       Second snippet: {rubric[0]}\n                    "}
    # Independent check of one case against scipy: an answer with an unmatched first line.
    # union = 5 reference items + the stray line; ranks as in event_ordering_score (absent -> len(union) + 1).
    chat, _ = recording_chat(event_reply(same))
    stray = bench.judge(q, "stray\n" + numbered(rubric), chat)
    tau, _ = kendalltau([1, 2, 3, 4, 5, 7], [2, 3, 4, 5, 6, 1], variant="b")
    assert stray.score == pytest.approx((tau + 1) / 2)


def test_event_ordering_rubrics_cannot_produce_an_undefined_tau(tier):
    """kendalltau is undefined (nan) only if a rank vector is constant, which needs a one-item rubric."""
    _, questions = bench_for(tier).load()
    lengths = [len(set(q.gold["rubric"])) for q in questions if q.qtype == EVENT_ORDERING]
    assert len(lengths) == TIERS[tier] * 2 and min(lengths) >= 2


# -------------------------------------------------------------------------------- aggregation
def synthetic_run(bench: Beam, seed: int, units: set | None = None):
    _, questions = bench.load()
    rng = random.Random(seed)
    rows, traces = [], []
    for q in questions:
        if units is not None and q.unit not in units:
            continue
        key = SCORE_KEY[q.qtype]
        score = rng.random() if q.qtype == EVENT_ORDERING else rng.choice([0.0, 0.25, 0.5, 2 / 3, 1.0])
        rows.append({"qid": q.qid, "qtype": q.qtype, "unit": q.unit, "score": score, "label": None})
        traces.append({"qid": q.qid, "qtype": q.qtype, "unit": q.unit, "meta": q.meta, "hypothesis": f"answer to {q.qid}",
                       "judge": {"score": score, "label": None, "calls": [],
                                 "detail": {"official_result": {key: score, "llm_judge_responses": []}}}})
    return rows, traces


class FakePandas:
    """Captures what report_results.py puts in its DataFrame, so the authors' function runs without pandas."""

    def __init__(self):
        self.frames = []

    def DataFrame(self, data, columns):
        frame = types.SimpleNamespace(data=data, columns=columns, insert=lambda *a, **k: None, to_excel=lambda *a, **k: None)
        self.frames.append(frame)
        return frame


def test_aggregation_matches_the_authors_report_function(tier, tmp_path):
    bench = bench_for(tier)
    rows, traces = synthetic_run(bench, seed=7)
    mine = bench.aggregate(rows)
    export = bench.export_official(tmp_path, traces)
    assert len(export["files"]) == 2 * TIERS[tier]
    pd = FakePandas()
    report = official.load_symbols(CODE, "src/evaluation/report_results.py", ["report_llms_accuracies"],
                                   inject={"os": os, "json": json, "pd": pd})["report_llms_accuracies"]
    report(evaluation_directory=str(tmp_path / "official" / tier), row_names=[beam_mod.OFFICIAL_EVALUATION_FILE],
           output_filename="report.xlsx")
    (frame,) = pd.frames
    assert frame.columns == ABILITIES and len(frame.data) == 1
    assert [mine["by_ability"][a]["score"] for a in ABILITIES] == frame.data[0]  # exactly, not approximately
    assert mine["average"] == sum(frame.data[0]) / 10
    assert mine["complete_tier"] and mine["n"] == len(rows) and mine["headline"] == "average"
    assert set(mine) == {"tier", "average", "by_ability", "n", "n_conversations", "complete_tier", "headline"}


def test_aggregation_matches_the_authors_script_run_as_a_subprocess(bench, tmp_path):
    """Runs the unmodified report_results.py. It needs pandas and openpyxl, which this project does not
    depend on: point BEAM_REPORT_PYTHON at an interpreter that has them, or the test is skipped."""
    python = os.environ.get("BEAM_REPORT_PYTHON", sys.executable)
    probe = subprocess.run([python, "-I", "-c", "import pandas, openpyxl"], capture_output=True)
    if probe.returncode != 0:
        pytest.skip("pandas/openpyxl not available to run report_results.py")
    rows, traces = synthetic_run(bench, seed=3)
    mine = bench.aggregate(rows)
    bench.export_official(tmp_path, traces)
    directory = tmp_path / "official" / "100K"
    script = official.local_path(CODE, "src/evaluation/report_results.py")
    subprocess.run([python, "-I", str(script), "--evaluation_directory", str(directory), "--row_names",
                    beam_mod.OFFICIAL_EVALUATION_FILE, "--output_filename", "report.xlsx"], capture_output=True, text=True, check=True)
    out = subprocess.run([python, "-I", "-c", "import json, pandas, sys; print(json.dumps(pandas.read_excel(sys.argv[1]).to_dict(orient='records')))",
                          str(directory / "report.xlsx")], capture_output=True, text=True, check=True).stdout
    (row,) = json.loads(out)
    assert row.pop("RowName") == beam_mod.OFFICIAL_EVALUATION_FILE and list(row) == ABILITIES
    for ability in ABILITIES:
        assert row[ability] == pytest.approx(mine["by_ability"][ability]["score"], abs=1e-12)
    assert sum(row.values()) / 10 == pytest.approx(mine["average"], abs=1e-12)


def test_aggregation_averages_within_a_conversation_first(bench):
    """With a partial run the official nesting matters: a conversation with one question of an ability
    weighs as much as one with two."""
    rows = [
        {"qid": "a", "qtype": "abstention", "unit": "100K-01", "score": 1.0},
        {"qid": "b", "qtype": "abstention", "unit": "100K-02", "score": 0.0},
        {"qid": "c", "qtype": "abstention", "unit": "100K-02", "score": 0.5},
        {"qid": "d", "qtype": "event_ordering", "unit": "100K-01", "score": 0.25},
    ]
    result = bench.aggregate(rows)
    assert result["by_ability"]["abstention"]["score"] == (1.0 + 0.25) / 2
    assert result["average"] == ((1.0 + 0.25) / 2 + 0.25) / 2 and result["complete_tier"] is False
    assert result["by_ability"]["event_ordering"]["metric"] == "tau_norm"


def test_export_rejects_missing_judgment(bench, tmp_path):
    _, traces = synthetic_run(bench, seed=5, units={"100K-01"})
    traces[0]["judge"] = {"label": "failed_search", "score": 0}
    with pytest.raises(beam_mod.BeamJudgeError, match="missing official result"):
        bench.export_official(tmp_path, traces)


def test_export_is_what_the_authors_evaluator_would_read(bench, tmp_path):
    units = {"100K-01", "100K-05"}
    _, traces = synthetic_run(bench, seed=5, units=units)
    export = bench.export_official(tmp_path, traces)
    assert sorted(export["files"]) == sorted(f"official/100K/{n}/{name}" for n in (1, 5) for name in
                                             (beam_mod.OFFICIAL_RESULT_FILE, beam_mod.OFFICIAL_EVALUATION_FILE))
    # report_results.py only reads files whose name contains "evaluation-results"; run_evaluation.py names its
    # output "evaluation-" + the answer file's name.
    assert "evaluation-results" in beam_mod.OFFICIAL_EVALUATION_FILE
    assert beam_mod.OFFICIAL_EVALUATION_FILE == "evaluation-" + beam_mod.OFFICIAL_RESULT_FILE
    get_rubric = official.load_symbols(CODE, "src/evaluation/run_evaluation.py", ["get_rubric"], inject={"json": json})["get_rubric"]
    by_qid = {t["qid"]: t for t in traces}
    _, questions = bench.load()
    gold = {q.qid: q for q in questions}
    for n in (1, 5):
        answers = json.loads((tmp_path / "official" / "100K" / str(n) / beam_mod.OFFICIAL_RESULT_FILE).read_text())
        evaluation = json.loads((tmp_path / "official" / "100K" / str(n) / beam_mod.OFFICIAL_EVALUATION_FILE).read_text())
        assert list(answers) == list(evaluation) == ABILITIES
        probing = official.local_path(CHATS, f"chats/100K/{n}/probing_questions/probing_questions.json")
        for ability in ABILITIES:
            for index, entry in enumerate(answers[ability]):
                qid = f"100K-{n:02d}-{ability}-{index + 1}"
                # The authors pair an answer with its rubric by position in the probing-questions file.
                assert get_rubric(str(probing), ability, index) == gold[qid].gold["rubric"] == entry["rubric"]
                assert entry["question"] == gold[qid].text and entry["llm_response"] == by_qid[qid]["hypothesis"]
                assert evaluation[ability][index][SCORE_KEY[ability]] == by_qid[qid]["judge"]["score"]


# --------------------------------------------------------------------------------- end to end
def test_end_to_end_offline_on_one_real_conversation(tmp_path):
    def responder(body):
        messages = body["messages"]
        if messages[0]["role"] == "system" and "binary classifier" in messages[0]["content"]:
            return "YES" if "ALPHA" in messages[1]["content"] else "NO"
        if "You are an expert evaluator" in messages[-1]["content"]:
            return '```json\n{"score": 0.5, "reason": "synthetic"}\n```' if "ALPHA" in messages[-1]["content"] else \
                '{"score": 0.0, "reason": "synthetic"}'
        marker = "ALPHA" if len(messages[-1]["content"]) % 2 == 0 else "BETA"
        return f"{marker} first\n{marker} second"

    cfg = fake_config("beam", "beam-offline", subset={"unit_keys": ["100K-01"]})
    cfg["benchmark"] = {"tier": "100K"}
    sm, llm = FakeSupermemory(), FakeLLM(responder)
    run = Run(tmp_path / "beam", cfg, Beam, http_client=fake_http(sm, llm), env=FAKE_ENV, sleep=lambda s: None,
              log=lambda m: None)
    try:
        run.run()
    finally:
        run.close()
    plan = json.loads((run.dir / "plan.json").read_text())
    assert plan["n_units"] == 1 and plan["n_questions"] == 20
    assert sum(len(u["docs"]) for u in plan["units"]) == sum(len(v) for v in sm.namespaces.values()) == 3
    report = verify_run(run.dir, Beam({"tier": "100K"}, None).aggregate)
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


    scores = json.loads((run.dir / "scores.json").read_text())
    assert scores["results"]["tier"] == "100K" and scores["results"]["complete_tier"] is False
    assert len(scores["results"]["by_ability"]) == 10 and scores["is_subset"] is True
    traces = [json.loads(p.read_text()) for p in sorted((run.dir / "questions").glob("*.json"))]
    n_judge_calls = 0
    for t in traces:
        assert t["hypothesis"] == t["answer"]["response_text"].strip()
        assert t["hypothesis"] in ("ALPHA first\nALPHA second", "BETA first\nBETA second")
        rubric = t["gold"]["rubric"]
        calls = t["judge"]["calls"]
        n_judge_calls += len(calls)
        nugget_calls = [c for c in calls if len(c["request"]["messages"]) == 1]
        assert len(nugget_calls) == len(rubric) == len(t["judge"]["detail"]["nuggets"])
        assert all(c["request"]["model"] == "gpt-4.1-mini" and c["request"]["temperature"] == 0
                   and set(c["request"]) == {"model", "messages", "temperature"} for c in calls)
        assert all(t["hypothesis"] in c["request"]["messages"][0]["content"] for c in nugget_calls)
        if t["qtype"] == EVENT_ORDERING:
            assert len(calls) > len(rubric)  # alignment calls as well
            assert t["judge"]["score"] == t["judge"]["detail"]["official_result"]["tau_norm"]
        else:
            assert len(calls) == len(rubric)
            assert t["judge"]["score"] == (0.5 if "ALPHA" in t["hypothesis"] else 0.0)
    judge_bodies = [b for b in llm.requests if b["model"] == "gpt-4.1-mini"]
    assert len(judge_bodies) == n_judge_calls and len(llm.requests) == n_judge_calls + 20
    export = scores["official_format_export"]
    assert all((run.dir / f).exists() for f in export["files"]) and "report_results.py" in export["recheck"]
