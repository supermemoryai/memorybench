"""Rebuild requests and rerun official scoring offline. Never contacts a model."""

from __future__ import annotations

from dataclasses import asdict

from .context import format_context, format_profile
from .ledger import canonical, sha256_text
from .llm import ChatResult
from .types import Benchmark, Question


def plan_inputs(bench: Benchmark, manifest: dict, plan: dict) -> dict[str, Question]:
    provenance = bench.provenance()
    for key in ("dataset", "official_evaluation", "official_protocol", "free_choices"):
        if canonical(provenance.get(key)) != canonical(manifest["provenance"].get(key)):
            raise ValueError(f"recorded {key} differs from this pinned adapter")
    units, questions = bench.load()
    selected = {row["key"]: row for row in plan["units"]}
    limit = (manifest["config"]["run"].get("subset") or {}).get("max_docs_per_unit")
    for unit in units:
        if unit.key not in selected:
            continue
        docs = selected.pop(unit.key)["docs"]
        expected = [{"id": d.id, "date": d.date, "chars": len(d.content), "sha256": sha256_text(d.content),
                     "metadata": d.metadata} for d in unit.docs[:limit]]
        if canonical(docs) != canonical(expected):
            raise ValueError(f"documents differ from the pinned release for {unit.key}")
    if selected:
        raise ValueError("unknown units in the plan")
    lookup = {q.qid: q for q in questions}
    if not manifest["is_subset"] and len(lookup) != plan["n_questions"]:
        raise ValueError("a full run must cover the release")
    return lookup


def _request(cfg: dict, role: str, model: str, messages: list, params: dict) -> dict:
    provider = cfg["providers"][cfg[role]["provider"]]
    request = {"model": provider.get("model_prefix", "") + model, "messages": messages, **params}
    if provider.get("type") == "anthropic":
        request["messages"] = [m for m in messages if m["role"] != "system"]
        system = "\n\n".join(m["content"] for m in messages if m["role"] == "system")
        if system:
            request["system"] = system
    return request


def check_trace(bench: Benchmark, cfg: dict, q: Question, trace: dict, ledger: dict) -> None:
    if canonical([q.text, q.question_date, q.qtype, q.gold, q.meta, q.unit]) != canonical([
        trace["question"], trace.get("question_date"), trace["qtype"], trace["gold"], trace["meta"], trace["unit"]
    ]):
        raise ValueError("question or reference differs from the pinned release")
    if trace["search"]["request"] != {"query": bench.search_query(q), **cfg.get("search", {})}:
        raise ValueError("search request differs from the configured query")
    opts = {**(bench.context_options() if hasattr(bench, "context_options") else {}), **cfg.get("context", {})}
    context = format_context(trace["search"]["response"].get("results") or [], opts)
    profile = format_profile(trace["profile"]["response"], sections=opts.get("profile_sections")) if "profile" in trace else None
    req = bench.answer_request(q, context, profile)
    reader = cfg["reader"]
    params = {**req.get("params", {}), **reader.get("params", {})}
    for key in reader.get("drop_params", []):
        params.pop(key, None)
    if context != trace["context"] or _request(cfg, "reader", reader["model"], req["messages"], params) != trace["answer"]["request"]:
        raise ValueError("reader prompt differs from the pinned adapter and recorded retrieval")
    hypothesis = bench.hypothesis(q, trace["answer"]["response_text"])
    if hypothesis != trace["hypothesis"]:
        raise ValueError("hypothesis differs from reader output")

    calls = iter(trace["judge"]["calls"])

    def chat(*, api="chat", body=None, model=None, messages=None, params=None, **_):
        call = next(calls, None)
        if call is None:
            raise ValueError("judge call missing from trace")
        if api == "responses":
            prefix = cfg["providers"][cfg["judge"]["provider"]].get("model_prefix", "")
            request = {**body, "model": prefix + body["model"]}
        else:
            request = _request(cfg, "judge", model, messages, params or {})
        if request != call["request"]:
            raise ValueError("judge request differs from the pinned adapter")
        seq = call["ledger_seq"]
        return ChatResult(call["response_text"], call["served_model"], None, None, call["usage"],
                          seq, [seq], 0, request, ledger[seq]["response"]["body"])

    outcome = bench.judge(q, hypothesis, chat)
    if next(calls, None) is not None or canonical(asdict(outcome)) != canonical(trace["judge"]):
        raise ValueError("official score or judge details differ from replay")
