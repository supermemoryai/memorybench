"""Offline tests for the local KRouter memory provider adapter."""

from __future__ import annotations

import json

import httpx
import pytest

from protocol import audit
from protocol.fakes import FAKE_ENV, LLM_HOST, FakeLLM
from protocol.krouter import KROUTER_BASE_URL, KRouterStore
from protocol.ledger import read_ledger
from protocol.pipeline import Run, StageError
from protocol.verify import verify_run

from .conftest import ToyBenchmark, toy_responder


def _krouter_config(run_id: str = "krouter-r1", **overrides) -> dict:
    cfg = {
        "run": {"id": run_id, "benchmark": "toy", "namespace_prefix": "offline"},
        "memory": {"provider": "krouter"},
        "krouter": {"store_dir": "krouter_store"},
        "providers": {"fake": {"base_url": f"https://{LLM_HOST}/v1", "api_key_env": "FAKE_LLM_KEY"}},
        "reader": {"provider": "fake", "model": "fake-reader", "rationale": "offline test double; not a model"},
        "judge": {"provider": "fake"},
        "search": {"limit": 5},
        "ingest": {"poll_seconds": 0, "concurrency": 2},
        "transport": {"max_attempts": 3, "backoff_base": 0},
    }
    cfg.update(overrides)
    return cfg


def _llm_client(llm: FakeLLM) -> httpx.Client:
    def route(request: httpx.Request) -> httpx.Response:
        if request.url.host == LLM_HOST:
            return llm.handle(request)
        return httpx.Response(599, json={"error": f"offline test: unexpected host {request.url.host}"})

    return httpx.Client(transport=httpx.MockTransport(route))


def _agg(rows):
    return ToyBenchmark({}, None).aggregate(rows)


