"""The rules the harness claims to enforce, tested offline."""

from __future__ import annotations

import json

import pytest

from protocol.fakes import FAKE_ENV, FakeSupermemory
from protocol.ledger import Ledger, read_ledger, verify_chain
from protocol.pipeline import StageError
from protocol.transport import response_error
from protocol.verify import verify_run

from .conftest import ToyBenchmark


def agg(rows):
    return ToyBenchmark({}, None).aggregate(rows)


def test_ledger_chain_detects_tampering(tmp_path):
    path = tmp_path / "ledger.jsonl"
    led = Ledger(path)
    for i in range(5):
        led.append({"kind": "x", "n": i})
    led.close()
    assert verify_chain(path) == {"ok": True, "records": 5, "head": led.head}

    lines = path.read_text().splitlines()
    edited = json.loads(lines[2])
    edited["n"] = 99
    path.write_text("\n".join([*lines[:2], json.dumps(edited), *lines[3:]]) + "\n")
    assert not verify_chain(path)["ok"]

    path.write_text("\n".join(lines[:2] + lines[3:]) + "\n")  # a record removed
    assert not verify_chain(path)["ok"]


def test_ledger_resumes_chain(tmp_path):
    path = tmp_path / "ledger.jsonl"
    led = Ledger(path)
    led.append({"a": 1})
    led.close()
    led = Ledger(path)
    assert led.append({"a": 2}) == 2
    led.close()
    assert verify_chain(path)["ok"]


def test_full_run_scores_and_verifies(toy):
    run, sm, _llm = toy()
    run.run()
    scores = json.loads((run.dir / "scores.json").read_text())
    # q1-q3 are answerable from the stored text; q4 asks about something never said.
    assert scores["results"] == {"accuracy": 0.75, "n": 4}
    assert scores["n_questions"] == 4 and scores["n_failed_search_scored_zero"] == 0
    report = verify_run(run.dir, agg)
    assert report["ok"], [c for c in report["checks"] if not c["ok"]]
    # Only the documented surface was used.
    for req in sm.requests:
        assert set(k.lower() for k in req.headers) <= {"authorization", "content-type", "host", "accept",
                                                       "accept-encoding", "connection", "user-agent", "content-length"}
    add = next(json.loads(r.content) for r in sm.requests if r.url.path == "/ns/offline-toy-r1-alice/document")
    assert add == {"id": "s1", "content": "Session date: 2023-01-01\nuser: I adopted a cat named Miso.",
                   "date": "2023-01-01T00:00:00Z", "metadata": {"sessionDate": "2023-01-01"},
                   "supportingContext": "Chat between Alice and an assistant."}


def test_no_credentials_in_ledger(toy):
    run, _, _ = toy()
    run.run()
    text = (run.dir / "ledger.jsonl").read_text()
    for secret in FAKE_ENV.values():
        assert secret not in text


def test_documents_are_ingested_in_order_within_a_namespace(toy):
    run, sm, _ = toy()
    run.run(["plan", "ingest"])
    posted = [json.loads(r.content)["id"] for r in sm.requests if r.url.path.endswith("alice/document")]
    assert posted == ["s1", "s2"]


def test_questions_cannot_be_asked_before_freeze(toy):
    run, _, _ = toy()
    run.run(["plan", "ingest"])
    with pytest.raises(StageError, match="freeze"):
        run.answer()
    with pytest.raises(StageError, match="not fully processed"):
        run.freeze()


def test_nothing_can_be_ingested_after_freeze(toy):
    run, sm, _ = toy(run_id="frozen")
    run.run(["plan", "ingest", "await", "freeze"])
    before = len(sm.requests)
    run.ingest()  # a resumed run passes through the stage; it must not send anything
    run.await_ready()
    assert len(sm.requests) == before


def test_await_waits_until_every_document_is_processed_and_has_formed_memories(toy):
    run, _sm, _ = toy(sm=FakeSupermemory(polls_until_done=3))
    run.run(["plan", "ingest", "await", "freeze"])
    polls = [r for r in read_ledger(run.dir / "ledger.jsonl") if r["purpose"] == "ingest.list"]
    assert len(polls) == 6  # two namespaces, each listed until every document reports status and dreamingStatus done
    ready = json.loads((run.dir / "ingest" / "alice.json").read_text())["ready"]["docs"]
    assert {d["status"] for d in ready.values()} == {"done"} and {d["dreamingStatus"] for d in ready.values()} == {"done"}


