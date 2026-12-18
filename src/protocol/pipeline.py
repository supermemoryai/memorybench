"""The run pipeline: plan -> ingest -> await -> freeze -> answer -> judge -> score.

Rules the code enforces rather than merely promises:

* The set of questions is fixed in plan.json before anything is ingested, and
  the final score is always over that full set. Provider failures stop the stage until
  the missing calls succeed on resume.
* No question is searched or answered until every document in every namespace
  reports status "done" and dreamingStatus "done", and that state is recorded
  in freeze.json. After the freeze nothing more can be ingested.
* Each question gets one search and one reader call. If a process dies mid-call
  and the run is resumed, the trace records a restart and the report counts it.
* The run's configuration is hashed into manifest.json at plan time; resuming
  with a different configuration is refused.
"""

from __future__ import annotations

import json
import os
import platform
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import asdict
from datetime import datetime
from pathlib import Path
from typing import Any

import httpx

from . import official
from .context import format_context, format_profile
from .ledger import Ledger, canonical, sha256_text
from .llm import AnthropicChatClient, ChatClient
from .memos import BASE_URL as MEMOS_BASE_URL
from .memos import SEARCH_FIELDS as MEMOS_SEARCH_FIELDS
from .memos import Memos
from .supermemory import REFERENCE_DATE_HEADER, Supermemory, namespace_name
from .transport import CallFailed, Transport
from .types import Benchmark, JudgeOutcome, Question, Unit

STAGES = ["plan", "ingest", "await", "freeze", "answer", "judge", "score"]
SEARCH_BODY_FIELDS = {"searchMode", "limit", "threshold", "rerank", "rewriteQuery", "filter", "include"}
INGEST_BODY_FIELDS = {"dreaming", "taskType"}


