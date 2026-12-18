"""MemOS Cloud transport and normalization of its documented public API responses."""

from __future__ import annotations

from .transport import CallResult, RateLimiter, Transport

BASE_URL = "https://memos.memtensor.cn/api/openmem/v1"
ADD_FIELDS = {"user_id", "conversation_id", "messages", "async_mode", "allow_public", "info"}
SEARCH_FIELDS = {"memory_limit_number", "include_memory_view", "relativity"}


def document_fields(body: dict) -> dict:
    """Recover the planned document from an actual MemOS add-message request."""
    info = body.get("info") or {}
    return {
        "id": info.get("document_id"), "date": info.get("document_date"),
        "content": "\n".join(m.get("content", "") for m in body.get("messages", [])),
        "metadata": {k: v for k, v in info.items() if k not in {"document_id", "document_date"}},
    }


def search_results(body: dict, documents: dict | None = None) -> list[dict]:
    """Keep returned fact/preference text and historical metadata, without model rewriting."""
    data = body.get("data") or {}
    results = []
    for key in ("memory_detail_list", "preference_detail_list"):
        for item in data.get(key) or []:
            text = item.get("memory_value") or item.get("preference")
            if not text:
                continue
            info = {**(documents or {}).get(item.get("conversation_id"), {}), **(item.get("info") or {})}
            metadata = {k: info[k] for k in ("sessionDate", "sessionDateISO") if info.get(k)}
            if item.get("event_time"):
                metadata["temporalContext"] = {"eventDate": item["event_time"]}
            result = {"id": item.get("id"), "memory": text, "metadata": metadata,
                      "similarity": item.get("relativity")}
            if item.get("preference_type") == "implicit_preference":
                result["isInference"] = True
            results.append(result)
    if data.get("preference_note"):
        results.append({"memory": data["preference_note"]})
    return results


class Memos:
    def __init__(self, transport: Transport, *, base_url: str, api_key: str, rpm: float | None = None):
        self.t = transport
        self.base_url = base_url.rstrip("/")
        self._headers = {"Authorization": f"Token {api_key}", "Content-Type": "application/json"}
        self._limiter = RateLimiter(rpm)

    def _call(self, purpose: str, path: str, body: dict, tags: dict | None) -> CallResult:
        return self.t.request(kind="memos", purpose=purpose, method="POST", url=self.base_url + path,
                              headers=self._headers, json_body=body, tags=tags, limiter=self._limiter)

    def add_document(self, ns: str, body: dict, tags: dict | None = None) -> CallResult:
        message = {"role": "user", "content": body["content"]}
        if body.get("date"):
            message["chat_time"] = body["date"]
        payload = {
            "user_id": ns, "conversation_id": f"{ns}:{body['id']}", "messages": [message],
            "async_mode": True, "allow_public": False,
            "info": {"document_id": body["id"], "document_date": body.get("date"),
                     **body.get("metadata", {})},
        }
        return self._call("ingest.add", "/add/message", payload, tags)

    def get_document(self, ns: str, doc_id: str, tags: dict | None = None) -> CallResult:
        return self._call("ingest.status", "/get/status", {"task_id": doc_id}, tags)

    def search(self, ns: str, body: dict, tags: dict | None = None, reference_date: str | None = None) -> CallResult:
        if reference_date is not None:
            raise ValueError("MemOS does not implement Supermemory's reference-date header")
        return self._call("search", "/search/memory", {"user_id": ns, **body}, tags)

    def delete_namespace(self, ns: str, tags: dict | None = None) -> CallResult:
        return self._call("cleanup.delete_namespace", "/delete/memory", {"user_id": ns}, tags)

    @staticmethod
    def document_id(body: dict) -> str:
        return body["data"]["task_id"]

    @staticmethod
    def document_state(body: dict) -> dict:
        status = body["data"]["status"]
        return {"status": "done" if status == "completed" else status, "task_status": status}

    search_results = staticmethod(search_results)
