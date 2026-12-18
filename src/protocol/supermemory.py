"""Supermemory Cloud client: public, documented v5 endpoints only.

Reference: https://supermemory.ai/docs (v5 API reference). Request bodies contain
only fields that appear in the public reference. Calls go over plain HTTP rather
than through the SDK so that the ledger holds the exact bytes exchanged.

One undocumented header can be sent, on search calls only, and only when a run's
configuration asks for it: `x-supermemory-reference-date` (REFERENCE_DATE_HEADER
below). A run that uses it says so in its manifest and its list of deviations,
and every such request is in the ledger with the header value. No other
undocumented header or field is sent.
"""

from __future__ import annotations

import re
from typing import Any

from .transport import CallResult, RateLimiter, Transport

NAMESPACE_RE = re.compile(r"[^a-zA-Z0-9_:-]")
NAMESPACE_MAX = 100  # documented limit
# Tells search which date to treat as "now" when a query contains a date phrase ("last week", "in April").
# Without it search uses the real current date, which is wrong for histories dated years in the past.
REFERENCE_DATE_HEADER = "x-supermemory-reference-date"


def namespace_name(*parts: str) -> str:
    name = NAMESPACE_RE.sub("-", "-".join(p for p in parts if p))
    if len(name) > NAMESPACE_MAX:
        raise ValueError(f"namespace {name!r} exceeds {NAMESPACE_MAX} characters")
    return name


class Supermemory:
    @staticmethod
    def document_id(body: dict) -> str | None:
        return body.get("id")

    @staticmethod
    def document_state(body: dict) -> dict:
        return body.get("system") or {}

    @staticmethod
    def search_results(body: dict, documents: dict | None = None) -> list[dict]:
        return body.get("results") or []

    def __init__(self, transport: Transport, *, base_url: str, api_key: str, rpm: float | None = None):
        self.t = transport
        self.base_url = base_url.rstrip("/")
        self._headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}
        self._limiter = RateLimiter(rpm)

    def _call(self, purpose: str, method: str, path: str, body: Any = None, tags: dict | None = None,
              headers: dict | None = None) -> CallResult:
        return self.t.request(
            kind="supermemory",
            purpose=purpose,
            method=method,
            url=self.base_url + path,
            headers={**self._headers, **(headers or {})},
            json_body=body,
            tags=tags,
            limiter=self._limiter,
        )

    # --- ingestion -----------------------------------------------------------
    def add_document(self, ns: str, body: dict, tags: dict | None = None) -> CallResult:
        """POST /ns/{namespace}/document"""
        return self._call("ingest.add", "POST", f"/ns/{ns}/document", body, tags)

    def delete_documents(self, ns: str, ids: list[str], tags: dict | None = None) -> CallResult:
        """DELETE /ns/{namespace}/document with {"ids": [...]}"""
        return self._call("ingest.delete", "DELETE", f"/ns/{ns}/document", {"ids": ids}, tags)

    def get_document(self, ns: str, doc_id: str, tags: dict | None = None) -> CallResult:
        """GET /ns/{namespace}/document/{id}"""
        return self._call("ingest.status", "GET", f"/ns/{ns}/document/{doc_id}", None, tags)

    def list_documents(self, ns: str, *, limit: int = 100, cursor: str | None = None, tags: dict | None = None) -> CallResult:
        """POST /ns/{namespace}/list/documents (pagination goes in the query string)"""
        query = f"?limit={limit}" + (f"&cursor={cursor}" if cursor else "")
        return self._call("ingest.list", "POST", f"/ns/{ns}/list/documents{query}", {}, tags)

    # --- recall --------------------------------------------------------------
    def search(self, ns: str, body: dict, tags: dict | None = None, reference_date: str | None = None) -> CallResult:
        """POST /ns/{namespace}/search"""
        headers = {REFERENCE_DATE_HEADER: reference_date} if reference_date else None
        return self._call("search", "POST", f"/ns/{ns}/search", body, tags, headers)

    def profile(self, ns: str, body: dict | None = None, tags: dict | None = None) -> CallResult:
        """POST /ns/{namespace}/profile"""
        return self._call("profile", "POST", f"/ns/{ns}/profile", body or {}, tags)

    # --- cleanup -------------------------------------------------------------
    def delete_namespace(self, ns: str, tags: dict | None = None) -> CallResult:
        """DELETE /ns/{namespace} (needs an org admin key)"""
        return self._call("cleanup.delete_namespace", "DELETE", f"/ns/{ns}", None, tags)
