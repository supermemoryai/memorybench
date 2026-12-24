"""Local baseline. Replay ingestion from the frozen ledger, rank documents by query term overlap."""

from __future__ import annotations

import re
from collections import defaultdict
from collections.abc import Iterable
from pathlib import Path

from ..ledger import read_ledger
from ..transport import Attempt, CallResult, Transport


def _tokens(text: str) -> set[str]:
    return set(re.findall(r"\w+", text.casefold()))


def rank(docs: Iterable[dict], query: str, limit: int) -> list[dict]:
    """Rank by the number of distinct matching terms, with ties in source order."""
    words = _tokens(query)
    hits = []
    for doc in docs:
        score = len(words & _tokens(doc["content"]))
        if score:
            hits.append({"chunk": doc["content"], "metadata": doc.get("metadata", {}), "score": score, "id": doc["id"]})
    hits.sort(key=lambda item: -item["score"])
    return hits[:limit]


class Lexical:
    base_url = "local://lexical"
    synchronous = True

    def __init__(self, transport: Transport, store_dir: Path):
        self.transport = transport
        self.docs: dict[str, dict[str, dict]] = defaultdict(dict)
        path = store_dir / "ledger.jsonl"
        if path.exists():
            for row in read_ledger(path):
                if row["kind"] == "lexical" and row["purpose"] in ("ingest.add", "ingest.delete") and not row["error"]:
                    request = row["request"]
                    self._apply(request["url"].split("/ns/")[1].split("/")[0], row["purpose"], request["body"])

    def _apply(self, ns: str, purpose: str, body: dict) -> None:
        if purpose == "ingest.add":
            self.docs[ns][body["id"]] = body
        else:
            for key in body["ids"]:
                self.docs[ns].pop(key, None)

    def _call(self, ns: str, purpose: str, body: dict, response: dict, tags: dict | None) -> CallResult:
        req = {"method": "LOCAL", "url": f"{self.base_url}/ns/{ns}/{purpose}", "headers": {}, "body": body}
        return self.transport.run(kind="lexical", purpose=purpose, tags=tags, limiter=None,
                                  attempt=lambda: Attempt(request=req, status=200, body=response))

    def add_document(self, ns, body, tags=None):
        self._apply(ns, "ingest.add", body)
        return self._call(ns, "ingest.add", body, {"id": body["id"], "status": "done"}, tags)

    def delete_documents(self, ns, ids, tags=None):
        self._apply(ns, "ingest.delete", {"ids": ids})
        return self._call(ns, "ingest.delete", {"ids": ids}, {"count": len(ids)}, tags)

    @staticmethod
    def _state(key):
        return {"id": key, "system": {"status": "done", "dreamingStatus": "done", "memoryCount": 1}}

    def get_document(self, ns, doc_id, tags=None):
        doc = self.docs[ns][doc_id]
        return self._call(ns, "ingest.status", {"id": doc_id}, self._state(doc["id"]), tags)

    def list_documents(self, ns, *, limit=100, cursor=None, tags=None):
        keys = list(self.docs[ns])
        start = int(cursor or 0)
        end = start + limit
        page = {"documents": [self._state(key) for key in keys[start:end]],
                "pagination": {"nextCursor": str(end) if end < len(keys) else None}}
        return self._call(ns, "ingest.list", {"limit": limit, "cursor": cursor}, page, tags)

    def search(self, ns, body, tags=None, reference_date=None):
        hits = rank(self.docs[ns].values(), body["query"], body.get("limit", 10))
        return self._call(ns, "search", body, {"results": hits}, tags)

    def profile(self, ns, body=None, tags=None):
        return self._call(ns, "profile", body or {}, {"static": [], "dynamic": []}, tags)
