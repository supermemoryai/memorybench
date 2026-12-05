"""In-process stand-ins for Supermemory and a model provider, for offline tests.

They exist to exercise the harness end to end (ledger, retries, freeze rule,
traces, scoring, verification) without network access or spend. They follow the
documented v5 request and response shapes. They say nothing about how the real
service performs, and no number produced with them is a benchmark result.
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable

import httpx

SM_HOST = "fake.supermemory.test"
LLM_HOST = "fake.llm.test"


def _tokens(text: str) -> set[str]:
    return set(re.findall(r"[a-z0-9]+", text.lower()))


class FakeSupermemory:
    def __init__(self, *, polls_until_done: int = 1, fail_plan: list[tuple[str, int]] | None = None,
                 failing_docs: dict[str, int] | None = None, stuck_docs: dict[str, int] | None = None):
        self.failing_docs = dict(failing_docs or {})  # document id -> how many posts of it end in status "failed"
        self.stuck_docs = dict(stuck_docs or {})      # document id -> how many posts of it never leave "queued"
        self.deleted: list[tuple[str, str]] = []
        self.posts: dict[tuple[str, str], int] = {}
        self.namespaces: dict[str, dict[str, dict]] = {}
        self.polls_until_done = polls_until_done
        self.fail_plan = list(fail_plan or [])  # [(path regex, status)] consumed in order, one per matching request
        self.requests: list[httpx.Request] = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path = request.url.path
        for i, (pattern, status) in enumerate(self.fail_plan):
            if re.search(pattern, path):
                self.fail_plan.pop(i)
                return httpx.Response(status, json={"error": "injected failure"})
        body = json.loads(request.content) if request.content else {}
        m = re.fullmatch(r"/ns/([^/]+)/document", path)
        if m and request.method == "POST":
            allowed = {"content", "id", "metadata", "supportingContext", "date", "group", "taskType", "dreaming"}
            if set(body) - allowed:  # the real API rejects unknown body keys
                return httpx.Response(400, json={"error": f"unknown keys {sorted(set(body) - allowed)}"})
            docs = self.namespaces.setdefault(m.group(1), {})
            existing = docs.get(body["id"])
            if existing and not existing.get("failed") and existing["body"] == body:
                # as the real service: an unchanged document that has not failed is a duplicate and is ignored
                return httpx.Response(200, json={"id": body["id"], "status": "queued" if existing.get("stuck") else "done"})
            n = self.posts[(m.group(1), body["id"])] = self.posts.get((m.group(1), body["id"]), 0) + 1
            docs[body["id"]] = {"body": body, "polls": 0, "failed": n <= self.failing_docs.get(body["id"], 0),
                                "stuck": n <= self.stuck_docs.get(body["id"], 0)}
            return httpx.Response(200, json={"id": body["id"], "status": "queued"})
        if m and request.method == "DELETE":
            docs = self.namespaces.get(m.group(1), {})
            errors = [{"id": i, "error": "not found"} for i in body.get("ids", []) if i not in docs]
            for i in body.get("ids", []):
                if docs.pop(i, None) is not None:
                    self.deleted.append((m.group(1), i))
            return httpx.Response(200, json={"count": len(body.get("ids", [])) - len(errors), "errors": errors})
        m = re.fullmatch(r"/ns/([^/]+)/document/([^/]+)", path)
        if m and request.method == "GET":
            doc = self.namespaces.get(m.group(1), {}).get(m.group(2))
            if not doc:
                return httpx.Response(404, json={"error": "not found"})
            if doc.get("stuck") or doc.get("failed"):
                return httpx.Response(200, json={"id": m.group(2), "system": {
                    "status": "queued" if doc.get("stuck") else "failed", "dreamingStatus": "dreaming", "memoryCount": 0}})
            doc["polls"] += 1
            done = doc["polls"] >= self.polls_until_done
            return httpx.Response(200, json={"id": m.group(2), "system": {
                "status": "done" if done else "embedding", "dreamingStatus": "done" if done else "dreaming",
                "memoryCount": 1 if done else 0}})
        m = re.fullmatch(r"/ns/([^/]+)/list/documents", path)
        if m and request.method == "POST":
            docs = self.namespaces.get(m.group(1), {})
            ids = sorted(docs)
            limit = int(request.url.params.get("limit", 10))
            start = int(request.url.params.get("cursor") or 0)
            items = []
            for doc_id in ids[start:start + limit]:
                docs[doc_id]["polls"] += 1
                done = docs[doc_id]["polls"] >= self.polls_until_done
                system = {"status": "done" if done else "embedding", "dreamingStatus": "done" if done else "dreaming"}
                if docs[doc_id].get("failed"):
                    system = {"status": "failed", "dreamingStatus": None}
                if docs[doc_id].get("stuck"):
                    system = {"status": "queued", "dreamingStatus": "dreaming"}
                items.append({"id": doc_id, "metadata": docs[doc_id]["body"].get("metadata") or {}, "system": system})
            more = start + limit < len(ids)
            return httpx.Response(200, json={"documents": items, "chunks": [], "memories": [], "pagination": {
                "limit": limit, "hasMore": more, "nextCursor": str(start + limit) if more else None}})
        m = re.fullmatch(r"/ns/([^/]+)/search", path)
        if m and request.method == "POST":
            allowed = {"query", "searchMode", "limit", "threshold", "rerank", "rewriteQuery", "filter", "include"}
            if set(body) - allowed:
                return httpx.Response(400, json={"error": f"unknown keys {sorted(set(body) - allowed)}"})
            return httpx.Response(200, json=self._search(m.group(1), body))
        m = re.fullmatch(r"/ns/([^/]+)/profile", path)
        if m and request.method == "POST":
            return httpx.Response(200, json={"profile": {"static": [], "dynamic": [], "buckets": {}}})
        return httpx.Response(404, json={"error": f"no route {request.method} {path}"})

    def _search(self, ns: str, body: dict) -> dict:
        q = _tokens(body["query"])
        scored = []
        for doc_id, doc in self.namespaces.get(ns, {}).items():
            content = doc["body"]["content"]
            meta = doc["body"].get("metadata") or {}
            for n, para in enumerate(p for p in content.split("\n") if p.strip()):
                overlap = len(q & _tokens(para))
                if overlap:
                    scored.append((overlap / (len(q) or 1), f"{doc_id}:{n}", para, meta))
        scored.sort(key=lambda s: (-s[0], s[1]))
        results = [{"id": cid, "chunk": text, "similarity": round(min(sim, 1.0), 4), "metadata": meta,
                    "isLatest": True, "isInference": False, "system": {"updatedAt": "2026-01-01T00:00:00Z"}}
                   for sim, cid, text, meta in scored[: body.get("limit", 10)]]
        return {"results": results, "searchTime": 1}


class FakeLLM:
    """`responder(body) -> str` decides the completion text; the default echoes a fixed string."""

    def __init__(self, responder: Callable[[dict], str] | None = None):
        self.responder = responder or (lambda body: "ok")
        self.requests: list[dict] = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        self.requests.append(body)
        if request.url.path.endswith("/responses"):
            probe = {**body, "messages": body["input"] if isinstance(body.get("input"), list)
                     else [{"role": "user", "content": body.get("input", "")}]}
            return httpx.Response(200, json={
                "id": f"resp-fake-{len(self.requests)}", "object": "response", "model": body["model"], "status": "completed",
                "output": [{"type": "message", "role": "assistant",
                            "content": [{"type": "output_text", "text": self.responder(probe)}]}],
                "usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}})
        text = self.responder(body)
        return httpx.Response(200, json={
            "id": f"chatcmpl-fake-{len(self.requests)}", "model": body["model"], "system_fingerprint": "fp_fake",
            "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": text}}],
            "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
        })


def fake_http(sm: FakeSupermemory, llm: FakeLLM) -> httpx.Client:
    def route(request: httpx.Request) -> httpx.Response:
        if request.url.host == SM_HOST:
            return sm.handle(request)
        if request.url.host == LLM_HOST:
            return llm.handle(request)
        return httpx.Response(599, json={"error": f"offline test: unexpected host {request.url.host}"})

    return httpx.Client(transport=httpx.MockTransport(route))


def fake_config(benchmark: str, run_id: str, **run_overrides) -> dict:
    return {
        "run": {"id": run_id, "benchmark": benchmark, "namespace_prefix": "offline", **run_overrides},
        "supermemory": {"base_url": f"https://{SM_HOST}", "api_key_env": "FAKE_SM_KEY"},
        "providers": {"fake": {"base_url": f"https://{LLM_HOST}/v1", "api_key_env": "FAKE_LLM_KEY"}},
        "reader": {"provider": "fake", "model": "fake-reader", "rationale": "offline test double; not a model"},
        "judge": {"provider": "fake"},
        "search": {"limit": 5},
        "ingest": {"poll_seconds": 0, "concurrency": 2},
        "transport": {"max_attempts": 3, "backoff_base": 0},
    }


FAKE_ENV = {"FAKE_SM_KEY": "sm_fake_key_for_offline_tests", "FAKE_LLM_KEY": "sk-fake-key-for-offline-tests"}