def test_status_listing_follows_pagination(toy):
    from protocol.types import Doc, Unit

    from .conftest import ToyBenchmark

    class Wide(ToyBenchmark):
        def load(self):
            units, questions = super().load()
            units[0] = Unit(key="alice", docs=[Doc(id=f"s{i:03d}", content=f"Session {i}\nuser: note {i}", date="2023-01-01T00:00:00Z")
                                               for i in range(250)] + units[0].docs)
            return units, questions

    run, _sm, _ = toy()
    run.bench = Wide({}, None)
    run.run(["plan", "ingest", "await", "freeze"])
    lists = [r for r in read_ledger(run.dir / "ledger.jsonl") if r["purpose"] == "ingest.list" and "alice" in r["request"]["url"]]
    assert len(lists) == 3  # 252 documents at 100 per page
    assert len(json.loads((run.dir / "ingest" / "alice.json").read_text())["ready"]["docs"]) == 252


def test_transient_search_error_is_retried_and_logged(toy):
    run, _, _ = toy(sm=FakeSupermemory(fail_plan=[(r"/search$", 503)]))
    run.run()
    searches = [r for r in read_ledger(run.dir / "ledger.jsonl") if r["purpose"] == "search"]
    assert len(searches) == 5  # four questions, one of them tried twice
    assert sorted(r["response"]["status"] for r in searches) == [200, 200, 200, 200, 503]
    assert json.loads((run.dir / "scores.json").read_text())["results"]["accuracy"] == 0.75
    assert verify_run(run.dir, agg)["ok"]


@pytest.mark.parametrize("status,attempts", [(401, 1), (429, 3), (503, 3)])
def test_failed_search_stops_scoring_and_only_retries_missing_question(toy, status, attempts):
    run, sm, llm = toy(sm=FakeSupermemory(fail_plan=[(r"/search$", status)] * attempts),
                       cfg_edit=lambda c: c.update(answer={"concurrency": 1}))
    with pytest.raises(StageError, match="q1"):
        run.run()
    assert not (run.dir / "scores.json").exists()
    assert len(llm.requests) == 3
    assert not verify_run(run.dir, agg)["ok"]
    before = len(sm.requests)
    run.run()
    assert len(sm.requests) == before + 1
    assert json.loads((run.dir / "scores.json").read_text())["results"] == {"n": 4, "accuracy": 0.75}
    assert verify_run(run.dir, agg)["ok"]


@pytest.mark.parametrize("stage,payload", [
    ("answer", {"error": {"code": 503}}),
    ("answer", {"content": [{"type": "thinking", "thinking": "unfinished"}]}),
    ("answer", {"choices": [{"message": {"content": ""}}]}),
    ("answer", {"choices": [{"finish_reason": "error", "message": {"content": "partial"}}]}),
    ("judge", {"error": {"code": 429}}),
    ("judge", {"choices": []}),
])
def test_provider_error_inside_http_success_is_resumable(toy, monkeypatch, stage, payload):
    import httpx

    run, sm, llm = toy()
    original = llm.handle

    def fail(request):
        if json.loads(request.content)["model"] == ("fake-reader" if stage == "answer" else "toy-judge"):
            return httpx.Response(200, json=payload)
        return original(request)

    monkeypatch.setattr(llm, "handle", fail)
    with pytest.raises(StageError, match="failed"):
        run.run()
    assert not (run.dir / "scores.json").exists()
    assert all(r["error"] for r in read_ledger(run.dir / "ledger.jsonl") if r["purpose"] == stage)
    monkeypatch.setattr(llm, "handle", original)
    run.run()
    assert sum(r.url.path.endswith("/search") for r in sm.requests) == 4
    assert verify_run(run.dir, agg)["ok"]


def test_failure_of_optional_profile_preserves_successful_search(toy):
    run, sm, _ = toy(sm=FakeSupermemory(fail_plan=[(r"/profile$", 401)]),
                     cfg_edit=lambda c: c.update(recall={"profile": True}))
    with pytest.raises(StageError):
        run.run()
    run.run()
    assert sum(r.url.path.endswith("/search") for r in sm.requests) == 4
    assert verify_run(run.dir, agg)["ok"]


@pytest.mark.parametrize("stage", ["answer", "judge", "score"])
def test_partial_resume_checks_settings_before_calls(toy, stage):
    run, sm, llm = toy()
    run.run(["plan", "ingest", "await", "freeze"])
    def change(cfg):
        if stage == "judge":
            cfg["benchmark"] = {"judge_model_override": "other"}
            cfg["judge"]["override_rationale"] = "test"
        else:
            cfg["reader"]["model"] = "other"
    resumed, _, _ = toy(sm=sm, llm=llm, cfg_edit=change)
    with pytest.raises(StageError, match="configuration differs"):
        resumed.run([stage])
    assert not llm.requests


