"""Text retrieval over LongMemEval-V2 trajectories with Supermemory Cloud."""

import json
import os
import random
import time
import uuid
from urllib.parse import quote

import httpx
from memory_modules.memory import Memory, register_memory

RETRYABLE_STATUS = {408, 429, 500, 502, 503, 504}


@register_memory
class CloudMemory(Memory):
    memory_type = "supermemory_cloud"

    def __init__(self, memory_params):
        super().__init__(memory_params)
        params = memory_params or {}
        # The official harness builds one instance per distinct evaluation history.
        # A fresh namespace prevents a different question's history entering search.
        self.namespace = params.get("namespace") or f"lme-v2-{uuid.uuid4().hex}"
        self.documents = 0
        self.restoring = params.get("restoring", False)
        self.max_attempts = int(params.get("max_attempts", 12))
        self.first_poll_seconds = float(params.get("first_poll_seconds", 10.0))
        self.poll_interval_seconds = float(params.get("poll_interval_seconds", 5.0))
        self.search_limit = int(params.get("search_limit", 10))
        self.include_related = bool(params.get("include_related", False))
        origin = params.get("base_url", "https://api.supermemory.ai").rstrip("/")
        self.client = httpx.Client(
            base_url=f"{origin}/ns/{self.namespace}/",
            headers={"Authorization": f"Bearer {os.environ['SUPERMEMORY_API_KEY']}"},
            timeout=90,
        )

    def _request_json(self, method: str, path: str, **kwargs):
        last_exc: Exception | None = None
        for attempt in range(1, self.max_attempts + 1):
            if method == "POST" and path == "document" and attempt > 1:
                existing = self._stored_document(kwargs["json"])
                if existing is not None:
                    return existing
            try:
                resp = self.client.request(method, path, **kwargs)
                if resp.status_code in RETRYABLE_STATUS and attempt < self.max_attempts:
                    retry_after = resp.headers.get("retry-after")
                    try:
                        delay = float(retry_after) if retry_after else min(60.0, 2.0 * (1.7 ** (attempt - 1)))
                    except ValueError:
                        delay = min(60.0, 2.0 * (1.7 ** (attempt - 1)))
                    time.sleep(delay + random.uniform(0.0, 0.5))
                    continue
                resp.raise_for_status()
                return resp.json()
            except (httpx.TransportError, httpx.TimeoutException) as exc:
                last_exc = exc
                if attempt >= self.max_attempts:
                    raise
                delay = min(60.0, 2.0 * (1.7 ** (attempt - 1)))
                time.sleep(delay + random.uniform(0.0, 0.5))
        if last_exc:
            raise last_exc
        raise RuntimeError(f"Supermemory request failed after {self.max_attempts} attempts: {method} {path}")

    def _stored_document(self, expected):
        deadline = time.monotonic() + 1200
        seen = False
        while True:
            try:
                item = self._request_json("GET", "document/" + quote(expected["id"], safe=""))
            except httpx.HTTPStatusError as exc:
                if not seen and exc.response.status_code == 404:
                    return None
                raise
            seen = True
            metadata = item.get("metadata") or {}
            if (item.get("id") != expected["id"]
                    or any(metadata.get(k) != v for k, v in expected["metadata"].items())):
                break
            # Cloud accepts the ID before publishing the trimmed document text.
            status = (item.get("system") or {}).get("status")
            if status not in {"queued", "extracting", "chunking", "embedding", "indexing", "processing"}:
                if status != "failed" and item.get("content") in (expected["content"], expected["content"].strip()):
                    return item
                break
            if time.monotonic() >= deadline:
                raise TimeoutError(f"Cloud document still processing: {expected['id']}")
            time.sleep(self.poll_interval_seconds)
        raise RuntimeError(f"Cannot reconcile saved trajectory document {expected['id']}")

    def insert(self, trajectory):
        # Keep the states and actions in order. Index accessibility text; the
        # upstream reader handles any question image separately.
        states = [{k: v for k, v in state.items() if k != "screenshot"}
                  for state in trajectory["states"]]
        text = "\n".join(json.dumps(state, ensure_ascii=False) for state in states)
        header = json.dumps({k: v for k, v in trajectory.items() if k != "states"},
                            ensure_ascii=False)
        pending = []
        for start in range(0, max(len(text), 1), 32000):
            document = {
                "id": f"{trajectory['id']}-{start}",
                "content": header + "\n" + text[start:start + 32000],
                "metadata": {"trajectoryId": trajectory["id"], "offset": start},
                "dreaming": "instant",
            }
            result = self._stored_document(document) if self.restoring else None
            if result is None:
                # Chunks are submitted serially. The first missing ID ends the saved prefix.
                self.restoring = False
                result = self._request_json("POST", "document", json=document)
            pending.append(result["id"])
            self.documents += 1

        deadline = time.monotonic() + 1200
        time.sleep(self.first_poll_seconds)
        while pending:
            for doc_id in pending.copy():
                system = self._request_json("GET", "document/" + quote(doc_id, safe=""))["system"]
                status = (system["status"], system["dreamingStatus"])
                if status == ("done", "done"):
                    pending.remove(doc_id)
                elif "failed" in status:
                    raise RuntimeError(f"Cloud ingestion failed for {doc_id}: {status}")
            if pending:
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"Cloud documents still processing in {self.namespace}: {pending}")
                time.sleep(self.poll_interval_seconds)

    def query(self, query, query_image=None):
        body = {"query": query, "searchMode": "hybrid", "limit": self.search_limit}
        if self.include_related:
            body["include"] = {"related": True}
        results = self._request_json("POST", "search", json=body)["results"]
        evidence = []
        seen = set()

        def add(hit):
            text = hit.get("memory") or hit.get("chunk")
            if isinstance(text, str) and text.strip() and (not self.include_related or text not in seen):
                evidence.append({"type": "text", "value": text})
                seen.add(text)

        for hit in results:
            add(hit)
            if self.include_related:
                related = (hit.get("included") or {}).get("related") or {}
                for group in ("parents", "children", "siblings"):
                    for item in related.get(group) or []:
                        add(item)
        return evidence

    def post_query_hook(self, **kwargs):
        return {"namespace": self.namespace, "documents_ready": self.documents}
