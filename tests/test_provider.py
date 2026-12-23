"""Provider changes must leave the benchmark and its audit trail intact."""

import json

from protocol.ledger import read_ledger
from protocol.verify import verify_run

from .test_core import agg


def test_local_provider_survives_resume_without_cloud_or_reingest(toy):
    def local(cfg):
        cfg["run"]["memory_provider"] = "lexical"
        del cfg["supermemory"]

    run, sm, _ = toy(cfg_edit=local)
    run.run(["plan", "ingest", "await", "freeze"])
    run.close()
    resumed, other, _ = toy(cfg_edit=local)
    resumed.run()
    assert sm.requests == other.requests == []
    assert json.loads((run.dir / "scores.json").read_text())["results"]["accuracy"] == 0.75
    assert verify_run(run.dir, agg)["ok"]
    memory = [r for r in read_ledger(run.dir / "ledger.jsonl") if r["kind"] != "llm"]
    assert {r["kind"] for r in memory} == {"lexical"}
    assert sum(r["purpose"] == "ingest.add" for r in memory) == 3


def test_local_report_names_the_provider(toy):
    from protocol.report import build_report

    run, *_ = toy(cfg_edit=lambda cfg: cfg["run"].update(memory_provider="lexical"))
    run.run()
    index = build_report(run.dir, agg)
    assert "local://lexical" in index.read_text()
    assert "Supermemory Cloud" not in index.read_text()


def test_nonpositive_limit_is_rejected():
    import pytest

    from protocol.cli import main

    for value in ("0", "-2"):
        with pytest.raises(SystemExit, match="2"):
            main(["run", "-b", "longmemeval", "-r", "unsafe", "--limit", value, "--stage", "plan"])


def test_external_provider_is_installed_through_entry_point(monkeypatch, tmp_path):
    from types import SimpleNamespace
    from unittest.mock import Mock

    import pytest

    from protocol import providers

    ctx = providers.ProviderContext(Mock(), tmp_path, {"region": "example"}, Mock())
    factory = Mock(return_value=providers.Lexical(ctx.transport, tmp_path))
    discover = Mock(return_value=[SimpleNamespace(load=lambda: factory)])
    monkeypatch.setattr(providers, "entry_points", discover)
    assert isinstance(providers.create_provider("example", ctx), providers.MemoryProvider)
    discover.assert_called_once_with(group="memorybench.providers", name="example")
    factory.assert_called_once_with(ctx)
    factory.return_value = object()
    with pytest.raises(TypeError, match="MemoryProvider"):
        providers.create_provider("example", ctx)
    discover.return_value = []
    with pytest.raises(ValueError, match="found 0"):
        providers.create_provider("missing", ctx)
