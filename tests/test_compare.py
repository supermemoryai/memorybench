"""Offline checks for the two-run comparison report."""
import json

import pytest

from protocol.compare import compare_runs
from protocol.context import format_context


def _search(position):
    children = [{"relation": "extends", "memory": f"Other note {i}"} for i in range(4)]
    children.insert(position - 1, {"relation": "updates", "memory": "The demo moved to Friday."})
    return [{"id": "demo", "memory": "The demo is on Tuesday.",
             "included": {"related": {"children": children}}}]


def _save(path, results, context):
    folder = path / "questions"
    folder.mkdir(parents=True)
    trace = {"qid": "demo", "qtype": "update", "status": "judged",
             "judge": {"label": "correct", "score": 1}, "hypothesis": "Friday",
             "search": {"response": {"results": results}}}
    if context is not None:
        trace["context"] = context
    (folder / "demo.json").write_text(json.dumps(trace), encoding="utf-8")


def test_compare_surfaces_missing_update_with_same_ids(tmp_path, capsys):
    near, far = _search(4), _search(5)
    assert "Friday" in format_context(near)
    assert "Friday" not in format_context(far)
    assert "Friday" in format_context(far, {"max_related": 5})
    _save(tmp_path / "a", near, format_context(near))
    _save(tmp_path / "b", far, format_context(far))
    assert compare_runs(tmp_path / "a", tmp_path / "b") == 0
    out = capsys.readouterr().out
    assert "same ids, same order): 1" in out
    assert "changed context with same IDs: 1/1" in out
    assert "[context changed] demo" in out
    assert "Friday" not in out


@pytest.mark.parametrize("second, context, expected", [
    ("demo", "same", "0/1"),
    ("demo", None, "0/0"),
    ("other", "different", "0/0"),
    ("demo", "", "1/1"),
])
def test_compare_context_denominator(tmp_path, capsys, second, context, expected):
    _save(tmp_path / "a", [{"id": "demo"}], "same")
    _save(tmp_path / "b", [{"id": second}], context)
    assert compare_runs(tmp_path / "a", tmp_path / "b") == 0
    assert f"changed context with same IDs: {expected}" in capsys.readouterr().out


@pytest.mark.parametrize("results", [[], [{"memory": "Missing ID"}]])
def test_compare_needs_identifiable_results(tmp_path, capsys, results):
    _save(tmp_path / "a", results, "before")
    _save(tmp_path / "b", results, "after")
    assert compare_runs(tmp_path / "a", tmp_path / "b") == 0
    assert "changed context with same IDs: 0/0" in capsys.readouterr().out