def test_verify_rejects_legacy_failed_search_and_edited_manifest(toy):
    run, _, _ = toy()
    run.run()
    path = run.dir / "questions" / "q4.json"
    trace = json.loads(path.read_text())
    trace["judge"]["label"] = "failed_search"
    path.write_text(json.dumps(trace))
    assert not verify_run(run.dir, agg)["ok"]
    trace["judge"]["label"] = False
    path.write_text(json.dumps(trace))
    manifest = run.dir / "manifest.json"
    data = json.loads(manifest.read_text())
    data["config"]["reader"]["model"] = "other"
    manifest.write_text(json.dumps(data))
    failed = [c for c in verify_run(run.dir, agg)["checks"] if not c["ok"]]
    assert any("manifest hash" in c["check"] for c in failed)
    assert any("reader model" in c["detail"] for c in failed)


def test_completed_questions_are_never_asked_again(toy):
    run, _, llm = toy()
    run.run()
    n = len(llm.requests)
    run.answer()
    run.judge()
    assert len(llm.requests) == n


def test_resuming_with_a_different_config_is_refused(toy, tmp_path):
    run, _, _ = toy()
    run.run(["plan"])
    run2, _, _ = toy(cfg_edit=lambda c: c["search"].update(limit=50), run_dir=run.dir)
    with pytest.raises(StageError, match="configuration differs"):
        run2.plan()


def test_model_choice_requires_a_written_rationale(toy):
    with pytest.raises(StageError, match="rationale"):
        toy(cfg_edit=lambda c: c["reader"].pop("rationale"))


def test_undocumented_search_fields_are_refused(toy):
    with pytest.raises(StageError, match="documented search body"):
        toy(cfg_edit=lambda c: c["search"].update(referenceDate="2023-01-01"))


def test_verify_catches_an_edited_trace(toy):
    run, _, _ = toy()
    run.run()
    path = run.dir / "questions" / "q4.json"
    trace = json.loads(path.read_text())
    trace["judge"]["score"], trace["judge"]["label"] = 1.0, True  # flip a wrong answer to correct
    path.write_text(json.dumps(trace))
    report = verify_run(run.dir, agg)
    assert not report["ok"]
    assert any("recomputed" in c["check"] and not c["ok"] for c in report["checks"])


def test_verify_catches_an_edited_answer(toy):
    run, _, _ = toy()
    run.run()
    path = run.dir / "questions" / "q4.json"
    trace = json.loads(path.read_text())
    trace["answer"]["response_text"] = "You drive a Volvo."
    path.write_text(json.dumps(trace))
    assert not verify_run(run.dir, agg)["ok"]


def test_verify_catches_a_dropped_question(toy):
    run, _, _ = toy()
    run.run()
    (run.dir / "questions" / "q4.json").unlink()
    assert not verify_run(run.dir, agg)["ok"]


def test_subset_runs_are_labelled_partial(toy):
    run, _, _ = toy(cfg_edit=lambda c: c["run"].update(subset={"unit_keys": ["bob"]}))
    run.run()
    manifest = json.loads((run.dir / "manifest.json").read_text())
    assert manifest["is_subset"] and any("PARTIAL RUN" in d for d in manifest["deviations_from_official_protocol"])
    assert json.loads((run.dir / "scores.json").read_text())["n_questions"] == 2


