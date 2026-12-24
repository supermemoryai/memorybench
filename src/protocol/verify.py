"""Independent check of a finished run directory.

This reads only recorded files: the run directory and, for a run that reuses
another run's store or answers, that run's directory beside it. It does not trust scores.json:
it recomputes the score from the per-question traces, checks each trace against
the raw ledger, and checks the rules the run claims to have followed. Anyone
with the published traces can run it.
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable
from pathlib import Path

from . import artifacts, registry, replay
from .ledger import canonical, sha256_text, verify_chain
from .llm import extract_text
from .pipeline import safe_name, trace_to_row
from .transport import response_error

ALLOWED_SM_HEADERS = {"authorization", "content-type"}
ALLOWED_SM_ROUTES = [
    ("POST", r"/ns/[^/]+/document"),
    ("GET", r"/ns/[^/]+/document/[^/?]+"),
    ("POST", r"/ns/[^/]+/list/documents(\?.*)?"),
    ("POST", r"/ns/[^/]+/search"),
    ("POST", r"/ns/[^/]+/profile"),
    ("DELETE", r"/ns/[^/]+"),
    ("DELETE", r"/ns/[^/]+/document"),
]
SECRET_RE = re.compile(r"(sm_[A-Za-z0-9_\-]{16,}|sk-[A-Za-z0-9_\-]{16,}|Bearer [A-Za-z0-9_\-\.]{16,})")


def _read(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def _index_ledger(path: Path, anchors: set[int], inspect: Callable[[dict], None] | None = None):
    # A 10M ledger contains gigabytes of polling responses. Keep only the fields we cross-check.
    book = {}

    def index(rec):
        if inspect:
            inspect(rec)
        seq = rec["seq"]
        if rec["purpose"] == "ingest.add":
            body = rec["request"]["body"]
            document = (body.get("id"), body.get("date"), sha256_text(body.get("content", "")))
            book[seq] = {"hash": rec["hash"], "document": document}
        elif rec["purpose"] in ("search", "profile", "answer", "judge"):
            book[seq] = rec
        elif seq in anchors:
            book[seq] = {"hash": rec["hash"]}

    if not path.exists():
        return {"ok": False, "error": "missing ledger", "records": 0}, book
    return verify_chain(path, on_record=index), book


def _success(rec: dict) -> bool:
    return (rec["error"] is None and 200 <= (rec["response"]["status"] or 0) < 300
            and not response_error(rec["kind"], rec["purpose"], rec["response"]["body"]))


def _matches(call: dict | None, purpose: str, qid: str) -> bool:
    return bool(call and call.get("purpose") == purpose and call["tags"].get("qid") == qid and _success(call))


def verify_run(run_dir: Path, aggregate: Callable[[list[dict]], dict] | None = None,
               row_extras: Callable[[dict], dict] | None = None) -> dict:
    run_dir = Path(run_dir)
    checks: list[dict] = []
    late_ingest_store: list[int] = []
    reasked: list[int] = []

    def check(name: str, ok: bool, detail: str = "") -> None:
        checks.append({"check": name, "ok": bool(ok), "detail": detail})

    manifest = _read(run_dir / "manifest.json")
    plan = _read(run_dir / "plan.json")
    # A run may ask its questions against a store that another run ingested and froze.
    for field, key in (("store", "ingest_from"), ("answers", "answers_from")):
        ref = (manifest.get(field) or {}).get(key)
        if ref is not None and (not ref or ref in {".", ".."} or Path(ref).name != ref):
            raise ValueError("invalid reference to a previous run")
    reused = (manifest.get("store") or {}).get("ingest_from")
    store_dir = run_dir.parent / reused if reused else run_dir
    freeze = _read(store_dir / "freeze.json") if (store_dir / "freeze.json").exists() else None
    # A run may also re-judge answers that another run recorded.
    adopted = (manifest.get("answers") or {}).get("answers_from")
    answers_dir = run_dir.parent / adopted if adopted else run_dir
    scores = artifacts.scores(run_dir)

    cfg = manifest["config"]
    check("configuration matches the manifest hash", sha256_text(canonical(cfg)) == manifest["config_sha256"])
    check("plan matches the manifest hash", sha256_text(canonical(plan)) == manifest["plan_sha256"])
    check("run has final scores", scores is not None)
    check("unique, complete plan", len({q["qid"] for q in plan["questions"]}) == len(plan["questions"]) == plan["n_questions"]
          and len({u["namespace"] for u in plan["units"]}) == len(plan["units"]) == plan["n_units"])
    check("scope and identity match configuration", bool(cfg["run"].get("subset")) == manifest["is_subset"]
          and cfg["run"]["benchmark"] == manifest["benchmark"] == plan["benchmark"] and cfg["run"]["id"] == manifest["run_id"])
    anchors = {anchor for anchor in ((freeze or {}).get("ledger_seq"), (scores or {}).get("ledger", {}).get("records"))
               if anchor is not None}
    if reused:
        def inspect_store(rec):
            if freeze and rec["purpose"] == "ingest.add" and rec["seq"] > freeze["ledger_seq"]:
                late_ingest_store.append(rec["seq"])

        store_chain, store_ledger = _index_ledger(store_dir / "ledger.jsonl", anchors, inspect_store)
        check(f"ledger of the ingesting run {reused!r} is intact", store_chain["ok"], store_chain.get("error", ""))
        check("the reused store is the one recorded when this run was planned",
              freeze is not None and manifest["store"]["ledger_head"] == freeze["ledger_head"])
    secrets = 0
    provider = cfg["run"].get("memory_provider", "supermemory")
    wrong_provider: list[int] = []
    check("memory provider matches the configuration", manifest.get("memory_provider", "supermemory") == provider)
    bad_headers: list[int] = []
    bad_routes: list[int] = []
    early: list[int] = []
    late_ingest: list[int] = []
    answer_calls: dict[str, int] = {}
    search_calls: dict[str, int] = {}
    api = manifest.get("memory_api") or manifest["supermemory_api"]
    base = api["base_url"].rstrip("/")
    # A run may declare undocumented search headers in its manifest (listed there as a deviation).
    declared = {h.lower() for h in api.get("undocumented_search_headers") or []}

    def inspect_call(rec):
        nonlocal secrets
        if SECRET_RE.search(json.dumps(rec["request"]["headers"])):
            secrets += 1
        memory_call = rec["purpose"].startswith("ingest.") or rec["purpose"] in {"search", "profile"}
        if memory_call and (rec["kind"] != provider or not rec["request"]["url"].startswith(base + "/")):
            wrong_provider.append(rec["seq"])
        if rec["kind"] == "supermemory":
            allowed = ALLOWED_SM_HEADERS | (declared if rec["purpose"] == "search" else set())
            if {h.lower() for h in rec["request"]["headers"]} - allowed:
                bad_headers.append(rec["seq"])
            path = rec["request"]["url"][len(base):]
            if not rec["request"]["url"].startswith(base + "/") or not any(rec["request"]["method"] == m and re.fullmatch(p, path) for m, p in ALLOWED_SM_ROUTES):
                bad_routes.append(rec["seq"])
        if adopted and rec["purpose"] in ("search", "profile", "answer"):
            reasked.append(rec["seq"])  # a re-judging run must not search or answer anything
        if reused:
            if rec["purpose"].startswith("ingest."):  # a reusing run must not touch the store at all
                late_ingest.append(rec["seq"])
        elif freeze:
            if rec["purpose"] in ("search", "profile", "answer", "judge") and rec["seq"] <= freeze["ledger_seq"]:
                early.append(rec["seq"])
            if rec["purpose"] == "ingest.add" and rec["seq"] > freeze["ledger_seq"]:
                late_ingest.append(rec["seq"])
        ok = _success(rec)
        qid = rec["tags"].get("qid")
        if qid and ok and rec["purpose"] == "answer":
            answer_calls[qid] = answer_calls.get(qid, 0) + 1
        if qid and ok and rec["purpose"] == "search":
            search_calls[qid] = search_calls.get(qid, 0) + 1

    chain, ledger = _index_ledger(run_dir / "ledger.jsonl", anchors, inspect_call)
    check("ledger hash chain is intact", chain["ok"], chain.get("error", f"{chain['records']} records"))
    if not reused:
        store_ledger = ledger
    late_ingest += late_ingest_store
    for name, anchor, book in (("freeze", freeze, store_ledger), ("score", (scores or {}).get("ledger"), ledger)):
        if anchor:
            seq = anchor.get("ledger_seq", anchor.get("records"))
            head = anchor.get("ledger_head", anchor.get("head"))
            at = book.get(seq, {}).get("hash") if seq else "0" * 64
            check(f"ledger state recorded at {name} matches the ledger", at == head, f"seq {seq}")
    check("no credentials appear in the ledger", secrets == 0, f"{secrets} record(s)")
    check("memory calls use the configured provider and base URL", not wrong_provider, str(wrong_provider[:5]))
    if provider == "supermemory":
        check("Supermemory requests carry only Authorization and Content-Type headers"
              + (f", plus the declared {', '.join(sorted(declared))} on search" if declared else ""),
              not bad_headers, str(bad_headers[:5]))
        check("Supermemory requests use only documented public v5 routes", not bad_routes, str(bad_routes[:5]))
    check("the store was frozen before any question was asked", freeze is not None and not early, str(early[:5]))
    check("nothing was ingested after the freeze", freeze is not None and not late_ingest, str(late_ingest[:5]))

    # Ingestion: every planned document was sent, with the planned content, and reported ready.
    missing_docs = 0
    not_ready = 0
    for pu in plan["units"]:
        path = store_dir / "ingest" / (safe_name(pu["key"]) + ".json")
        rec = _read(path) if path.exists() else {"docs": []}
        sent = {d["id"]: d for d in rec["docs"]}
        for pd in pu["docs"]:
            d = sent.get(pd["id"])
            if not d or d["content_sha256"] != pd["sha256"] or d["ledger_seq"] not in store_ledger:
                missing_docs += 1
                continue
            lrec = store_ledger[d["ledger_seq"]]
            if lrec.get("document") != (pd["id"], pd["date"], pd["sha256"]):
                missing_docs += 1
        ready = (rec.get("ready") or {}).get("docs", {})
        for d in rec["docs"]:
            state = ready.get(d.get("server_id") or d["id"])
            if not state or state["status"] != "done":
                not_ready += 1
    check("every planned document was ingested with its planned content and date", missing_docs == 0, f"{missing_docs} problem(s)")
    check("every document reported done before the freeze", not_ready == 0, f"{not_ready} not ready")

    qa_ledger = ledger
    if adopted:
        a_chain, qa_ledger = _index_ledger(answers_dir / "ledger.jsonl", {manifest["answers"]["ledger_seq"]})
        check("the ledger of the answering run is intact", a_chain["ok"], a_chain.get("error", ""))
        at = qa_ledger.get(manifest["answers"]["ledger_seq"], {}).get("hash")
        check("the adopted answers are the ones recorded when this run was planned", at == manifest["answers"]["ledger_head"])
        check("a re-judging run made no search or reader calls", not reasked, str(reasked[:5]))
        answer_calls, search_calls = {}, {}
        for rec in qa_ledger.values():
            if "purpose" not in rec:
                continue
            ok = _success(rec)
            qid = rec["tags"].get("qid")
            if qid and ok and rec["purpose"] == "answer":
                answer_calls[qid] = answer_calls.get(qid, 0) + 1
            if qid and ok and rec["purpose"] == "search":
                search_calls[qid] = search_calls.get(qid, 0) + 1

    # Questions: every planned question has a trace that agrees with the ledger.
    def requested_model(role: str, model: str) -> str:
        provider = cfg["providers"][cfg[role]["provider"]]
        return provider.get("model_prefix", "") + model

    reader_model = requested_model("reader", cfg["reader"]["model"])
    protocol = manifest["provenance"].get("official_protocol", {})
    primary = cfg.get("benchmark", {}).get("judge_model_override") or protocol.get("judge_model")
    judge_models = {requested_model("judge", m) for m in (primary, protocol.get("judge_fallback_model")) if m}
    adapter = getattr(aggregate, "__self__", None)
    questions = None
    if adapter is not None and manifest["benchmark"] in registry.REGISTRY:
        try:
            questions = replay.plan_inputs(adapter, manifest, plan)
            check("task inputs and provenance match the pinned release", True)
        except (KeyError, ValueError, TypeError) as exc:
            check("task inputs and provenance match the pinned release", False, str(exc))
    rows: list[dict] = []
    problems: list[str] = []
    multi_answer = [q for q, n in answer_calls.items() if n > 1]
    multi_search = [q for q, n in search_calls.items() if n > 1]
    for pq in plan["questions"]:
        t = artifacts.trace(run_dir, pq["qid"])
        if not t:
            problems.append(f"{pq['qid']}: no trace")
            continue
        if any(t.get(field) != pq[field] for field in ("qid", "qtype", "unit")):
            problems.append(f"{pq['qid']}: trace identity does not match the plan")
        if t.get("status") != "judged":
            problems.append(f"{pq['qid']}: status {t.get('status')}")
            continue
        if t["judge"]["label"] == "failed_search":
            problems.append(f"{pq['qid']}: infrastructure failure scored as an answer")
            continue
        if "answer" not in t:
            problems.append(f"{pq['qid']}: missing answer")
            continue
        if not adopted and cfg.get("recall", {}).get("profile") and "profile" not in t:
            problems.append(f"{pq['qid']}: missing requested profile")
        if "profile" in t:
            profile = t["profile"]
            rec = qa_ledger.get(profile["ledger_seq"])
            if not _matches(rec, "profile", pq["qid"]) or rec["response"]["body"] != profile["response"]:
                problems.append(f"{pq['qid']}: profile trace does not match ledger")
        s = qa_ledger.get(t["search"]["ledger_seq"])
        if (not _matches(s, "search", pq["qid"]) or s["request"]["body"] != t["search"]["request"]
                or s["response"]["body"] != t["search"]["response"]):
            problems.append(f"{pq['qid']}: search trace does not match ledger")
        elif declared or "reference_date" in t["search"]:
            sent = {k.lower(): v for k, v in s["request"]["headers"].items() if k.lower() in declared}
            ref = t["search"].get("reference_date")
            if sent != ({ref["header"].lower(): ref["value"]} if ref else {}):
                problems.append(f"{pq['qid']}: reference-date header in the ledger differs from the trace")
        a = qa_ledger.get(t["answer"]["ledger_seq"])
        if not _matches(a, "answer", pq["qid"]) or a["request"]["body"] != t["answer"]["request"]:
            problems.append(f"{pq['qid']}: answer trace does not match ledger")
        elif a["request"]["body"].get("model") != reader_model:
            problems.append(f"{pq['qid']}: reader model differs from the manifest")
        elif extract_text(a["response"]["body"]) != t["answer"]["response_text"]:
            problems.append(f"{pq['qid']}: answer text does not match ledger")
        prompt_text = "\n".join(m["content"] for m in t["answer"]["request"]["messages"] if isinstance(m["content"], str))
        if t["context"] not in prompt_text:
            problems.append(f"{pq['qid']}: reader prompt does not contain the recorded context")
        for c in t["judge"]["calls"]:
            j = ledger.get(c["ledger_seq"])
            if (not _matches(j, "judge", pq["qid"]) or j["request"]["body"] != c["request"]
                    or extract_text(j["response"]["body"]) != c["response_text"]):
                problems.append(f"{pq['qid']}: judge trace does not match ledger")
            elif judge_models and c["request"].get("model") not in judge_models:
                problems.append(f"{pq['qid']}: judge model differs from the manifest")
        if questions is not None:
            try:
                replay.check_trace(adapter, cfg, questions[pq["qid"]], t, ledger)
            except (KeyError, ValueError, TypeError, RuntimeError) as exc:
                problems.append(f"{pq['qid']}: {exc}")
        rows.append(trace_to_row(t, row_extras))
    check("every planned question has a judged trace consistent with the ledger", not problems,
          "; ".join(problems[:5]) + (f" (+{len(problems) - 5} more)" if len(problems) > 5 else ""))
    check("each question was searched once", not multi_search, str(multi_search[:5]))
    check("each question was answered once", not multi_answer, str(multi_answer[:5]))
    if scores:
        check("score covers every planned question", scores["n_questions"] == plan["n_questions"],
              f"{scores['n_questions']} of {plan['n_questions']}")
        if aggregate and not problems:
            recomputed = aggregate(rows)
            check("score recomputed from traces equals the reported score",
                  json.dumps(recomputed, sort_keys=True) == json.dumps(scores["results"], sort_keys=True))
    return {"ok": all(c["ok"] for c in checks), "checks": checks,
            "n_questions": len(plan["questions"]), "ledger_records": chain["records"]}
