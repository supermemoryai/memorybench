"""Record what the Python protocol runner does, as fixtures for the TypeScript port's parity tests.

Offline and free: Supermemory and the model providers are the in-process fakes of protocol.fakes, with a search
that returns every result shape the context formatter reads, an Anthropic Messages route, and deterministic
reader and judge replies chosen by hashing the request. Every published config chain runs on a subset of units:
the ingest run, the reader runs that reuse its store, and the re-judging runs that reuse their answers. Time is
virtual, so status polls, retries and timestamps are reproducible.

The fixture keeps a digest of every ledger record and every file each run writes, after `normalize` (below), and
scores.json in full. `--dump DIR` also writes the normalized records and files, for reading a mismatch.

    PYTHONPATH=src data/protocol/.venv/bin/python scripts/protocol/parity_fixtures.py [--only lme] [--dump DIR]
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import re
import shutil
import sys
import tempfile
import time as real_time
import tomllib
from pathlib import Path
from types import SimpleNamespace

import httpx

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "src"))

from protocol import ledger as ledger_mod  # noqa: E402
from protocol import pipeline as pipeline_mod  # noqa: E402
from protocol import official, registry  # noqa: E402
from protocol import transport as transport_mod  # noqa: E402
from protocol.fakes import LLM_HOST, SM_HOST, FakeLLM, FakeSupermemory, _tokens  # noqa: E402
from protocol.pipeline import Run  # noqa: E402
from protocol.report import build_report  # noqa: E402
from protocol.verify import verify_run  # noqa: E402

import port_wording  # noqa: E402

FIXTURES = REPO / "src/protocol/tests/fixtures"
CONFIGS = REPO / "src/benchmarks"
SPEC = json.loads((FIXTURES / "responder.json").read_text(encoding="utf-8"))
START = 1_800_000_000.0

# Keys whose values belong to the runtime, not to the protocol: wall-clock ledger stamps and latencies, the hash
# chain (it covers response bodies, whose number spelling differs between runtimes), headers (SDK-specific), and
# the manifest's interpreter, platform and source hash. In the HTML report, which prints JSON, hashes are masked,
# integral floats are written as ints, and the code version (git commit and dirty flag) is dropped.
VOLATILE = {"ts", "prev", "hash", "head", "ledger_head", "latency_ms", "headers", "code", "python", "runtime", "platform"}
LONG = 400
TEXT_HASH = re.compile(r"\b[0-9a-f]{64}\b")
TEXT_FLOAT = re.compile(r"(?<![A-Za-z0-9_.])(-?[0-9]+)\.0(?![A-Za-z0-9_.])")
TEXT_CODE = re.compile(r"(<summary>Code version</summary><pre>).*?(</pre>)", re.S)
# A re-check command quotes a path only where the checkout's location needs it; the fixture must not depend on that
QUOTED_PATH = re.compile(r"'(<(?:RUNS|REPO)>[^']*)'")


# ------------------------------------------------------------------------------------------------ helpers

def sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def normalize(value, roots: dict[str, str]):
    """What both runtimes must agree on: integral floats as ints (JSON numbers carry no type in JavaScript),
    machine paths as unquoted placeholders, long strings as their digest, runtime-specific keys dropped."""
    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, float):
        return int(value) if value == value and value not in (float("inf"), float("-inf")) and value.is_integer() else value
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        for path, name in roots.items():
            value = value.replace(path, name)
        value = QUOTED_PATH.sub(r"\1", value)
        return value if len(value) <= LONG else f"<sha256:{sha(value)[:16]} len:{len(value)}>"
    if isinstance(value, list):
        return [normalize(v, roots) for v in value]
    return {k: normalize(v, roots) for k, v in value.items() if k not in VOLATILE}


def canonical(value) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def digest(value) -> str:
    return sha(canonical(value))[:16]


def key_order(value, path: str = "") -> list[str]:
    """Every dict key path in the order the dict holds them: what `digest`, which sorts keys, does not see."""
    if isinstance(value, dict):
        out = []
        for k, v in value.items():
            out.append(f"{path}/{k}")
            out.extend(key_order(v, f"{path}/{k}"))
        return out
    if isinstance(value, list):
        return [p for i, v in enumerate(value) for p in key_order(v, f"{path}[{i}]")]
    return []


class VirtualTime:
    """Stands in for the `time` module of the pipeline, transport and ledger: sleeping advances the clock."""

    def __init__(self) -> None:
        self.t = START

    def time(self) -> float:
        return self.t

    def monotonic(self) -> float:
        return self.t

    def sleep(self, seconds: float) -> None:
        self.t += max(0.0, seconds)

    def gmtime(self, secs: float | None = None):
        return real_time.gmtime(self.t if secs is None else secs)

    strftime = staticmethod(real_time.strftime)


# ------------------------------------------------------------------------------------------------- fakes

class ParitySupermemory(FakeSupermemory):
    """FakeSupermemory whose search also returns memories, event dates, related memories and document summaries."""

    def _search(self, ns: str, body: dict) -> dict:
        q = _tokens(body["query"])
        scored = []
        for doc_id, doc in self.namespaces.get(ns, {}).items():
            content = doc["body"]["content"]
            meta = doc["body"].get("metadata") or {}
            for n, para in enumerate(p for p in content.split("\n") if p.strip()):
                overlap = len(q & _tokens(para))
                if overlap:
                    scored.append((overlap / (len(q) or 1), f"{doc_id}:{n}", para, meta, doc_id))
        scored.sort(key=lambda s: (-s[0], s[1]))
        top = scored[: body.get("limit", 10)]
        related_on = bool((body.get("include") or {}).get("related"))
        results = []
        for i, (sim, cid, text, meta, doc_id) in enumerate(top):
            h = int(sha(cid)[:8], 16)
            r: dict = {"id": cid, "similarity": round(min(sim, 1.0), 4), "metadata": dict(meta)}
            if h % 3 == 0:
                r["chunk"] = text
            else:
                r["memory"] = text + (" " if h % 5 == 0 else "")
                r["isInference"] = h % 7 == 0
                r["isLatest"] = h % 11 != 0
            if h % 4 == 1:
                day = str(meta.get("sessionDateISO") or "")[:10]
                choices = [[day], day, ["2023-01-01", "2023-01-02", "2023-01-03"], ["2023-05-01", "bad", "2023-05-01"],
                           None, ["2023-02-10", "2023-01-09"], ["2023-03-01", "2023-03-02", "2023-03-04"]]
                r["metadata"]["temporalContext"] = {"documentDate": day, "eventDate": choices[(h >> 4) % len(choices)]}
            included: dict = {}
            if related_on and h % 4 != 3:
                others = [s[2] for s in scored[i + 1:i + 8]] or [text]
                groups: dict = {}
                for g, group in enumerate(("parents", "children", "siblings")):
                    items = []
                    for k in range((h >> (g * 3)) % 7):
                        relation = ["updates", "extends", "derives", "other"][(h >> (k + g)) % 4]
                        memory = text if k == 2 else ("" if k == 4 else others[(k + g) % len(others)])
                        item = {"memory": memory, "relation": relation, "metadata": dict(meta)}
                        if k % 2:
                            item["isLatest"] = False
                        items.append(item)
                    if items or g == 1:
                        groups[group] = items
                included["related"] = groups
            if h % 6 == 2:
                included["document"] = {"id": doc_id, "summary": f"  Summary of\n  {doc_id}  ", "metadata": dict(meta)}
            if included:
                r["included"] = included
            results.append(r)
        return {"results": results, "searchTime": 1}


class ParityLLM(FakeLLM):
    """FakeLLM with an Anthropic Messages route."""

    def handle(self, request: httpx.Request) -> httpx.Response:
        if not request.url.path.endswith("/v1/messages"):
            return super().handle(request)
        body = json.loads(request.content)
        self.requests.append(body)
        return httpx.Response(200, json={
            "id": f"msg-fake-{len(self.requests)}", "type": "message", "role": "assistant", "model": body["model"],
            "content": [{"type": "text", "text": self.responder(body)}], "stop_reason": "end_turn",
            "stop_sequence": None, "usage": {"input_tokens": 0, "output_tokens": 0}})


def responder(family: str, reader_model: str | None):
    """Deterministic replies: the request's model and last message pick a template from responder.json, and
    `{line}` is filled with one non-blank line of that message."""

    def respond(body: dict) -> str:
        model = body["model"]
        msgs = body.get("messages") or []
        last = msgs[-1]["content"] if msgs else ""
        if not isinstance(last, str):
            last = canonical(last)
        pick = int(sha(model + "\n" + last)[:8], 16)
        role = "reader" if reader_model and (model == reader_model or model.endswith("/" + reader_model)) else "judge"
        options = SPEC[family][role]
        text = options[pick % len(options)]
        lines = [line for line in last.split("\n") if line.strip()]
        line = lines[(pick >> 8) % len(lines)].strip() if lines else ""
        return text.replace("{line}", line)

    return respond


def fake_http(sm: FakeSupermemory, llm: FakeLLM) -> httpx.Client:
    def route(request: httpx.Request) -> httpx.Response:
        if request.url.host == SM_HOST:
            return sm.handle(request)
        if request.url.host == LLM_HOST:
            return llm.handle(request)
        return httpx.Response(599, json={"error": f"offline test: unexpected host {request.url.host}"})

    return httpx.Client(transport=httpx.MockTransport(route))


def fake_sdk_http(sm: FakeSupermemory, llm: FakeLLM):
    """The same fakes for the Anthropic SDK, which brings its own HTTP package (httpx2)."""
    import httpx2

    def route(request):
        req = httpx.Request(request.method, str(request.url), headers=list(request.headers.raw), content=request.content)
        res = (sm.handle if req.url.host == SM_HOST else llm.handle)(req)
        return httpx2.Response(res.status_code, headers=list(res.headers.raw), content=res.content)

    return httpx2.Client(transport=httpx2.MockTransport(route))


# ------------------------------------------------------------------------------------------------- cases

# family -> (benchmark config folder, units in the subset, run ids of the chain in order: (run id, config file))
CASES: dict[str, dict] = {
    "lme": {
        "units": ["e47becba", "0862e8bf_abs", "0a995998", "88432d0a_abs", "8a2466db", "gpt4_59149c77",
                  "gpt4_70e84552_abs", "6a1eabeb", "6aeb4375_abs", "7161e7e2",
                  "71017276", "21436231"],  # all digits: a JavaScript object would list these first
        "chain": [
            ("ordered1-lme", "longmemeval/configs/lme.toml"),
            ("final1-lme-sol", "longmemeval/configs/lme-sol.toml"),
            ("final1-lme-sonnet", "longmemeval/configs/lme-sonnet.toml"),
            ("rejudge-lme-sol-luna", "longmemeval/configs/lme-sol-rejudge-luna.toml"),
            ("rejudge-lme-sol-sol62", "longmemeval/configs/lme-sol-rejudge-sol62.toml"),
            ("rejudge-lme-sonnet-luna", "longmemeval/configs/lme-sonnet-rejudge-luna.toml"),
            ("rejudge-lme-sonnet-sol62", "longmemeval/configs/lme-sonnet-rejudge-sol62.toml"),
            ("template-lme", "longmemeval/configs/template.toml", {"reader": {"provider": "openai", "model": "fake-reader", "rationale": "parity test double"}}),
        ],
    },
    "locomo": {
        "units": ["conv-26", "conv-30"],
        "chain": [
            ("ordered1-locomo", "locomo/configs/locomo.toml"),
            ("final1-locomo-sol", "locomo/configs/locomo-sol.toml"),
            ("final1-locomo-sonnet", "locomo/configs/locomo-sonnet.toml"),
            ("rejudge-locomo-sol-luna", "locomo/configs/locomo-sol-rejudge-luna.toml"),
            ("rejudge-locomo-sol-sol62", "locomo/configs/locomo-sol-rejudge-sol62.toml"),
            ("rejudge-locomo-sonnet-luna", "locomo/configs/locomo-sonnet-rejudge-luna.toml"),
            ("rejudge-locomo-sonnet-sol62", "locomo/configs/locomo-sonnet-rejudge-sol62.toml"),
            ("template-locomo-judge", "locomo/configs/template-llm-judge.toml", {"reader": {"provider": "anthropic", "model": "fake-reader", "rationale": "parity test double"}}),
            ("template-locomo-f1", "locomo/configs/template-official-f1.toml", {"reader": {"provider": "openai", "model": "fake-reader", "rationale": "parity test double"}}),
        ],
    },
    "beam": {
        "units": ["100K-01", "100K-04"],
        "chain": [
            ("ordered1-beam100k", "beam/configs/beam100k.toml"),
            ("final1-beam100k-sol", "beam/configs/beam100k-sol.toml"),
            ("final1-beam100k-sonnet", "beam/configs/beam100k-sonnet.toml"),
            ("rejudge-beam100k-sol-luna", "beam/configs/beam100k-sol-rejudge-luna.toml"),
            ("rejudge-beam100k-sonnet-luna", "beam/configs/beam100k-sonnet-rejudge-luna.toml"),
            ("rejudge-beam100k-sonnet-sol62", "beam/configs/beam100k-sonnet-rejudge-sol62.toml"),
            ("template-beam", "beam/configs/template.toml", {"reader": {"provider": "openai", "model": "fake-reader", "rationale": "parity test double"}}),
        ],
    },
    # One namespace holds the whole archive: the subset keeps its oldest documents and a few questions
    "atm": {
        "units": ["archive"],
        "subset": {"max_docs_per_unit": 120, "max_questions_per_unit": 40},
        "chain": [
            ("ordered2-atm", "atmbench/configs/atm.toml"),
            ("final-atm-sol", "atmbench/configs/atm-sol.toml"),
            ("final-atm-sonnet", "atmbench/configs/atm-sonnet.toml"),
            ("template-atm", "atmbench/configs/template.toml", {"reader": {"provider": "anthropic", "model": "fake-reader", "rationale": "parity test double"}}),
        ],
    },
}


def harness_config(toml_cfg: dict, run_id: str, units: list[str], overrides: dict, subset: dict | None = None) -> dict:
    """The published config, pointed at the fakes: one worker per stage so the order is fixed, no request rate
    limit (it only spaces calls in time), and a subset of units."""
    cfg = copy.deepcopy(toml_cfg)
    cfg["run"]["id"] = run_id
    cfg["run"]["subset"] = {"unit_keys": units, **(subset or {})}
    cfg["supermemory"]["base_url"] = f"https://{SM_HOST}"
    cfg["supermemory"].pop("rpm", None)
    for pcfg in cfg.get("providers", {}).values():
        pcfg["base_url"] = f"https://{LLM_HOST}" + ("" if pcfg.get("type") == "anthropic" else "/v1")
        pcfg.pop("rpm", None)
    for section in ("ingest", "answer", "judge"):
        cfg.setdefault(section, {})["concurrency"] = 1
    cfg["ingest"]["poll_concurrency"] = 1
    for section, values in overrides.items():
        cfg.setdefault(section, {}).update(values)
    return cfg


def env_for(cfg: dict) -> dict:
    names = [cfg["supermemory"]["api_key_env"], *(p["api_key_env"] for p in cfg.get("providers", {}).values())]
    return {name: f"fake-{name.lower()}" for name in names}


def failures(units, questions) -> dict:
    """Injected faults for the ingest run: retried HTTP errors, a document that fails once, one that sticks."""
    first, second = units[0], units[1 if len(units) > 1 else 0]
    return {
        "polls_until_done": 2,
        "fail_plan": [(r"/search$", 429), (r"/document$", 503), (r"/list/documents$", 500), (r"/document$", 502)],
        "failing_docs": {first.docs[min(1, len(first.docs) - 1)].id: 1},
        "stuck_docs": {second.docs[min(2, len(second.docs) - 1)].id: 1},
    }


# --------------------------------------------------------------------------------------------- recording

def record_run(run_dir: Path, roots: dict[str, str], dump: Path | None) -> dict:
    out: dict = {"files": {}, "ledger": [], "files_order": {}, "ledger_order": []}
    full: dict = {"files": {}, "ledger": []}
    # Split on "\n" only: a document may hold other line separators (U+2028, U+0085), written unescaped
    for line in filter(None, (run_dir / "ledger.jsonl").read_text(encoding="utf-8").split("\n")):
        rec = normalize(json.loads(line), roots)
        out["ledger"].append(digest(rec))
        out["ledger_order"].append(digest(key_order(rec)))
        full["ledger"].append(rec)
    for path in sorted(p for p in run_dir.rglob("*") if p.is_file() and p.name != "ledger.jsonl"):
        rel = path.relative_to(run_dir).as_posix()
        text = path.read_text(encoding="utf-8")
        if path.suffix == ".json":
            value = normalize(json.loads(text), roots)
            if rel == "manifest.json":
                value["provenance"] = port_wording.in_provenance(value["provenance"])
            out["files"][rel] = digest(value)
            out["files_order"][rel] = digest(key_order(value))
            full["files"][rel] = value
        else:
            for p, name in roots.items():
                text = text.replace(p, name)
            text = port_wording.in_report(text)
            text = TEXT_FLOAT.sub(r"\1", TEXT_HASH.sub("<sha256>", TEXT_CODE.sub(r"\1\2", text)))
            out["files"][rel] = sha(text)[:16]
            full["files"][rel] = text
    scores = run_dir / "scores.json"
    out["scores"] = normalize(json.loads(scores.read_text(encoding="utf-8")), roots) if scores.exists() else None
    if dump:
        dump.mkdir(parents=True, exist_ok=True)
        (dump / f"{run_dir.name}.json").write_text(json.dumps(full, ensure_ascii=False, indent=1, sort_keys=True))
    return out


def run_case(family: str, case: dict, dump: Path | None) -> dict:
    vt = VirtualTime()
    for mod in (pipeline_mod, transport_mod, ledger_mod):
        mod.time = vt
    root = Path(tempfile.mkdtemp(prefix=f"parity-{family}-"))
    roots = {str(root): "<RUNS>", str(REPO): "<REPO>"}
    fixture: dict = {"units": case["units"], "start": START, "runs": []}
    sm = None
    try:
        for run_id, config, *rest in case["chain"]:
            overrides = rest[0] if rest else {}
            toml_cfg = tomllib.loads((CONFIGS / config).read_text(encoding="utf-8"))
            cfg = harness_config(toml_cfg, run_id, case["units"], overrides, case.get("subset"))
            factory = registry.get(cfg["run"]["benchmark"])
            if sm is None or not (cfg["run"].get("ingest_from") or cfg["run"].get("answers_from")):
                bench = factory(cfg.get("benchmark", {}), official.DATA)
                units, questions = bench.load()
                units = [u for u in units if u.key in case["units"]]
                faults = failures(units, questions) if sm is None else {"polls_until_done": 2, "fail_plan": [(r"/search$", 429)]}
                sm = ParitySupermemory(**faults)
                fixture.setdefault("faults", {})[run_id] = {**faults, "fail_plan": [list(f) for f in faults["fail_plan"]]}
            reader = None if cfg["run"].get("answers_from") else cfg.get("reader", {}).get("model")
            llm = ParityLLM(responder(family, reader))
            http = fake_http(sm, llm)
            run = Run(root / run_id, copy.deepcopy(cfg), factory, http_client=http,
                      provider_http={"anthropic": fake_sdk_http(sm, llm)}, env=env_for(cfg), sleep=vt.sleep, log=lambda m: None)
            error = None
            try:
                run.run()
            except pipeline_mod.StageError as exc:  # a config the Python runner rejects: the port must reject it too
                error = str(exc)
            finally:
                run.close()
            entry = {"id": run_id, "config_file": config, "overrides": overrides, "toml": toml_cfg, "config": cfg,
                     "env": env_for(cfg), "reader": reader, "error": error}
            if error is None:
                bench = factory(cfg.get("benchmark", {}), official.DATA)
                verification = verify_run(root / run_id, bench.aggregate, getattr(bench, "row_extras", None))
                build_report(root / run_id, bench.aggregate, getattr(bench, "row_extras", None))
                entry["verification"] = normalize(verification, roots)
            entry["clock_after"] = vt.t
            entry.update(record_run(root / run_id, roots, dump))
            fixture["runs"].append(entry)
            print(f"{family}: {run_id}: {len(entry['ledger'])} ledger records, {len(entry['files'])} files, "
                  + (f"error: {error}" if error else f"verified={entry['verification']['ok']}"))
    finally:
        shutil.rmtree(root, ignore_errors=True)
    return fixture


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--only", action="append", help="family to record (repeatable)")
    parser.add_argument("--dump", type=Path, help="also write normalized records and files here")
    args = parser.parse_args()
    for family, case in CASES.items():
        if args.only and family not in args.only:
            continue
        fixture = run_case(family, case, args.dump / family if args.dump else None)
        path = FIXTURES / "pipeline" / f"{family}.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(fixture, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        print(f"wrote {path.relative_to(REPO)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