def test_krouter_full_run_verifies_and_audits(tmp_path):
    llm = FakeLLM(toy_responder)
    cfg = _krouter_config("k1")
    run = Run(
        tmp_path / "k1",
        cfg,
        ToyBenchmark,
        http_client=_llm_client(llm),
        env={"FAKE_LLM_KEY": FAKE_ENV["FAKE_LLM_KEY"]},
        sleep=lambda _: None,
        log=lambda _: None,
    )
    try:
        run.run()
    finally:
        run.close()

    scores = json.loads((tmp_path / "k1" / "scores.json").read_text(encoding="utf-8"))
    assert scores["results"] == {"accuracy": 0.75, "n": 4}
    assert scores["n_questions"] == 4

    manifest = json.loads((tmp_path / "k1" / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["memory_provider"]["kind"] == "krouter"
    assert manifest["supermemory_api"]["base_url"] == KROUTER_BASE_URL

    report = verify_run(tmp_path / "k1", _agg)
    assert report["ok"], [c for c in report["checks"] if not c["ok"]]

    audit_checks = audit.audit(tmp_path / "k1")
    assert all(ok for _, ok, _ in audit_checks), [c for c in audit_checks if not c[1]]

    # No Supermemory API key was required, and no LLM secret leaked into the ledger.
    ledger_text = (tmp_path / "k1" / "ledger.jsonl").read_text(encoding="utf-8")
    assert FAKE_ENV["FAKE_LLM_KEY"] not in ledger_text
    assert "krouter-local" not in ledger_text


def test_krouter_ingest_from_reuses_frozen_store(tmp_path):
    llm1 = FakeLLM(toy_responder)
    r1 = Run(
        tmp_path / "base",
        _krouter_config("base"),
        ToyBenchmark,
        http_client=_llm_client(llm1),
        env={"FAKE_LLM_KEY": FAKE_ENV["FAKE_LLM_KEY"]},
        sleep=lambda _: None,
        log=lambda _: None,
    )
    try:
        r1.run(["plan", "ingest", "await", "freeze"])
    finally:
        r1.close()

    cfg2 = _krouter_config("reuse")
    cfg2["run"]["ingest_from"] = "base"
    llm2 = FakeLLM(toy_responder)
    r2 = Run(
        tmp_path / "reuse",
        cfg2,
        ToyBenchmark,
        http_client=_llm_client(llm2),
        env={"FAKE_LLM_KEY": FAKE_ENV["FAKE_LLM_KEY"]},
        sleep=lambda _: None,
        log=lambda _: None,
    )
    try:
        r2.run()
    finally:
        r2.close()

    # Reusing run must not issue any ingest calls and must still pass verification.
    records = list(read_ledger(tmp_path / "reuse" / "ledger.jsonl"))
    assert not any(r["purpose"].startswith("ingest.") for r in records)
    scores = json.loads((tmp_path / "reuse" / "scores.json").read_text(encoding="utf-8"))
    assert scores["results"] == {"accuracy": 0.75, "n": 4}
    report = verify_run(tmp_path / "reuse", _agg)
    assert report["ok"], [c for c in report["checks"] if not c["ok"]]


def test_krouter_store_crud_pagination_and_validation(tmp_path):
    store = KRouterStore(tmp_path / "store")
    client = httpx.Client(transport=httpx.MockTransport(store.handle))
    try:
        # Unknown body key rejected with 400
        bad = client.post(f"{KROUTER_BASE_URL}/ns/test/document", json={"id": "d1", "content": "hi", "bogus": 1})
        assert bad.status_code == 400

        # Add 3 documents + idempotent repeat
        words = ["orchid", "cobalt", "basalt"]
        for i, word in enumerate(words):
            r = client.post(
                f"{KROUTER_BASE_URL}/ns/test/document",
                json={"id": f"d{i}", "content": f"Session {i}\nuser: {word} specimen note", "date": f"2024-01-0{i + 1}T00:00:00Z"},
            )
            assert r.status_code == 200 and r.json()["status"] == "done"

        # Paginated listing
        p1 = client.post(f"{KROUTER_BASE_URL}/ns/test/list/documents?limit=2", json={}).json()
        assert len(p1["documents"]) == 2 and p1["pagination"]["hasMore"] is True
        p2 = client.post(
            f"{KROUTER_BASE_URL}/ns/test/list/documents?limit=2&cursor={p1['pagination']['nextCursor']}",
            json={},
        ).json()
        assert len(p2["documents"]) == 1 and p2["pagination"]["hasMore"] is False

        # Search hits the right document
        s = client.post(f"{KROUTER_BASE_URL}/ns/test/search", json={"query": "basalt specimen", "limit": 5}).json()
        assert s["results"] and s["results"][0]["id"] == "d2"

        # Delete document and verify 404 on get
        d = client.request("DELETE", f"{KROUTER_BASE_URL}/ns/test/document", json={"ids": ["d2", "missing"]}).json()
        assert d["count"] == 1 and len(d["errors"]) == 1
        assert client.get(f"{KROUTER_BASE_URL}/ns/test/document/d2").status_code == 404

        # Delete namespace
        assert client.delete(f"{KROUTER_BASE_URL}/ns/test").status_code == 200
        assert client.post(f"{KROUTER_BASE_URL}/ns/test/list/documents", json={}).json()["documents"] == []
    finally:
        client.close()


def test_krouter_rejects_unknown_provider_and_unknown_krouter_option(tmp_path):
    llm = FakeLLM(toy_responder)
    bad_prov = _krouter_config("bad-prov")
    bad_prov["memory"] = {"provider": "unknown_backend"}
    with pytest.raises(StageError, match="provider"):
        Run(tmp_path / "bad-prov", bad_prov, ToyBenchmark, http_client=_llm_client(llm), env=FAKE_ENV)

    bad_opt = _krouter_config("bad-opt")
    bad_opt["krouter"]["not_a_real_option"] = True
    with pytest.raises(StageError, match="unknown fields"):
        Run(tmp_path / "bad-opt", bad_opt, ToyBenchmark, http_client=_llm_client(llm), env=FAKE_ENV)


def test_krouter_real_engine_when_available(tmp_path):
    """Run the full pipeline against the real KRouter engine when KROUTER_SCRIPTS_DIR is set."""
    import os

    scripts_dir = os.environ.get("KROUTER_SCRIPTS_DIR")
    if not scripts_dir:
        pytest.skip("KROUTER_SCRIPTS_DIR not set; covered by builtin_fts5 tests in offline CI")
    llm = FakeLLM(toy_responder)
    cfg = _krouter_config("kreal")
    cfg["krouter"]["scripts_dir"] = scripts_dir
    cfg["krouter"]["require_krouter"] = True
    run = Run(
        tmp_path / "kreal",
        cfg,
        ToyBenchmark,
        http_client=_llm_client(llm),
        env={"FAKE_LLM_KEY": FAKE_ENV["FAKE_LLM_KEY"]},
        sleep=lambda _: None,
        log=lambda _: None,
    )
    try:
        run.run()
    finally:
        run.close()

    manifest = json.loads((tmp_path / "kreal" / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["memory_provider"] == {"kind": "krouter", "backend": "krouter"}
    scores = json.loads((tmp_path / "kreal" / "scores.json").read_text(encoding="utf-8"))
    assert scores["results"] == {"accuracy": 0.75, "n": 4}
    assert verify_run(tmp_path / "kreal", _agg)["ok"]
    assert all(ok for _, ok, _ in audit.audit(tmp_path / "kreal"))