def test_anthropic_reader_goes_through_the_ledger(tmp_path):
    httpx2 = pytest.importorskip("httpx2")  # the HTTP library the Anthropic SDK is built on

    seen = []

    def handler(request):
        body = json.loads(request.content)
        seen.append(body)
        if len(seen) == 1:
            return httpx2.Response(529, json={"type": "error", "error": {"type": "overloaded_error", "message": "busy"}})
        return httpx2.Response(200, json={
            "id": "msg_1", "type": "message", "role": "assistant", "model": body["model"],
            "content": [{"type": "thinking", "thinking": "", "signature": "s"},
                        {"type": "text", "text": body["messages"][0]["content"].split("\n\nQUESTION:")[0]}],
            "stop_reason": "end_turn", "stop_sequence": None, "usage": {"input_tokens": 5, "output_tokens": 5}})

    def edit(cfg):
        cfg["providers"]["claude"] = {"type": "anthropic", "api_key_env": "FAKE_LLM_KEY"}
        cfg["reader"] = {"provider": "claude", "model": "claude-sonnet-5-5", "rationale": "test",
                         "params": {"max_tokens": 16000}, "drop_params": ["temperature"]}
        cfg["answer"] = {"concurrency": 1}

    from protocol.fakes import FakeLLM, fake_http
    from protocol.pipeline import Run

    from .conftest import toy_responder

    sm, llm = FakeSupermemory(), FakeLLM(toy_responder)
    from protocol.fakes import fake_config

    cfg = fake_config("toy", "claude-run")
    edit(cfg)
    run = Run(tmp_path / "claude-run", cfg, ToyBenchmark, http_client=fake_http(sm, llm), env=FAKE_ENV,
              provider_http={"claude": httpx2.Client(transport=httpx2.MockTransport(handler))},
              sleep=lambda s: None, log=lambda m: None)
    try:
        run.run()
    finally:
        run.close()
    assert all("temperature" not in b for b in seen)  # current Claude models reject sampling parameters
    assert all(b["model"] == "claude-sonnet-5-5" and b["max_tokens"] == 16000 for b in seen)
    answers = [r for r in read_ledger(run.dir / "ledger.jsonl") if r["purpose"] == "answer"]
    assert [r["response"]["status"] for r in answers].count(529) == 1 and len(answers) == 5
    assert all(r["request"]["headers"].get("authorization", "<redacted>") == "<redacted>" for r in answers)
    assert FAKE_ENV["FAKE_LLM_KEY"] not in (run.dir / "ledger.jsonl").read_text()
    assert json.loads((run.dir / "scores.json").read_text())["results"]["accuracy"] == 0.75
    assert verify_run(run.dir, agg)["ok"]


def test_second_run_can_reuse_a_frozen_store(toy, tmp_path):
    first, sm, llm = toy(run_id="base")
    first.run()
    adds = sum(1 for r in sm.requests if r.method == "POST" and r.url.path.endswith("/document"))

    def edit(cfg):
        cfg["run"]["ingest_from"] = "base"
        cfg["reader"]["model"] = "another-reader"

    second, _, _ = toy(run_id="second", sm=sm, llm=llm, cfg_edit=edit)
    second.run()
    assert sum(1 for r in sm.requests if r.method == "POST" and r.url.path.endswith("/document")) == adds  # no re-ingestion
    manifest = json.loads((second.dir / "manifest.json").read_text())
    assert manifest["store"]["ingest_from"] == "base"
    trace = json.loads((second.dir / "questions" / "q1.json").read_text())
    assert trace["namespace"] == "offline-toy-base-alice" and trace["answer"]["request"]["model"] == "another-reader"
    report = verify_run(second.dir, agg)
    assert report["ok"], [c for c in report["checks"] if not c["ok"]]
    assert verify_run(first.dir, agg)["ok"]


def test_store_cannot_be_reused_before_it_is_frozen(toy):
    first, sm, llm = toy(run_id="base")
    first.run(["plan", "ingest"])
    second, _, _ = toy(run_id="second", sm=sm, llm=llm, cfg_edit=lambda c: c["run"].update(ingest_from="base"))
    with pytest.raises(StageError, match="frozen first"):
        second.plan()


def test_rejudging_reuses_recorded_answers_without_asking_again(toy):
    first, sm, llm = toy(run_id="base")
    first.run()
    searches, completions = sum(r.url.path.endswith("/search") for r in sm.requests), len(llm.requests)

    def edit(cfg):
        cfg["run"]["answers_from"] = "base"
        del cfg["reader"]  # inherited from the answering run

    second, _, _ = toy(run_id="rejudge", sm=sm, llm=llm, cfg_edit=edit)
    second.run()
    assert sum(r.url.path.endswith("/search") for r in sm.requests) == searches
    assert len(llm.requests) == completions + 4  # four judge calls, no reader calls
    a, b = (json.loads((r.dir / "questions" / "q2.json").read_text()) for r in (first, second))
    assert a["answer"] == b["answer"] and a["search"] == b["search"] and b["answers_from"] == "base"
    report = verify_run(second.dir, agg)
    assert report["ok"], [c for c in report["checks"] if not c["ok"]]
    assert json.loads((second.dir / "scores.json").read_text())["results"] == {"accuracy": 0.75, "n": 4}


def test_rejudging_run_cannot_change_the_reader(toy):
    first, sm, llm = toy(run_id="base")
    first.run()

    def edit(cfg):
        cfg["run"]["answers_from"] = "base"
        cfg["reader"]["model"] = "something-else"

    second, _, _ = toy(run_id="rejudge", sm=sm, llm=llm, cfg_edit=edit)
    with pytest.raises(StageError, match="cannot change the reader"):
        second.plan()