class StageError(Exception):
    pass


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def write_json(path: Path, obj: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def safe_name(name: str) -> str:
    """A unit key or question id as a file name. The one definition used for writing, verifying and reporting."""
    return "".join(c if c.isalnum() or c in "-_." else "_" for c in name)


def _git_state(root: Path) -> dict:
    def run(*args: str) -> str:
        try:
            return subprocess.run(["git", *args], cwd=root, capture_output=True, text=True, timeout=20).stdout.strip()
        except Exception:
            return ""

    return {"commit": run("rev-parse", "HEAD") or None, "dirty": bool(run("status", "--porcelain")),
            "source_sha256": _source_sha256()}


def _source_sha256() -> str:
    """One hash over the runner's source files and the benchmark adapters, so a run names the exact code that
    produced it even where there is no git checkout."""
    import hashlib

    from .registry import adapter_files

    digest = hashlib.sha256()
    package = Path(__file__).resolve().parent
    for path in sorted([*package.rglob("*.py"), *adapter_files()]):
        digest.update(path.relative_to(official.SRC).as_posix().encode() + b"\0" + path.read_bytes() + b"\0")
    return digest.hexdigest()


def trace_to_row(trace: dict, row_extras: Callable[[dict], dict] | None = None) -> dict:
    """The per-question record handed to a benchmark's `aggregate`. Built the same way when scoring and verifying.

    An adapter may define `row_extras(trace) -> dict` to add fields derived from the trace (for example the
    item ids that search returned, for an official retrieval metric).
    """
    judge = trace["judge"]
    row = {
        "qid": trace["qid"], "unit": trace["unit"], "qtype": trace["qtype"], "score": judge["score"],
        "label": judge["label"], "detail": judge.get("detail", {}), "meta": trace.get("meta", {}),
        "status": "failed_search" if judge["label"] == "failed_search" else "ok",
        "restarts": trace.get("restarts", 0),
    }
    if row_extras:
        row.update(row_extras(trace))
    return row


def resolve_provider_config(pcfg: dict, env: dict) -> dict:
    """Fall back from OpenRouter to direct OpenAI when OPENROUTER_API_KEY is unset and OPENAI_API_KEY is present."""
    if pcfg.get("type", "openai_compatible") != "openai_compatible":
        return pcfg
    if (
        pcfg.get("api_key_env") == "OPENROUTER_API_KEY"
        and not env.get("OPENROUTER_API_KEY")
        and pcfg.get("model_prefix", "") == "openai/"
        and env.get("OPENAI_API_KEY")
    ):
        resolved = {k: v for k, v in pcfg.items() if k != "model_prefix"}
        resolved["base_url"] = "https://api.openai.com/v1"
        resolved["api_key_env"] = "OPENAI_API_KEY"
        return resolved
    return pcfg


class Run:
    def __init__(
        self,
        run_dir: Path,
        cfg: dict,
        benchmark_factory: Callable[[dict, Path], Benchmark],
        *,
        http_client: httpx.Client | None = None,
        provider_http: dict[str, Any] | None = None,  # tests only: per-provider SDK http clients
        env: dict | None = None,
        sleep: Callable[[float], None] = time.sleep,
        log: Callable[[str], None] = print,
    ):
        self.dir = Path(run_dir)
        self.env = env if env is not None else dict(os.environ)
        if isinstance(cfg.get("providers"), dict):
            cfg = {
                **cfg,
                "providers": {
                    name: resolve_provider_config(pcfg, self.env)
                    for name, pcfg in cfg["providers"].items()
                },
            }
        self.cfg = cfg
        self.log = log
        self._sleep = sleep
        self.dir.mkdir(parents=True, exist_ok=True)
        # A run can ask its questions against the store another run ingested and froze ([run].ingest_from),
        # so several readers or protocols are compared on exactly the same memories.
        self.ingest_from: str | None = cfg["run"].get("ingest_from")
        # A run can also re-judge the answers another run recorded ([run].answers_from): same retrieved
        # context, same answers, a different judge. Nothing is searched or answered again.
        self.answers_from: str | None = cfg["run"].get("answers_from")
        self.answers_dir = self.dir.parent / self.answers_from if self.answers_from else None
        if self.answers_from:
            src_manifest_path = self.answers_dir / "manifest.json"
            if not src_manifest_path.exists():
                raise StageError(f"answers_from run {self.answers_from!r} not found")
            src_manifest = read_json(src_manifest_path)
            if (src_manifest.get("answers") or {}).get("answers_from"):
                raise StageError("answers_from must name the run that produced the answers")
            if self.ingest_from:
                raise StageError("set either ingest_from or answers_from, not both")
            self.ingest_from = (src_manifest.get("store") or {}).get("ingest_from") or self.answers_from
            # The answers belong to the source run's reader; this run records that, not a reader of its own.
            cfg.setdefault("reader", dict(src_manifest["config"]["reader"]))
            self._answers_src_manifest = src_manifest
        self.cfg_sha = sha256_text(canonical(cfg))
        self.store_dir = self.dir.parent / self.ingest_from if self.ingest_from else self.dir
        self._loaded: tuple[list[Unit], list[Question]] | None = None
        self._units_by_key: dict[str, Unit] | None = None
        self._unit_lock = threading.Lock()
        self.ledger = Ledger(self.dir / "ledger.jsonl")
        self._owns_http = http_client is None
        self.http = http_client or httpx.Client()
        tcfg = cfg.get("transport", {})
        self.transport = Transport(
            self.ledger,
            self.http,
            max_attempts=tcfg.get("max_attempts", 8),
            backoff_base=tcfg.get("backoff_base", 1.0),
            sleep=sleep,
        )
        data_dir = Path(cfg["run"].get("data_dir", official.DATA))
        self.bench: Benchmark = benchmark_factory(cfg.get("benchmark", {}), data_dir)
        self.memory_provider = cfg.get("memory", {}).get("provider", "supermemory")
        if self.memory_provider not in {"supermemory", "memos"}:
            raise StageError(f"unknown memory provider {self.memory_provider!r}")
        smc = cfg[self.memory_provider]
        memory_class = Memos if self.memory_provider == "memos" else Supermemory
        self.sm = memory_class(
            self.transport,
            base_url=smc.get("base_url", MEMOS_BASE_URL if self.memory_provider == "memos" else "https://api.supermemory.ai"),
            api_key=self._secret(smc.get("api_key_env", "MEMOS_API_KEY" if self.memory_provider == "memos" else "SUPERMEMORY_API_KEY")),
            rpm=smc.get("rpm"),
        )
        self._clients: dict[str, Any] = {}
        self._provider_http = provider_http or {}
        # Model choices are never implicit: each one carries a written reason that is published with the run.
        if not str(cfg.get("reader", {}).get("rationale", "")).strip():
            raise StageError("[reader].rationale is required: state why this answering model was chosen")
        if cfg.get("benchmark", {}).get("judge_model_override") and not str(
                cfg.get("judge", {}).get("override_rationale", "")).strip():
            raise StageError("[judge].override_rationale is required when the official judge model is replaced")
        # Optional and always a recorded deviation: tell search which date is "now" for each question.
        self.reference_date_mode: str | None = smc.get("reference_date")
        if self.memory_provider == "memos" and self.reference_date_mode:
            raise StageError("MemOS does not implement Supermemory's reference-date header")
        if self.reference_date_mode not in (None, "question"):
            raise StageError('[supermemory].reference_date must be absent or "question"')
        if self.reference_date_mode and not str(smc.get("reference_date_rationale", "")).strip():
            raise StageError("[supermemory].reference_date_rationale is required when reference_date is set")
        search_fields = MEMOS_SEARCH_FIELDS if self.memory_provider == "memos" else SEARCH_BODY_FIELDS
        unknown = set(cfg.get("search", {})) - search_fields
        if unknown:
            raise StageError(f"[search] has fields outside the documented search body: {sorted(unknown)}")
        unknown = set(cfg.get("ingest", {}).get("body", {})) - INGEST_BODY_FIELDS
        if unknown:
            raise StageError(f"[ingest.body] has fields outside the documented add body: {sorted(unknown)}")
        if self.memory_provider == "memos":
            if cfg.get("ingest", {}).get("body") or cfg.get("recall", {}).get("profile"):
                raise StageError("MemOS does not use Supermemory ingest-body or profile settings")
            search = cfg.get("search", {})
            limit = search.get("memory_limit_number", 9)
            if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 25:
                raise StageError("MemOS memory_limit_number must be an integer from 1 to 25")
            relativity = search.get("relativity", 0.45)
            if not isinstance(relativity, (int, float)) or not 0 <= relativity <= 1:
                raise StageError("MemOS relativity must be between 0 and 1")
            views = search.get("include_memory_view", ["detail_factual", "preference"])
            if not isinstance(views, list) or not views or any(v not in {"detail_factual", "preference"} for v in views):
                raise StageError("This MemOS adapter supports fact and preference recall")

    # ------------------------------------------------------------------ setup
    def _secret(self, env_name: str) -> str:
        value = self.env.get(env_name)
        if not value:
            raise StageError(f"environment variable {env_name} is not set")
        return value

    def _client(self, provider: str) -> ChatClient:
        if provider not in self._clients:
            pcfg = self.cfg["providers"][provider]
            kind = pcfg.get("type", "openai_compatible")
            if kind == "anthropic":
                self._clients[provider] = AnthropicChatClient(
                    self.transport, name=provider, api_key=self._secret(pcfg["api_key_env"]),
                    base_url=pcfg.get("base_url"), rpm=pcfg.get("rpm"), http_client=self._provider_http.get(provider),
                )
            elif kind == "openai_compatible":
                self._clients[provider] = ChatClient(
                    self.transport, name=provider, base_url=pcfg["base_url"],
                    api_key=self._secret(pcfg["api_key_env"]), rpm=pcfg.get("rpm"),
                    model_prefix=pcfg.get("model_prefix", ""),
                )
            else:
                raise StageError(f"unknown provider type {kind!r}")
        return self._clients[provider]

    def namespace(self, unit_key: str) -> str:
        r = self.cfg["run"]
        return namespace_name(r.get("namespace_prefix", "memorybench"), self.bench.name, self.ingest_from or r["id"], unit_key)

    # ------------------------------------------------------------------- plan
    def _load(self) -> tuple[list[Unit], list[Question]]:
        if self._loaded is None:
            self._loaded = self._load_uncached()
        return self._loaded

    def _unit(self, key: str) -> Unit:
        with self._unit_lock:
            if self._units_by_key is None:
                self._units_by_key = {u.key: u for u in self._load()[0]}
        return self._units_by_key[key]

    def _load_uncached(self) -> tuple[list[Unit], list[Question]]:
        units, questions = self.bench.load()
        if self.cfg.get("ingest", {}).get("omit_supporting_context"):
            # Sends documents with no namespace description at all, to measure what the description contributes.
            for u in units:
                u.supporting_context = None
        subset = self.cfg["run"].get("subset") or {}
        if subset:
            keys = subset.get("unit_keys")
            if keys is None and subset.get("max_units"):
                keys = [u.key for u in units[: subset["max_units"]]]
            if keys is not None:
                keep = set(keys)
                units = [u for u in units if u.key in keep]
                questions = [q for q in questions if q.unit in keep]
            if subset.get("max_questions_per_unit"):
                cap, seen, kept = subset["max_questions_per_unit"], {}, []
                for q in questions:
                    seen[q.unit] = seen.get(q.unit, 0) + 1
                    if seen[q.unit] <= cap:
                        kept.append(q)
                questions = kept
            if subset.get("max_docs_per_unit"):  # smoke tests of very large stores; the oldest documents are kept
                for u in units:
                    u.docs = u.docs[: subset["max_docs_per_unit"]]
            if subset.get("only_questions_with_evidence_in_kept_docs"):
                # Development checks only: keeps the questions whose evidence items were all ingested. The
                # selection reads the dataset's evidence labels, so such a run can never be a reported result.
                kept = {u.key: {d.metadata.get("itemId") for d in u.docs} for u in units}
                questions = [q for q in questions
                             if q.meta.get("evidence_ids") and set(q.meta["evidence_ids"]) <= kept.get(q.unit, set())]
            if subset.get("question_ids"):
                wanted = set(subset["question_ids"])
                questions = [q for q in questions if q.qid in wanted]
                if len(questions) != len(wanted):
                    raise StageError("[run.subset].question_ids names questions that are not in the selected units")
            if subset.get("limit"):
                questions = questions[: int(subset["limit"])]
                keep_units = {q.unit for q in questions}
                units = [u for u in units if u.key in keep_units]
        qids = [q.qid for q in questions]
        if len(set(qids)) != len(qids):
            raise StageError("duplicate question ids in benchmark load")
        return units, questions

    def plan(self) -> None:
        units, questions = self._load()
        plan = {
            "benchmark": self.bench.name,
            "n_units": len(units),
            "n_questions": len(questions),
            "units": [
                {
                    "key": u.key,
                    "namespace": self.namespace(u.key),
                    "supporting_context": u.supporting_context,
                    "docs": [
                        {"id": d.id, "date": d.date, "chars": len(d.content), "sha256": sha256_text(d.content),
                         "metadata": d.metadata}
                        for d in u.docs
                    ],
                }
                for u in units
            ],
            "questions": [{"qid": q.qid, "unit": q.unit, "qtype": q.qtype} for q in questions],
        }
        plan_sha = sha256_text(canonical(plan))
        manifest_path = self.dir / "manifest.json"
        if manifest_path.exists():
            manifest = read_json(manifest_path)
            if manifest["config_sha256"] != self.cfg_sha or manifest["config"] != self.cfg:
                raise StageError("configuration differs from the one this run was planned with; start a new run id")
            if manifest["plan_sha256"] != plan_sha or read_json(self.dir / "plan.json") != plan:
                raise StageError("benchmark data or plan differs from the one this run was planned with")
            prompt = manifest["provenance"].get("free_choices", {}).get("reader_prompt_sha256")
            if prompt and self.bench.provenance().get("free_choices", {}).get("reader_prompt_sha256") != prompt:
                raise StageError("reader prompt changed since planning; start a new run id")
            return
        store = None
        if self.ingest_from:
            store = self._check_store(plan)
        answers = self._check_answers(plan) if self.answers_from else None
        subset = bool(self.cfg["run"].get("subset"))
        deviations = list(self.bench.deviations())
        if subset:
            deviations.append("PARTIAL RUN: a subset of the benchmark was selected in [run.subset]; "
                              "the score is not a benchmark result.")
        if self.reference_date_mode:
            deviations.append(
                f"Search requests carry the header {REFERENCE_DATE_HEADER}, which is not part of Supermemory's "
                "documented API. It tells search which date to treat as 'now' when a question contains a date "
                "phrase. Its value is the question's own date where the dataset gives one, otherwise the date of "
                "the latest document in that namespace; it never depends on the reference answer. Reason: "
                + self.cfg["supermemory"]["reference_date_rationale"])
        used = {self.cfg["reader"]["provider"], self.cfg["judge"]["provider"]}
        for name in sorted(used):
            pcfg = self.cfg["providers"].get(name, {})
            if pcfg.get("model_prefix"):
                deviations.append(
                    f"Models of provider {name!r} were reached through a router at {pcfg.get('base_url')}, not the "
                    f"lab's own API; model ids are sent with the prefix {pcfg['model_prefix']!r}. The provider-reported "
                    "served model is recorded with every call.")
        manifest = {
            "run_id": self.cfg["run"]["id"],
            "created_at": _now(),
            "benchmark": self.bench.name,
            "config": self.cfg,
            "config_sha256": self.cfg_sha,
            "plan_sha256": plan_sha,
            "is_subset": subset,
            "deviations_from_official_protocol": deviations,
            "store": store,
            "answers": answers,
            "model_choices": {
                "reader": {"provider": self.cfg["reader"]["provider"], "model": self.cfg["reader"]["model"],
                           "params": self.cfg["reader"].get("params", {}),
                           "rationale": self.cfg["reader"]["rationale"]},
                "judge": {"provider": self.cfg["judge"]["provider"],
                          "model_override": self.cfg.get("benchmark", {}).get("judge_model_override"),
                          "override_rationale": self.cfg["judge"].get("override_rationale")},
            },
            "provenance": self.bench.provenance(),
            "code": _git_state(official.REPO),
            "python": sys.version.split()[0],
            "platform": platform.platform(),
            "supermemory_api": {
                "base_url": self.sm.base_url,
                "surface": ("public v5 REST endpoints; one undocumented header on search calls: " + REFERENCE_DATE_HEADER
                            if self.reference_date_mode else
                            "public v5 REST endpoints only; no undocumented headers or parameters"),
                "undocumented_search_headers": [REFERENCE_DATE_HEADER] if self.reference_date_mode else [],
            },
        }
        if self.memory_provider == "memos":
            manifest.pop("supermemory_api")
            manifest["memory_api"] = {
                "provider": "memos", "base_url": self.sm.base_url,
                "surface": "public MemOS Cloud add/message, get/status, search/memory and delete/memory endpoints",
                "undocumented_search_headers": [],
                "service_build": "undisclosed", "internal_memory_models": "undisclosed",
            }
        write_json(self.dir / "plan.json", plan)
        write_json(manifest_path, manifest)
        self.log(f"planned {len(units)} namespaces, {len(questions)} questions")

    def _check_store(self, plan: dict) -> dict:
        """The reused store must hold exactly these documents, ingested with the same settings, and be frozen."""
        src = self.store_dir
        for name in ("manifest.json", "plan.json", "freeze.json"):
            if not (src / name).exists():
                raise StageError(f"ingest_from run {self.ingest_from!r} has no {name}; it must be ingested and frozen first")
        src_manifest, src_plan, freeze = (read_json(src / n) for n in ("manifest.json", "plan.json", "freeze.json"))
        if src_manifest.get("store"):
            raise StageError("ingest_from must name the run that performed the ingestion, not another reusing run")
        src_units = {u["key"]: u for u in src_plan["units"]}
        for unit in plan["units"]:
            if src_units.get(unit["key"]) != unit:
                raise StageError(f"unit {unit['key']!r} differs from what run {self.ingest_from!r} ingested")
        ours, theirs = self.cfg, src_manifest["config"]
        same = (self.memory_provider == theirs.get("memory", {}).get("provider", "supermemory")
                and ours[self.memory_provider].get("base_url") == theirs[self.memory_provider].get("base_url")
                and ours["run"].get("namespace_prefix") == theirs["run"].get("namespace_prefix"))
        if not same:
            raise StageError("ingest_from run used a different memory provider, base URL or namespace prefix")
        return {"ingest_from": self.ingest_from, "frozen_at": freeze["frozen_at"], "ledger_seq": freeze["ledger_seq"],
                "ledger_head": freeze["ledger_head"], "ingest_config": theirs.get("ingest", {}),
                "note": "Documents were ingested and frozen by the named run; its ledger holds the ingestion evidence."}

    def _check_answers(self, plan: dict) -> dict:
        """Re-judging is only meaningful if everything except the judge is identical to the source run."""
        src = self._answers_src_manifest
        judge_only = {"judge_model_override", "judge_params_override", "judge_runs"}
        strip = lambda b: {k: v for k, v in (b or {}).items() if k not in judge_only}  # noqa: E731
        if src["benchmark"] != self.bench.name or strip(src["config"].get("benchmark")) != strip(self.cfg.get("benchmark")):
            raise StageError("answers_from run used a different benchmark or protocol setting")
        if self.cfg["reader"] != src["config"]["reader"]:
            raise StageError("a re-judging run cannot change the reader; omit [reader] or copy it unchanged")
        src_q = {q["qid"]: q for q in read_json(self.answers_dir / "plan.json")["questions"]}
        missing = [q["qid"] for q in plan["questions"] if src_q.get(q["qid"]) != q]
        if missing:
            raise StageError(f"{len(missing)} planned question(s) are not in run {self.answers_from!r}: {missing[:3]}")
        src_ledger = Ledger(self.answers_dir / "ledger.jsonl")
        head, seq = src_ledger.head, src_ledger.seq
        src_ledger.close()
        return {"answers_from": self.answers_from, "ledger_seq": seq, "ledger_head": head,
                "note": "Search results and answers were produced by the named run and are judged here unchanged; "
                        "its ledger holds the search and reader calls."}

    def _reuses_store(self, stage: str) -> bool:
        if self.ingest_from:
            self.log(f"  {stage}: skipped, using the frozen store of run {self.ingest_from!r}")
            return True
        return False

    def _plan(self) -> dict:
        path = self.dir / "plan.json"
        if not path.exists():
            raise StageError("run `plan` first")
        return read_json(path)

    # ----------------------------------------------------------------- ingest
    def _doc_body(self, unit: Unit, doc: Any) -> dict[str, Any]:
        """The request body for one document. The same function builds a first post and a re-post."""
        body: dict[str, Any] = {"id": doc.id, "content": doc.content}
        if doc.date:
            body["date"] = doc.date
        if doc.metadata:
            body["metadata"] = doc.metadata
        if unit.supporting_context:
            body["supportingContext"] = unit.supporting_context
        body.update(self.cfg.get("ingest", {}).get("body", {}))
        return body

    def ingest(self) -> None:
        if self._reuses_store("ingest"):
            return
        if (self.dir / "freeze.json").exists():
            # Ingestion is closed for good once a run is frozen. A resumed run passes through here without
            # sending anything, so `--stage all` can be repeated safely.
            self.log("  ingest: skipped, this run is frozen and ingestion is closed")
            return
        plan = self._plan()
        units, _ = self._load()
        by_key = {u.key: u for u in units}
        icfg = self.cfg.get("ingest", {})
        # [ingest] max_in_flight: how many consecutive documents of one namespace may be in processing at once.
        # Unset: no limit (documents are posted back to back). wait_for_each = true is the same as 1.
        max_in_flight = int(icfg.get("max_in_flight") or (1 if icfg.get("wait_for_each") else 0))

        def work(pu: dict) -> None:
            unit = by_key[pu["key"]]
            path = self.dir / "ingest" / f"{safe_name(unit.key)}.json"
            rec = read_json(path) if path.exists() else {
                "unit": unit.key, "namespace": pu["namespace"], "supporting_context": unit.supporting_context,
                "docs": [],
            }
            done = {d["id"] for d in rec["docs"]}
            planned = {d["id"]: d for d in pu["docs"]}
            polls: dict[str, tuple[float, float]] = {}  # document id -> (time of next status request, current interval)
            for doc in unit.docs:  # strictly in order: oldest first, one request at a time per namespace
                if doc.id in done:
                    continue
                if max_in_flight:
                    # In order of time. With max_in_flight = 1 the previous document is fully processed before
                    # the next is sent, as in an application, where sessions arrive hours or days apart. A larger
                    # value lets that many documents be in processing at once.
                    self._make_room(pu, unit, rec, path, polls, max_in_flight)
                if sha256_text(doc.content) != planned[doc.id]["sha256"]:
                    raise StageError(f"content of {doc.id} changed since plan")
                body = self._doc_body(unit, doc)
                res = self.sm.add_document(pu["namespace"], body, tags={"unit": unit.key, "doc": doc.id})
                rec["docs"].append({
                    "id": doc.id,
                    "server_id": self.sm.document_id(res.body or {}),
                    "initial_status": (res.body or {}).get("status"),
                    "content_sha256": planned[doc.id]["sha256"],
                    "posted_at": _now(),
                    "ledger_seq": res.seq,
                    "attempt_seqs": res.seqs,
                })
                write_json(path, rec)
            if max_in_flight:
                self._make_room(pu, unit, rec, path, polls, 1)  # until nothing is in processing

        self._pool(plan["units"], work, self.cfg.get("ingest", {}).get("concurrency", 8), "ingest")

    @staticmethod
    def _epoch(stamp: Any) -> float:
        try:
            return datetime.fromisoformat(str(stamp).replace("Z", "+00:00")).timestamp()
        except ValueError:
            return time.time()

    def _make_room(self, pu: dict, unit: Unit, rec: dict, path: Path, polls: dict, limit: int) -> None:
        """Block until fewer than `limit` posted documents of this namespace are still in processing."""
        icfg = self.cfg.get("ingest", {})
        first = icfg.get("wait_first_poll_seconds", 0)
        interval = icfg.get("wait_poll_seconds", 10)
        backoff = float(icfg.get("wait_poll_backoff", 1.5))
        max_interval = float(icfg.get("wait_poll_max_seconds", 120.0))
        timeout = icfg.get("wait_timeout_minutes", 60) * 60
        while True:
            pending = [e for e in rec["docs"] if not e.get("ready_at")]
            if len(pending) < limit:
                return
            now = time.time()
            asked = False
            for entry in pending:  # oldest first
                since = self._epoch(entry.get("reposted_at") or entry["posted_at"])
                due, step = polls.get(entry["id"], (since + first, interval))
                if due > now:
                    continue
                asked = True
                if self._check_document(pu, unit, rec, path, entry):
                    polls.pop(entry["id"], None)
                    break  # room may have opened; count again
                if now - self._epoch(entry.get("reposted_at") or entry["posted_at"]) > timeout:
                    raise StageError(f"{unit.key}: document {entry['id']} was not processed within the wait timeout")
                # A document that is slow is asked about less and less often, so one stuck document does not
                # use up the request budget.
                polls[entry["id"]] = (time.time() + step, min(step * backoff, max_interval))
            else:
                if not asked:
                    soonest = min(polls.get(e["id"], (self._epoch(e.get("reposted_at") or e["posted_at"]) + first, 0))[0]
                                  for e in pending)
                    self._sleep(max(0.5, min(soonest - time.time(), 30.0)))

    def _check_document(self, pu: dict, unit: Unit, rec: dict, path: Path, entry: dict) -> bool:
        """One status request for a posted document. True once it is fully processed.

        Two faults of the service are handled here, both logged in the ledger and in this namespace's ingest
        record, and both limited to `max_reposts` per document:
          - the document is reported `failed`: the identical document is posted again (Supermemory reprocesses
            a failed document that is posted again);
          - processing has not started `stuck_minutes` after the post (the status is still one of the stages
            before `done`): the document is deleted and the identical document is posted again. Posting it
            again without deleting would be ignored, because an unchanged document that has not failed is
            treated as a duplicate.
        A document that reached `done` and is still forming memories is never deleted; it is waited for.
        """
        icfg = self.cfg.get("ingest", {})
        doc_id = entry["server_id"] or entry["id"]
        memory_stage = self.memory_provider == "supermemory" and icfg.get("body", {}).get("taskType", "memory") == "memory"
        missing = False
        try:
            res = self.sm.get_document(pu["namespace"], doc_id, tags={"unit": unit.key, "doc": entry["id"]})
            seq = res.seq
            system = self.sm.document_state(res.body or {})
        except CallFailed as exc:
            if exc.status != 404:
                raise
            # Not there: a stuck document was deleted and the run stopped before it was posted again.
            missing, seq, system = True, (exc.seqs[-1] if exc.seqs else None), {}
        status, dreaming = system.get("status"), system.get("dreamingStatus")
        if status == "done" and (dreaming == "done" or not memory_stage):
            entry["ready_at"] = _now()
            entry["ready_seq"] = seq
            write_json(path, rec)
            return True
        if self.memory_provider == "memos":
            if status == "failed":
                raise StageError(f"{unit.key}: MemOS task {doc_id} failed (ledger seq {seq})")
            return False
        tries = [r for r in rec.setdefault("reposts", []) if r["id"] == doc_id]
        since = self._epoch(entry.get("reposted_at") or entry["posted_at"])
        stuck = (not missing and status not in ("done", "failed")
                 and time.time() - since >= icfg.get("stuck_minutes", 15) * 60)
        if missing or status == "failed" or dreaming == "failed" or stuck:
            reason = "missing" if missing else f"stuck in {status}" if stuck else "failed"
            if len(tries) >= icfg.get("max_reposts", 3):
                raise StageError(f"{unit.key}: document {doc_id} is {reason} after {len(tries)} re-post(s) (ledger seq {seq})")
            doc = next(d for d in unit.docs if d.id == entry["id"])
            note = {"id": doc_id, "n": len(tries) + 1, "at": _now(), "reason": reason, "reported_seq": seq}
            if stuck:
                gone = self.sm.delete_documents(pu["namespace"], [doc_id], tags={"unit": unit.key, "doc": doc.id})
                note["delete_seq"] = gone.seq
                if (gone.body or {}).get("errors"):
                    raise StageError(f"{unit.key}: could not delete stuck document {doc_id}: {(gone.body or {}).get('errors')}")
            again = self.sm.add_document(pu["namespace"], self._doc_body(unit, doc),
                                         tags={"unit": unit.key, "doc": doc.id, "repost": len(tries) + 1})
            note.update({"ledger_seq": again.seq, "attempt_seqs": again.seqs})
            rec["reposts"].append(note)
            entry["reposted_at"] = _now()
            write_json(path, rec)
        return False

    # ------------------------------------------------------------------ await
    def await_ready(self) -> None:
        if self._reuses_store("await"):
            return
        if self.memory_provider == "memos":
            self._await_memos_ready()
            return
        plan = self._plan()
        icfg = self.cfg.get("ingest", {})
        interval = icfg.get("poll_seconds", 30)
        deadline = time.monotonic() + icfg.get("timeout_minutes", 24 * 60) * 60
        memory_stage = self.cfg.get("ingest", {}).get("body", {}).get("taskType", "memory") == "memory"
        max_reposts = icfg.get("max_reposts", 3)

        def work(pu: dict) -> None:
            path = self.dir / "ingest" / f"{safe_name(pu['key'])}.json"
            if not path.exists():
                raise StageError(f"{pu['key']} has not been ingested")
            rec = read_json(path)
            if len(rec["docs"]) != len(pu["docs"]):
                raise StageError(f"{pu['key']}: {len(rec['docs'])}/{len(pu['docs'])} documents ingested")
            if rec.get("ready"):
                return
            # Poll with the documented list endpoint (100 documents per page) so that a namespace holding
            # thousands of documents is checked in a few calls. A document absent from the listing is
            # checked directly with GET /ns/{namespace}/document/{id}.
            wanted = {d["server_id"] or d["id"] for d in rec["docs"]}
            by_server = {d["server_id"] or d["id"]: d["id"] for d in rec["docs"]}
            state: dict[str, dict] = {}
            while True:
                seen: dict[str, tuple[dict, int]] = {}
                cursor = None
                while True:
                    res = self.sm.list_documents(pu["namespace"], limit=100, cursor=cursor, tags={"unit": pu["key"]})
                    for item in (res.body or {}).get("documents") or []:
                        seen[item.get("id")] = (item.get("system") or {}, res.seq)
                    page = (res.body or {}).get("pagination") or {}
                    cursor = page.get("nextCursor")
                    if not cursor or not page.get("hasMore", True):
                        break
                for doc_id in wanted - set(seen):
                    res = self.sm.get_document(pu["namespace"], doc_id, tags={"unit": pu["key"], "doc": doc_id})
                    seen[doc_id] = ((res.body or {}).get("system") or {}, res.seq)
                pending = []
                for doc_id in sorted(wanted):
                    system, seq = seen[doc_id]
                    status, dreaming = system.get("status"), system.get("dreamingStatus")
                    if status == "failed" or dreaming == "failed":
                        # Supermemory reports that it could not process this document. That is a fault of the
                        # service, not a result, so the identical document is posted again, a limited number of
                        # times. Every re-post is in the ledger and listed in this namespace's ingest record.
                        tries = [r for r in rec.setdefault("reposts", []) if r["id"] == doc_id]
                        if len(tries) >= max_reposts:
                            raise StageError(f"{pu['key']}: document {doc_id} failed processing after "
                                             f"{len(tries)} re-post(s) (ledger seq {seq})")
                        unit = self._unit(pu["key"])
                        doc = next(d for d in unit.docs if d.id == doc_id or by_server.get(doc_id) == d.id)
                        res = self.sm.add_document(pu["namespace"], self._doc_body(unit, doc),
                                                   tags={"unit": pu["key"], "doc": doc.id, "repost": len(tries) + 1})
                        rec["reposts"].append({"id": doc_id, "n": len(tries) + 1, "at": _now(), "reported_failed_seq": seq,
                                               "ledger_seq": res.seq, "attempt_seqs": res.seqs})
                        write_json(path, rec)
                        state.pop(doc_id, None)
                        pending.append(doc_id)
                        continue
                    if status == "done" and (dreaming == "done" or not memory_stage):
                        state[doc_id] = {"status": status, "dreamingStatus": dreaming,
                                         "memoryCount": system.get("memoryCount"), "ledger_seq": seq}
                    else:
                        state.pop(doc_id, None)
                        pending.append(doc_id)
                if not pending:
                    break
                if time.monotonic() > deadline:
                    raise StageError(f"{pu['key']}: {len(pending)} documents not ready before timeout")
                self._sleep(interval)
            rec["ready"] = {"at": _now(), "docs": state}
            write_json(path, rec)

        self._pool(plan["units"], work, icfg.get("poll_concurrency", 8), "await")

    def _await_memos_ready(self) -> None:
        icfg = self.cfg.get("ingest", {})
        deadline = time.monotonic() + icfg.get("timeout_minutes", 120) * 60

        def work(pu: dict) -> None:
            path = self.dir / "ingest" / f"{safe_name(pu['key'])}.json"
            rec = read_json(path) if path.exists() else {"docs": []}
            if len(rec["docs"]) != len(pu["docs"]):
                raise StageError(f"{pu['key']} has not been fully ingested")
            if rec.get("ready"):
                return
            unit = self._unit(pu["key"])
            for entry in rec["docs"]:
                while not entry.get("ready_seq"):
                    if self._check_document(pu, unit, rec, path, entry):
                        break
                    if time.monotonic() > deadline:
                        raise StageError(f"{pu['key']}: MemOS task did not complete before timeout")
                    self._sleep(icfg.get("poll_seconds", 5))
            rec["ready"] = {"at": _now(), "docs": {
                d["server_id"]: {"status": "done", "task_status": "completed", "ledger_seq": d["ready_seq"]}
                for d in rec["docs"]
            }}
            write_json(path, rec)

        self._pool(self._plan()["units"], work, icfg.get("poll_concurrency", 8), "await")

    # ----------------------------------------------------------------- freeze
    def freeze(self) -> None:
        if self._reuses_store("freeze"):
            return
        path = self.dir / "freeze.json"
        if path.exists():
            return
        plan = self._plan()
        units = {}
        for pu in plan["units"]:
            rec_path = self.dir / "ingest" / f"{safe_name(pu['key'])}.json"
            rec = read_json(rec_path) if rec_path.exists() else {}
            if not rec.get("ready") or len(rec["ready"]["docs"]) != len(pu["docs"]):
                raise StageError(f"{pu['key']} is not fully processed; run `await`")
            units[pu["key"]] = {"namespace": pu["namespace"], "documents": len(pu["docs"]), "ready_at": rec["ready"]["at"]}
        write_json(path, {
            "frozen_at": _now(),
            "ledger_seq": self.ledger.seq,
            "ledger_head": self.ledger.head,
            "statement": ("Every MemOS extraction task reported completed before this point. "
                          if self.memory_provider == "memos" else
                          "Every document reported status=done and dreamingStatus=done before this point. ") +
                         "No search or reader call was made before it and no document is ingested after it.",
            "units": units,
        })
        self.log(f"frozen at ledger seq {self.ledger.seq}")

    # ----------------------------------------------------------------- answer
    def _trace_path(self, qid: str) -> Path:
        return self.dir / "questions" / f"{safe_name(qid)}.json"

    def answer(self) -> None:
        if not (self.store_dir / "freeze.json").exists():
            raise StageError("run `freeze` first; questions are only asked against a frozen store")
        _, questions = self._load()
        if self.answers_from:
            self._adopt_answers(questions)
            return
        rcfg = self.cfg["reader"]
        reader = self._client(rcfg["provider"])
        search_cfg = self.cfg.get("search", {})
        use_profile = bool(self.cfg.get("recall", {}).get("profile", False))
        # Adapter defaults (for example which metadata field identifies an item) can be overridden in [context].
        ctx_opts = {**(self.bench.context_options() if hasattr(self.bench, "context_options") else {}),
                    **self.cfg.get("context", {})}
        failures: list[str] = []
        latest_doc = {}
        if self.reference_date_mode:
            for pu in self._plan()["units"]:
                dates = [d["date"] for d in pu["docs"] if d["date"]]
                latest_doc[pu["key"]] = max(dates) if dates else None

        def reference_date(q: Question) -> tuple[str | None, str | None]:
            if not self.reference_date_mode:
                return None, None
            own = self.bench.reference_date(q) if hasattr(self.bench, "reference_date") else None
            if own:
                return own, "question date given by the dataset"
            return latest_doc.get(q.unit), "date of the latest document in the namespace"

        def work(q: Question) -> None:
            path = self._trace_path(q.qid)
            trace = read_json(path) if path.exists() else None
            # Older runners marked a failed search as judged. Resume those too.
            if trace and trace.get("status") in ("answered", "judged") and trace.get("judge", {}).get("label") != "failed_search":
                return
            ns = self.namespace(q.unit)
            tags = {"qid": q.qid}
            prior = trace or {}
            trace = {
                "qid": q.qid, "unit": q.unit, "namespace": ns, "qtype": q.qtype, "question": q.text,
                "question_date": q.question_date, "gold": q.gold, "meta": q.meta,
                "status": "started", "restarts": prior.get("restarts", -1) + 1,
                "started_at": prior.get("started_at", _now()),
            }
            if "response" in prior.get("search", {}):
                # A completed search is never repeated: a resumed question reuses the recorded response.
                trace["search"] = prior["search"]
                if "profile" in prior:
                    trace["profile"] = prior["profile"]
            write_json(path, trace)
            if "search" not in trace:
                body = {"query": self.bench.search_query(q), **search_cfg}
                ref, ref_source = reference_date(q)
                ref_rec = {"reference_date": {"header": REFERENCE_DATE_HEADER, "value": ref, "source": ref_source}} if ref else {}
                try:
                    sres = self.sm.search(ns, body, tags=tags, reference_date=ref)
                except CallFailed as exc:
                    trace.update({
                        "search": {"request": body, **ref_rec, "error": str(exc), "attempt_seqs": exc.seqs},
                        "status": "failed_search",
                    })
                    write_json(path, trace)
                    failures.append(q.qid)
                    return
                trace["search"] = {"request": sres.request_body, **ref_rec, "response": sres.body,
                                   "n_results": len(self.sm.search_results(sres.body or {})),
                                   "latency_ms": sres.latency_ms, "ledger_seq": sres.seq, "attempt_seqs": sres.seqs}
                write_json(path, trace)
            if use_profile and "profile" not in trace:
                pres = self.sm.profile(ns, {}, tags=tags)
                trace["profile"] = {"response": pres.body, "ledger_seq": pres.seq}
                write_json(path, trace)
            documents = {f"{ns}:{d.id}": d.metadata for d in self._unit(q.unit).docs}
            results = self.sm.search_results(trace["search"]["response"] or {}, documents=documents)
            profile_text = (
                format_profile(trace["profile"]["response"], sections=ctx_opts.get("profile_sections"))
                if "profile" in trace
                else None
            )
            context = format_context(results, ctx_opts)
            trace["context"] = context
            areq = self.bench.answer_request(q, context, profile_text)
            params = {**areq.get("params", {}), **rcfg.get("params", {})}
            for dropped in rcfg.get("drop_params", []):
                params.pop(dropped, None)
            try:
                ares = reader.chat(purpose="answer", model=rcfg["model"], messages=areq["messages"], params=params, tags=tags)
            except CallFailed as exc:
                trace["answer_error"] = {"error": str(exc), "attempt_seqs": exc.seqs}
                trace["status"] = "started"  # reader outage is not the memory system's result; resumable, and counted
                write_json(path, trace)
                failures.append(q.qid)
                return
            trace["answer"] = {
                "request": ares.request, "response_text": ares.text, "served_model": ares.served_model,
                "system_fingerprint": ares.system_fingerprint, "finish_reason": ares.finish_reason,
                "usage": ares.usage, "latency_ms": ares.latency_ms, "ledger_seq": ares.seq, "attempt_seqs": ares.seqs,
            }
            trace["hypothesis"] = self.bench.hypothesis(q, ares.text)
            trace["status"] = "answered"
            trace["answered_at"] = _now()
            write_json(path, trace)

        self._pool(questions, work, self.cfg.get("answer", {}).get("concurrency", 8), "answer")
        if failures:
            raise StageError(f"search or reader call failed for {len(failures)} question(s); re-run `answer` to resume: {failures[:5]}")

    def _adopt_answers(self, questions: list[Question]) -> None:
        """Copy the source run's search and answer records verbatim; only the judgement will be new."""
        for q in questions:
            path = self._trace_path(q.qid)
            if path.exists():
                continue
            src_path = self.answers_dir / "questions" / path.name
            if not src_path.exists():
                raise StageError(f"{q.qid} has no trace in run {self.answers_from!r}")
            src = read_json(src_path)
            failed = src.get("status") == "failed_search" or (src.get("judge") or {}).get("label") == "failed_search"
            if failed or "answer" not in src:
                raise StageError(f"{q.qid} was not answered in run {self.answers_from!r}")
            trace = {k: v for k, v in src.items() if k not in ("judge", "judge_error", "judged_at", "status")}
            trace["status"] = "answered"
            trace["answers_from"] = self.answers_from
            write_json(path, trace)
        self.log(f"  answer: adopted {len(questions)} recorded answers from run {self.answers_from!r}")

    # ------------------------------------------------------------------ judge
    def judge(self) -> None:
        _, questions = self._load()
        jcfg = self.cfg["judge"]
        client = self._client(jcfg["provider"])
        failures: list[str] = []

        def work(q: Question) -> None:
            path = self._trace_path(q.qid)
            if not path.exists():
                raise StageError(f"{q.qid} has not been answered")
            trace = read_json(path)
            if trace["status"] == "judged" and trace["judge"]["label"] != "failed_search":
                return
            if trace["status"] != "answered":
                raise StageError(f"{q.qid} is not answered (status {trace['status']})")

            def chat(*, model: str | None = None, messages: list[dict] | None = None, params: dict | None = None,
                     tags: dict | None = None, api: str = "chat", body: dict | None = None):
                """api="chat": chat completions. api="responses": `body` is sent to the Responses API as given,
                for official evaluators that call that API."""
                call_tags = {"qid": q.qid, **(tags or {})}
                if api == "responses":
                    return client.responses(purpose="judge", body=body, tags=call_tags)
                return client.chat(purpose="judge", model=model, messages=messages, params=params, tags=call_tags)

            try:
                outcome: JudgeOutcome = self.bench.judge(q, trace["hypothesis"], chat)
            except CallFailed as exc:
                failures.append(q.qid)
                trace["judge_error"] = {"error": str(exc), "attempt_seqs": exc.seqs}
                write_json(path, trace)
                return
            trace["judge"] = {"score": outcome.score, "label": outcome.label, "detail": outcome.detail,
                              "calls": [asdict(c) for c in outcome.calls]}
            trace["status"] = "judged"
            trace["judged_at"] = _now()
            write_json(path, trace)

        self._pool(questions, work, self.cfg.get("judge", {}).get("concurrency", 8), "judge")
        if failures:
            raise StageError(f"judge call failed for {len(failures)} question(s); re-run `judge` to resume: {failures[:5]}")

    # ------------------------------------------------------------------ score
    def rows(self) -> list[dict]:
        plan = self._plan()
        rows = []
        for pq in plan["questions"]:
            path = self._trace_path(pq["qid"])
            if not path.exists():
                raise StageError(f"{pq['qid']} has no trace; the score must cover every planned question")
            trace = read_json(path)
            if trace["status"] != "judged" or trace["judge"]["label"] == "failed_search":
                raise StageError(f"{pq['qid']} is not judged (status {trace['status']})")
            rows.append(trace_to_row(trace, getattr(self.bench, "row_extras", None)))
        return rows

    def score(self) -> dict:
        rows = self.rows()
        manifest = read_json(self.dir / "manifest.json")
        scores = {
            "run_id": manifest["run_id"],
            "benchmark": self.bench.name,
            "is_subset": manifest["is_subset"],
            "n_questions": len(rows),
            "n_failed_search_scored_zero": sum(r["status"] == "failed_search" for r in rows),
            "n_questions_restarted": sum(r["restarts"] > 0 for r in rows),
            "results": self.bench.aggregate(rows),
            "deviations_from_official_protocol": manifest["deviations_from_official_protocol"],
            "ledger": {"records": self.ledger.seq, "head": self.ledger.head},
            "scored_at": _now(),
        }
        dev = set(self.cfg["run"].get("dev_unit_keys") or [])
        dev_q = set(self.cfg["run"].get("dev_question_ids") or [])  # for a benchmark that is a single store
        if dev or dev_q:
            held = [r for r in rows if r["unit"] not in dev and r["qid"] not in dev_q]
            scores["results_excluding_dev_units"] = {"dev_unit_keys": sorted(dev), "dev_question_ids": sorted(dev_q),
                                                     "n_questions": len(held), "results": self.bench.aggregate(held)}
        if hasattr(self.bench, "export_official"):
            traces = [read_json(self._trace_path(r["qid"])) for r in rows]
            scores["official_format_export"] = self.bench.export_official(self.dir, traces)
        write_json(self.dir / "scores.json", scores)
        return scores

    # ------------------------------------------------------------------ utils
    def _pool(self, items: list, fn: Callable, workers: int, label: str) -> None:
        errors: list[BaseException] = []
        done = 0
        with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
            futures = [pool.submit(fn, item) for item in items]
            for fut in as_completed(futures):
                exc = fut.exception()
                if exc:
                    errors.append(exc)
                done += 1
                if done % 50 == 0 or done == len(futures):
                    self.log(f"  {label}: {done}/{len(futures)}")
        if errors:
            raise StageError(f"{label}: {len(errors)} task(s) failed; first: {errors[0]!r}")

    def run(self, stages: list[str] | None = None) -> None:
        table = {"plan": self.plan, "ingest": self.ingest, "await": self.await_ready, "freeze": self.freeze,
                 "answer": self.answer, "judge": self.judge, "score": self.score}
        stages = stages or STAGES
        if stages[0] != "plan":
            if not (self.dir / "manifest.json").exists():
                raise StageError("run `plan` first")
            self.plan()  # validate the manifest and plan even for --stage answer, judge or score
        for stage in stages:
            self.log(f"[{stage}]")
            table[stage]()

    def close(self) -> None:
        self.ledger.close()
        if self._owns_http:
            self.http.close()