def test_html_report_is_built_from_the_run_directory(toy):
    from protocol.report import build_report

    run, _, _ = toy()
    run.run()
    index = build_report(run.dir, agg)
    text = index.read_text()
    assert "0.75" in text and "FAIL" not in text and text.count("pass</span>") >= 10
    page = (run.dir / "report" / "q" / "q4.html").read_text()
    assert "What car do I drive?" in page and "Volvo" in page and "Judge response" in page
    assert "sm_fake_key" not in text + page


def _with_reference_date(c):
    c["supermemory"].update(reference_date="question", reference_date_rationale="histories are dated 2023")


@pytest.mark.parametrize("enable", [True, False])
def test_frozen_store_allows_only_search_date_changes(toy, enable):
    first, sm, llm = toy(run_id="base", cfg_edit=None if enable else _with_reference_date)
    first.run()
    offset = len(sm.requests)

    def replay(config):
        config["run"]["ingest_from"] = "base"
        if enable:
            _with_reference_date(config)

    second, _, _ = toy(run_id="next", sm=sm, llm=llm, cfg_edit=replay)
    second.run()
    new = sm.requests[offset:]
    assert not any(req.method != "GET" and not req.url.path.endswith("/search") for req in new)
    headers = [req.headers.get("x-supermemory-reference-date") for req in new if req.url.path.endswith("/search")]
    assert len(headers) == 4 and all(bool(header) == enable for header in headers)
    assert verify_run(second.dir, agg)["ok"]

    for section, field, replacement in (("supermemory", "base_url", "https://other.invalid"),
                                        ("run", "namespace_prefix", "other"), ("ingest", "body", {"dreaming": "off"})):
        def changed(config, section=section, field=field, replacement=replacement):
            replay(config)
            config[section][field] = replacement
        with pytest.raises(StageError, match=r"different provider|differs from what run"):
            toy(run_id=field, sm=sm, llm=llm, cfg_edit=changed)[0].plan()


def test_tool_agent_requires_a_usable_choice_but_accepts_calls_without_text():
    def error(body):
        return response_error("tool-agent", "tool-turn", body)

    assert error({"choices": []})
    assert error({"choices": [{"finish_reason": "error", "message": {"content": "a"}}]})
    assert error({"choices": [{"message": {"error": "failed"}}]})
    assert error({"choices": [{"message": {"content": "", "tool_calls": [{}]}}]})
    assert error({"choices": [{"message": {"content": ""}}]})
    assert error({"choices": [{"message": {"refusal": "I can't answer"}}]}) is None
    assert error({"choices": [{"message": {"content": "done"}}]}) is None
    call = {"id": "a", "type": "function", "function": {"name": "read", "arguments": "{}"}}
    assert error({"choices": [{"message": {"content": None, "tool_calls": [call]}}]}) is None


def test_reference_date_header_is_opt_in_declared_and_only_on_search(toy):
    run, sm, _ = toy(cfg_edit=_with_reference_date)
    run.run()
    manifest = json.loads((run.dir / "manifest.json").read_text())
    assert manifest["supermemory_api"]["undocumented_search_headers"] == ["x-supermemory-reference-date"]
    assert any("x-supermemory-reference-date" in d for d in manifest["deviations_from_official_protocol"])
    for req in sm.requests:
        sent = req.headers.get("x-supermemory-reference-date")
        if req.url.path.endswith("/search"):
            # The toy data has no question date, so the latest document date of the namespace is used.
            assert sent == ("2023-02-01T00:00:00Z" if "alice" in req.url.path else "2023-03-01T00:00:00Z")
        else:
            assert sent is None
    trace = json.loads((run.dir / "questions" / "q1.json").read_text())
    assert trace["search"]["reference_date"] == {
        "header": "x-supermemory-reference-date", "value": "2023-02-01T00:00:00Z",
        "source": "date of the latest document in the namespace"}
    report = verify_run(run.dir, agg)
    assert report["ok"], [c for c in report["checks"] if not c["ok"]]


def test_reference_date_needs_a_rationale(toy):
    with pytest.raises(StageError, match="reference_date_rationale"):
        toy(cfg_edit=lambda c: c["supermemory"].update(reference_date="question"))


def test_verify_rejects_an_undeclared_header(toy):
    run, _, _ = toy(cfg_edit=_with_reference_date)
    run.run()
    path = run.dir / "manifest.json"
    manifest = json.loads(path.read_text())
    manifest["supermemory_api"]["undocumented_search_headers"] = []  # pretend the run declared nothing
    path.write_text(json.dumps(manifest))
    report = verify_run(run.dir, agg)
    assert any("headers" in c["check"] and not c["ok"] for c in report["checks"])


def test_verify_catches_a_reference_date_edited_in_a_trace(toy):
    run, _, _ = toy(cfg_edit=_with_reference_date)
    run.run()
    path = run.dir / "questions" / "q1.json"
    trace = json.loads(path.read_text())
    trace["search"]["reference_date"]["value"] = "2023-01-15T00:00:00Z"
    path.write_text(json.dumps(trace))
    assert not verify_run(run.dir, agg)["ok"]


def test_failed_document_is_posted_again_and_logged(toy):
    run, _sm, _ = toy(sm=FakeSupermemory(failing_docs={"s2": 2}))
    run.run(["plan", "ingest", "await", "freeze", "answer", "judge", "score"])
    rec = json.loads((run.dir / "ingest" / "alice.json").read_text())
    assert [r["n"] for r in rec["reposts"]] == [1, 2] and {r["id"] for r in rec["reposts"]} == {"s2"}
    adds = [r for r in read_ledger(run.dir / "ledger.jsonl") if r["purpose"] == "ingest.add" and r["tags"].get("doc") == "s2"]
    assert len(adds) == 3 and len({json.dumps(r["request"]["body"], sort_keys=True) for r in adds}) == 1  # identical each time
    assert rec["ready"]["docs"]["s2"]["status"] == "done"
    assert verify_run(run.dir, agg)["ok"]


def test_document_that_keeps_failing_stops_the_run(toy):
    run, _sm, _ = toy(sm=FakeSupermemory(failing_docs={"s2": 99}))
    with pytest.raises(StageError, match="failed processing after 3 re-post"):
        run.run(["plan", "ingest", "await"])


def test_context_shows_event_dates_only_when_they_add_something():
    from protocol.context import format_context

    def mem(text, doc, event):
        return {"memory": text, "metadata": {"sessionDate": "1 May, 2023", "temporalContext": {"documentDate": doc, "eventDate": event}}}

    out = format_context([
        mem("same day", "2023-05-01", ["2023-05-01"]),
        mem("earlier", "2023-05-01", ["2023-04-28"]),
        mem("a week", "2023-05-01", ["2023-04-24", "2023-04-25", "2023-04-26"]),
        mem("two days", "2023-05-01", ["2023-04-20", "2023-04-27"]),
        mem("none", "2023-05-01", None),
    ]).splitlines()
    assert out[1] == "[M1] (session date: 1 May, 2023) same day"
    assert out[2] == "[M2] (session date: 1 May, 2023; event date: 2023-04-28) earlier"
    assert out[3] == "[M3] (session date: 1 May, 2023; event dates: 2023-04-24 to 2023-04-26) a week"
    assert out[4] == "[M4] (session date: 1 May, 2023; event dates: 2023-04-20, 2023-04-27) two days"
    assert out[5] == "[M5] (session date: 1 May, 2023) none"
    off = format_context([mem("earlier", "2023-05-01", ["2023-04-28"])], {"event_dates": False})
    assert "event date" not in off


def test_context_shows_flags_related_memories_and_document_summaries():
    from protocol.context import format_context

    meta = {"sessionDate": "1 May, 2023", "sessionDateISO": "2023-05-01T00:00:00Z",
            "temporalContext": {"documentDate": "2023-05-01", "eventDate": ["2023-05-01"]}}
    old = {"id": "a", "relation": "updates", "memory": "Lives in Paris.",
           "metadata": {"sessionDate": "1 March, 2023", "temporalContext": {"documentDate": "2023-03-01", "eventDate": None}}}
    out = format_context([
        {"memory": "Lives in Lisbon.", "metadata": meta, "isInference": True, "isLatest": True,
         "included": {"related": {"parents": [old, old], "children": [], "siblings": [{"relation": "extends", "memory": "Lives in Lisbon."},
                                                                                     {"relation": "extends", "memory": "Works at a bank.", "metadata": meta}]},
                      "document": {"id": "d1", "summary": "A chat  about moving.", "metadata": meta}}},
        {"chunk": "user: I moved.", "metadata": meta, "isInference": False, "isLatest": True,
         "included": {"document": {"id": "d1", "summary": "A chat  about moving.", "metadata": meta}}},
    ])
    assert out.splitlines() == [
        "## Memories",
        "[M1] (session date: 1 May, 2023; inferred) Lives in Lisbon.",
        "    - version of this that the memory above replaced (session date: 1 March, 2023): Lives in Paris.",
        "    - related memory (session date: 1 May, 2023): Works at a bank.",
        "",
        "## Conversation excerpts",
        "[E1] (session date: 1 May, 2023)",
        "user: I moved.",
        "",
        "## Summaries of the sessions these items come from",
        "[S1] (session date: 1 May, 2023) A chat about moving.",
    ]


def test_wait_for_each_processes_one_document_before_sending_the_next(toy):
    def edit(cfg):
        cfg.setdefault("ingest", {}).update({"wait_for_each": True, "wait_poll_seconds": 0.05})

    run, _sm, _ = toy(sm=FakeSupermemory(polls_until_done=2), cfg_edit=edit)
    run.run()
    alice = [(r["purpose"], r["tags"].get("doc")) for r in read_ledger(run.dir / "ledger.jsonl")
             if r["tags"].get("unit") == "alice" and r["purpose"] in ("ingest.add", "ingest.status")]
    assert alice == [("ingest.add", "s1"), ("ingest.status", "s1"), ("ingest.status", "s1"),
                     ("ingest.add", "s2"), ("ingest.status", "s2"), ("ingest.status", "s2")]
    rec = json.loads((run.dir / "ingest" / "alice.json").read_text())
    assert all(d.get("ready_at") for d in rec["docs"])
    assert verify_run(run.dir, agg)["ok"]


def test_max_in_flight_bounds_how_many_documents_are_processing(toy):
    from protocol.types import Doc, Unit

    from .conftest import ToyBenchmark

    class Wide(ToyBenchmark):
        def load(self):
            units, questions = super().load()
            units[0] = Unit(key="alice", docs=[Doc(id=f"s{i:02d}", content=f"Session {i}\nuser: note {i}", date="2023-01-01T00:00:00Z")
                                               for i in range(6)] + units[0].docs)
            return units, questions

    def edit(cfg):
        cfg.setdefault("ingest", {}).update({"max_in_flight": 3, "wait_poll_seconds": 0.05})

    run, _sm, _ = toy(cfg_edit=edit)
    run.bench = Wide({}, None)
    run.run(["plan", "ingest", "await", "freeze"])
    seq = [(r["purpose"], r["tags"].get("doc")) for r in read_ledger(run.dir / "ledger.jsonl")
           if r["tags"].get("unit") == "alice" and r["purpose"] in ("ingest.add", "ingest.status")]
    posted, ready, worst = [], set(), 0
    for purpose, doc in seq:
        if purpose == "ingest.add":
            posted.append(doc)
            worst = max(worst, len([d for d in posted if d not in ready]))
        else:
            ready.add(doc)  # the test double reports done on the first status request
    assert worst == 3 and len(posted) == 8
    rec = json.loads((run.dir / "ingest" / "alice.json").read_text())
    assert all(d.get("ready_at") for d in rec["docs"])


def test_stuck_document_is_deleted_and_posted_again(toy):
    from protocol.types import Doc, Unit

    from .conftest import ToyBenchmark

    class Wide(ToyBenchmark):
        def load(self):
            units, questions = super().load()
            units[0] = Unit(key="alice", docs=[Doc(id=f"s{i:02d}", content=f"Session {i}\nuser: note {i}", date="2023-01-01T00:00:00Z")
                                               for i in range(6)] + units[0].docs)
            return units, questions

    def edit(cfg):
        cfg.setdefault("ingest", {}).update({"max_in_flight": 3, "stuck_minutes": 0, "wait_poll_seconds": 0.05})

    run, sm, _ = toy(sm=FakeSupermemory(stuck_docs={"s01": 1}), cfg_edit=edit)
    run.bench = Wide({}, None)
    run.run()
    rec = json.loads((run.dir / "ingest" / "alice.json").read_text())
    assert [(r["id"], r["reason"]) for r in rec["reposts"]] == [("s01", "stuck in queued")]
    assert [doc_id for _, doc_id in sm.deleted] == ["s01"]
    ledger = read_ledger(run.dir / "ledger.jsonl")
    assert [r["request"]["body"] for r in ledger if r["purpose"] == "ingest.delete"] == [{"ids": ["s01"]}]
    assert all(d.get("ready_at") for d in rec["docs"]) and len(rec["docs"]) == 8
    assert verify_run(run.dir, agg)["ok"]


def test_document_stuck_for_good_stops_the_run(toy):
    def edit(cfg):
        cfg.setdefault("ingest", {}).update({"max_in_flight": 1, "stuck_minutes": 0, "wait_poll_seconds": 0.05})

    run, _sm, _ = toy(sm=FakeSupermemory(stuck_docs={"s2": 99}), cfg_edit=edit)
    with pytest.raises(StageError, match="stuck in queued after 3 re-post"):
        run.run(["plan", "ingest"])


def test_openrouter_falls_back_to_direct_openai_without_false_deviation(tmp_path):
    from protocol.fakes import FakeLLM, FakeSupermemory, fake_config, fake_http
    from protocol.pipeline import Run

    from .conftest import ToyBenchmark, toy_responder

    cfg = fake_config("toy", "fallback-1")
    cfg["providers"]["openai"] = {
        "type": "openai_compatible",
        "base_url": "https://openrouter.ai/api/v1",
        "api_key_env": "OPENROUTER_API_KEY",
        "model_prefix": "openai/",
        "rpm": 60,
    }
    env_direct = {"FAKE_SM_KEY": "sm-key", "FAKE_LLM_KEY": "llm-key", "OPENAI_API_KEY": "openai-key"}
    sm, llm = FakeSupermemory(), FakeLLM(toy_responder)
    run = Run(tmp_path / "fallback-1", cfg, ToyBenchmark, http_client=fake_http(sm, llm),
              env=env_direct, sleep=lambda s: None, log=lambda m: None)
    try:
        run.run()
    finally:
        run.close()
    manifest = json.loads((run.dir / "manifest.json").read_text())
    assert manifest["config"]["providers"]["openai"]["base_url"] == "https://api.openai.com/v1"
    assert manifest["config"]["providers"]["openai"]["api_key_env"] == "OPENAI_API_KEY"
    assert "model_prefix" not in manifest["config"]["providers"]["openai"]
    assert not any("router" in d for d in manifest["deviations_from_official_protocol"])

    # Resuming with OPENROUTER_API_KEY now set refuses a silent mid-run provider switch.
    env_router = {**env_direct, "OPENROUTER_API_KEY": "or-key"}
    run2 = Run(tmp_path / "fallback-1", cfg, ToyBenchmark, http_client=fake_http(sm, llm),
               env=env_router, sleep=lambda s: None, log=lambda m: None)
    try:
        with pytest.raises(StageError, match="configuration differs"):
            run2.run(["plan"])
    finally:
        run2.close()


def test_subset_limit_caps_questions_and_units(toy):
    def edit(cfg):
        cfg["run"]["subset"] = {"limit": 2}

    run, _, _ = toy(cfg_edit=edit)
    run.run(["plan"])
    plan = json.loads((run.dir / "plan.json").read_text())
    assert plan["n_questions"] == 2
    assert plan["n_units"] == 1
    assert [u["key"] for u in plan["units"]] == ["alice"]


def test_format_profile_section_filter():
    from protocol.context import format_profile

    body = {
        "profile": {
            "static": [{"id": "m1", "memory": "lives in Austin"}],
            "dynamic": [{"id": "m2", "memory": "visiting NYC"}],
        }
    }
    both = format_profile(body)
    assert both is not None and "lives in Austin" in both and "visiting NYC" in both

    static_only = format_profile(body, sections=["static"])
    assert static_only is not None and "lives in Austin" in static_only
    assert "visiting NYC" not in static_only

    dynamic_only = format_profile(body, sections=["dynamic"])
    assert dynamic_only is not None and "visiting NYC" in dynamic_only
    assert "lives in Austin" not in dynamic_only

    with pytest.raises(ValueError, match="profile_sections"):
        format_profile(body, sections=["bogus"])



def test_static_profiles_count_as_context_but_extra_prompt_text_is_detected(toy):
    from protocol.audit import audit

    run, _, _ = toy()
    run.run()
    for i, path in enumerate((run.dir / "questions").glob("*.json")):
        trace = json.loads(path.read_text())
        profile = {"static": [{"memory": f"note {i}"}]}
        trace["profile"] = {"response": {"profile": profile}}
        message = trace["answer"]["request"]["messages"][0]
        message["content"] = message["content"].replace(
            trace["context"], f"## User profile\n### Long-term facts\n- note {i}\n\n" + trace["context"])
        path.write_text(json.dumps(trace))
    assert all(ok for _, ok, _ in audit(run.dir))
    message["content"] += "additional instruction"
    path.write_text(json.dumps(trace))
    assert not all(ok for _, ok, _ in audit(run.dir))
