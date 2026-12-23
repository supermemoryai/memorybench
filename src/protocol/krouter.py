"""Local KRouter memory provider for MemoryBench.

Implements the same v5 namespace HTTP contract used by `protocol.supermemory.Supermemory`
directly against a local Markdown + SQLite FTS5 vault (zero ingestion LLM calls), routed
through an `httpx.BaseTransport` so every ingest, readiness check, and search call is still
recorded verbatim in MemoryBench's SHA-256 hash-chained ledger and checked by
`memorybench verify` and `memorybench audit`.

When KRouter (`recall_index` / optional `semantic` / optional `decision_gate`) is available
via `scripts_dir`, `KROUTER_SCRIPTS_DIR`, or an installed `krouter_memory` package, search
delegates directly to KRouter's own retrieval engine. Otherwise it falls back to an
embedded SQLite FTS5 BM25 retriever over the same Markdown files so offline CI tests run
with zero extra dependencies.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import threading
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx

KROUTER_HOST = "krouter.local"
KROUTER_BASE_URL = f"http://{KROUTER_HOST}"

ALLOWED_ADD_KEYS = {"content", "id", "metadata", "supportingContext", "date", "group", "taskType", "dreaming"}
ALLOWED_SEARCH_KEYS = {"query", "searchMode", "limit", "threshold", "rerank", "rewriteQuery", "filter", "include"}

_TOKEN_RE = re.compile(r"[A-Za-z0-9_]+|[\u4e00-\u9fff]")
_STOPWORDS = frozenset({
    "a", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can", "could",
    "did", "do", "does", "for", "from", "had", "has", "have", "he", "her", "his", "how",
    "i", "in", "is", "it", "its", "me", "my", "of", "on", "or", "our", "she", "should",
    "so", "that", "the", "their", "them", "there", "these", "they", "this", "to", "us",
    "was", "we", "were", "what", "when", "where", "which", "who", "why", "will", "with",
    "would", "you", "your",
})


def _safe_filename(doc_id: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", doc_id).strip("._") or "doc"
    if cleaned != doc_id or len(cleaned) > 100:
        digest = hashlib.sha1(doc_id.encode("utf-8")).hexdigest()[:10]
        cleaned = f"{cleaned[:80]}-{digest}"
    return cleaned


def _iso_date_prefix(date_str: str | None) -> str:
    if not date_str:
        return ""
    m = re.match(r"(\d{4}-\d{2}-\d{2})", str(date_str))
    return m.group(1) if m else ""


def _yaml_scalar(value: Any) -> str:
    text = str(value).replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")
    return f'"{text}"'


def _strip_frontmatter(text: str) -> str:
    if text.startswith("---\n"):
        parts = text.split("\n---\n", 1)
        if len(parts) == 2:
            return parts[1]
    return text


def _extract_query_terms(query: str) -> list[str]:
    seen: set[str] = set()
    terms: list[str] = []
    for tok in _TOKEN_RE.findall(query.lower()):
        if len(tok) == 1 and tok.isascii():
            continue
        if tok in _STOPWORDS or tok in seen:
            continue
        seen.add(tok)
        terms.append(tok)
    return terms


def _best_excerpt(content: str, query_terms: list[str], max_chars: int) -> str:
    """Return the whole document if within budget, else the highest-matching passage window."""
    text = content.strip()
    if max_chars <= 0 or len(text) <= max_chars:
        return text
    if not query_terms:
        return text[:max_chars]
    paras = [p for p in re.split(r"\n\s*\n", text) if p.strip()]
    if not paras:
        return text[:max_chars]
    qset = set(query_terms)
    scores = [len(qset & set(_TOKEN_RE.findall(p.lower()))) for p in paras]
    best_i = max(range(len(paras)), key=lambda i: (scores[i], -i))
    # Expand around best_i while preserving chronological order within the document.
    left = right = best_i
    total = len(paras[best_i])
    while True:
        can_l = left > 0 and total + len(paras[left - 1]) + 2 <= max_chars
        can_r = right + 1 < len(paras) and total + len(paras[right + 1]) + 2 <= max_chars
        if not can_l and not can_r:
            break
        if can_l and can_r:
            if scores[left - 1] >= scores[right + 1]:
                left -= 1
                total += len(paras[left]) + 2
            else:
                right += 1
                total += len(paras[right]) + 2
        elif can_l:
            left -= 1
            total += len(paras[left]) + 2
        else:
            right += 1
            total += len(paras[right]) + 2
    # Keep session header line when present so dates stay visible inside excerpts.
    selected = paras[left : right + 1]
    if left > 0 and paras[0].lower().startswith("session date:"):
        header = paras[0]
        if len(header) + total + 2 <= max_chars:
            selected = [header, *selected]
    excerpt = "\n\n".join(selected)
    return excerpt[:max_chars]


class _BuiltinFTSIndex:
    """Zero-dependency SQLite FTS5 fallback used when `krouter-memory` is not installed."""

    def __init__(self, db_path: Path):
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        con = sqlite3.connect(self.db_path, timeout=60)
        con.execute("PRAGMA journal_mode=WAL")
        return con

    def _init_db(self) -> None:
        con = self._connect()
        try:
            con.executescript(
                "CREATE TABLE IF NOT EXISTS docs("
                "  doc_id TEXT PRIMARY KEY, rel TEXT NOT NULL, date TEXT, updated_at TEXT, meta_json TEXT NOT NULL);"
                "CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5("
                "  doc_id UNINDEXED, content, tokenize='unicode61');"
            )
            con.commit()
        finally:
            con.close()

    def upsert(self, doc_id: str, rel: str, content: str, date_str: str, updated_at: str, metadata: dict) -> None:
        con = self._connect()
        try:
            con.execute("DELETE FROM docs_fts WHERE doc_id = ?", (doc_id,))
            con.execute("INSERT INTO docs_fts(doc_id, content) VALUES (?, ?)", (doc_id, content))
            con.execute(
                "INSERT OR REPLACE INTO docs(doc_id, rel, date, updated_at, meta_json) VALUES (?, ?, ?, ?, ?)",
                (doc_id, rel, date_str, updated_at, json.dumps(metadata, ensure_ascii=False)),
            )
            con.commit()
        finally:
            con.close()

    def delete(self, doc_id: str) -> None:
        con = self._connect()
        try:
            con.execute("DELETE FROM docs WHERE doc_id = ?", (doc_id,))
            con.execute("DELETE FROM docs_fts WHERE doc_id = ?", (doc_id,))
            con.commit()
        finally:
            con.close()

    def search(self, query: str, limit: int) -> list[tuple[str, float]]:
        terms = _extract_query_terms(query)
        if not terms:
            return []
        fts_query = " OR ".join(f'"{t.replace(chr(34), "")}"' for t in terms[:32])
        con = self._connect()
        try:
            rows = con.execute(
                "SELECT doc_id, bm25(docs_fts) AS rank FROM docs_fts WHERE docs_fts MATCH ? ORDER BY rank LIMIT ?",
                (fts_query, limit),
            ).fetchall()
        except sqlite3.OperationalError:
            rows = []
        finally:
            con.close()
        out: list[tuple[str, float]] = []
        for doc_id, rank in rows:
            score = 1.0 / (1.0 + max(0.0, float(-rank))) if rank < 0 else 1.0 / (1.0 + float(rank))
            out.append((doc_id, round(score, 4)))
        return out


class KRouterStore:
    """Local namespace-isolated Markdown + KRouter FTS5 store speaking the MemoryBench v5 HTTP API."""

    def __init__(
        self,
        root_dir: Path,
        *,
        scripts_dir: str | Path | None = None,
        semantic: bool = False,
        decision_gate: bool = False,
        decision_k: int = 10,
        decision_threshold: float = 0.15,
        decision_page_threshold: float = 0.10,
        decision_fallback_top_k: int = 0,
        max_chunk_chars: int = 0,
        require_krouter: bool = False,
    ):
        self.root = Path(root_dir)
        self.root.mkdir(parents=True, exist_ok=True)
        self.semantic = bool(semantic)
        self.decision_gate = bool(decision_gate)
        self.decision_k = int(decision_k)
        self.decision_threshold = float(decision_threshold)
        self.decision_page_threshold = float(decision_page_threshold)
        self.decision_fallback_top_k = int(decision_fallback_top_k)
        self.max_chunk_chars = int(max_chunk_chars)

        self._lock = threading.RLock()
        self._dirty: set[str] = set()
        self._fts: dict[str, _BuiltinFTSIndex] = {}
        self.requests: list[httpx.Request] = []
        self._ri, self._dg = self._load_krouter(scripts_dir)
        if require_krouter and self._ri is None:
            raise RuntimeError(
                "KRouter engine (`recall_index`) could not be imported; install `krouter-memory` "
                "or set [krouter].scripts_dir / KROUTER_SCRIPTS_DIR."
            )
        self.backend_name = "krouter" if self._ri is not None else "builtin_fts5"

    @staticmethod
    def _load_krouter(scripts_dir: str | Path | None) -> tuple[Any, Any]:
        candidate = scripts_dir or os.environ.get("KROUTER_SCRIPTS_DIR")
        if candidate:
            p = Path(candidate).expanduser().resolve()
            if p.is_dir() and str(p) not in sys.path:
                sys.path.insert(0, str(p))
        try:
            import decision_gate as dg  # type: ignore[import-not-found]
            import recall_index as ri  # type: ignore[import-not-found]

            return ri, dg
        except ImportError:
            pass
        try:
            from krouter_memory import decision_gate as dg  # type: ignore[import-not-found]
            from krouter_memory import recall_index as ri  # type: ignore[import-not-found]

            return ri, dg
        except ImportError:
            return None, None

    # ----------------------------------------------------------------- layout
    def _ns_dir(self, ns: str) -> Path:
        return self.root / _safe_filename(ns)

    def _vault_dir(self, ns: str) -> Path:
        return self._ns_dir(ns) / "vault"

    def _cache_dir(self, ns: str) -> Path:
        return self._ns_dir(ns) / "cache"

    def _manifest_path(self, ns: str) -> Path:
        return self._ns_dir(ns) / "docs.json"

    def _load_ns_docs(self, ns: str) -> dict[str, dict]:
        path = self._manifest_path(ns)
        if not path.exists():
            return {}
        return json.loads(path.read_text(encoding="utf-8"))

    def _save_ns_docs(self, ns: str, docs: dict[str, dict]) -> None:
        path = self._manifest_path(ns)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(path.name + ".tmp")
        tmp.write_text(json.dumps(docs, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, path)

    def _fts_index(self, ns: str) -> _BuiltinFTSIndex:
        if ns not in self._fts:
            self._fts[ns] = _BuiltinFTSIndex(self._cache_dir(ns) / "builtin-fts.sqlite")
        return self._fts[ns]

    def _sync_krouter_index(self, ns: str) -> None:
        if self._ri is None or ns not in self._dirty:
            return
        vdir = self._vault_dir(ns)
        cdir = self._cache_dir(ns)
        vdir.mkdir(parents=True, exist_ok=True)
        cdir.mkdir(parents=True, exist_ok=True)
        prev_cache = os.environ.get("KROUTER_CACHE_DIR")
        prev_extras = os.environ.get("KROUTER_NO_EXTRAS")
        prev_sem = os.environ.get("KROUTER_SEMANTIC")
        prev_rerank = os.environ.get("KROUTER_RERANK")
        prev_qlog = os.environ.get("KROUTER_NO_QUERY_LOG")
        try:
            os.environ["KROUTER_CACHE_DIR"] = str(cdir)
            os.environ["KROUTER_NO_EXTRAS"] = "1"
            os.environ["KROUTER_SEMANTIC"] = "1" if self.semantic else "0"
            os.environ["KROUTER_RERANK"] = "0"
            os.environ["KROUTER_NO_QUERY_LOG"] = "1"
            db = self._ri.cache_path(vdir)
            con = self._ri.connect(db)
            try:
                self._ri.refresh(vdir, con)
                if self.semantic:
                    import semantic as sem_mod  # type: ignore[import-not-found]

                    sem_mod._STATE.pop("ok", None)
                    sem_mod.sync(vdir, con, db, None)
            finally:
                con.close()
        finally:
            self._restore_env("KROUTER_CACHE_DIR", prev_cache)
            self._restore_env("KROUTER_NO_EXTRAS", prev_extras)
            self._restore_env("KROUTER_SEMANTIC", prev_sem)
            self._restore_env("KROUTER_RERANK", prev_rerank)
            self._restore_env("KROUTER_NO_QUERY_LOG", prev_qlog)
        self._dirty.discard(ns)

    @staticmethod
    def _restore_env(key: str, value: str | None) -> None:
        if value is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = value

    # -------------------------------------------------------------- endpoints
    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path = request.url.path
        body = json.loads(request.content) if request.content else {}

        m = re.fullmatch(r"/ns/([^/]+)/document", path)
        if m and request.method == "POST":
            unknown = set(body) - ALLOWED_ADD_KEYS
            if unknown:
                return httpx.Response(400, json={"error": f"unknown keys {sorted(unknown)}"})
            if not body.get("id") or "content" not in body:
                return httpx.Response(400, json={"error": "missing required fields 'id' and 'content'"})
            return httpx.Response(200, json=self._add_document(m.group(1), body))
        if m and request.method == "DELETE":
            return httpx.Response(200, json=self._delete_documents(m.group(1), body.get("ids") or []))

        m = re.fullmatch(r"/ns/([^/]+)/document/([^/]+)", path)
        if m and request.method == "GET":
            res = self._get_document(m.group(1), m.group(2))
            if res is None:
                return httpx.Response(404, json={"error": "not found"})
            return httpx.Response(200, json=res)

        m = re.fullmatch(r"/ns/([^/]+)/list/documents", path)
        if m and request.method == "POST":
            limit = int(request.url.params.get("limit", 100))
            cursor = request.url.params.get("cursor")
            return httpx.Response(200, json=self._list_documents(m.group(1), limit=limit, cursor=cursor))

        m = re.fullmatch(r"/ns/([^/]+)/search", path)
        if m and request.method == "POST":
            unknown = set(body) - ALLOWED_SEARCH_KEYS
            if unknown:
                return httpx.Response(400, json={"error": f"unknown keys {sorted(unknown)}"})
            if not isinstance(body.get("query"), str):
                return httpx.Response(400, json={"error": "missing required field 'query'"})
            return httpx.Response(200, json=self._search(m.group(1), body))

        m = re.fullmatch(r"/ns/([^/]+)/profile", path)
        if m and request.method == "POST":
            return httpx.Response(200, json={"profile": {"static": [], "dynamic": [], "buckets": {}}})

        m = re.fullmatch(r"/ns/([^/]+)", path)
        if m and request.method == "DELETE":
            return httpx.Response(200, json=self._delete_namespace(m.group(1)))

        return httpx.Response(404, json={"error": f"no route {request.method} {path}"})

    def _add_document(self, ns: str, body: dict) -> dict:
        doc_id = str(body["id"])
        content = str(body["content"])
        date_str = body.get("date") or ""
        day = _iso_date_prefix(date_str)
        metadata = dict(body.get("metadata") or {})
        updated_at = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        fname = f"{day + ' ' if day else ''}{_safe_filename(doc_id)}.md"
        rel = f"docs/{fname}"

        with self._lock:
            docs = self._load_ns_docs(ns)
            content_sha = hashlib.sha256(content.encode("utf-8")).hexdigest()
            existing = docs.get(doc_id)
            if existing and existing.get("content_sha256") == content_sha and existing.get("metadata") == metadata:
                return {"id": doc_id, "status": "done"}

            md_path = self._vault_dir(ns) / rel
            md_path.parent.mkdir(parents=True, exist_ok=True)
            fm_lines = [
                "---",
                f"title: {_yaml_scalar(doc_id)}",
                f"doc_id: {_yaml_scalar(doc_id)}",
            ]
            if day:
                fm_lines.append(f"date: {day}")
            fm_lines.append("status: imported")
            fm_lines.append("---")
            md_path.write_text("\n".join(fm_lines) + "\n\n" + content + "\n", encoding="utf-8")

            docs[doc_id] = {
                "id": doc_id,
                "rel": rel,
                "date": date_str or None,
                "metadata": metadata,
                "content_sha256": content_sha,
                "updated_at": updated_at,
            }
            self._save_ns_docs(ns, docs)
            if self._ri is not None:
                self._dirty.add(ns)
            else:
                self._fts_index(ns).upsert(doc_id, rel, content, day, updated_at, metadata)
        return {"id": doc_id, "status": "done"}

    def _delete_documents(self, ns: str, ids: list[str]) -> dict:
        errors = []
        removed = 0
        with self._lock:
            docs = self._load_ns_docs(ns)
            for doc_id in ids:
                rec = docs.pop(doc_id, None)
                if rec is None:
                    errors.append({"id": doc_id, "error": "not found"})
                    continue
                md_path = self._vault_dir(ns) / rec["rel"]
                if md_path.exists():
                    md_path.unlink()
                if self._ri is not None:
                    self._dirty.add(ns)
                else:
                    self._fts_index(ns).delete(doc_id)
                removed += 1
            self._save_ns_docs(ns, docs)
        return {"count": removed, "errors": errors}

    def _delete_namespace(self, ns: str) -> dict:
        with self._lock:
            self._dirty.discard(ns)
            self._fts.pop(ns, None)
            ndir = self._ns_dir(ns)
            if ndir.exists():
                shutil.rmtree(ndir)
        return {"deleted": True, "namespace": ns}

    def _get_document(self, ns: str, doc_id: str) -> dict | None:
        with self._lock:
            docs = self._load_ns_docs(ns)
            rec = docs.get(doc_id)
            if rec is None:
                return None
            self._sync_krouter_index(ns)
            return {
                "id": doc_id,
                "metadata": rec["metadata"],
                "system": {"status": "done", "dreamingStatus": "done", "memoryCount": 1},
            }

    def _list_documents(self, ns: str, *, limit: int = 100, cursor: str | None = None) -> dict:
        with self._lock:
            docs = self._load_ns_docs(ns)
            self._sync_krouter_index(ns)
            ids = sorted(docs)
            start = int(cursor or 0)
            page_ids = ids[start : start + limit]
            items = [
                {
                    "id": doc_id,
                    "metadata": docs[doc_id]["metadata"],
                    "system": {"status": "done", "dreamingStatus": "done", "memoryCount": 1},
                }
                for doc_id in page_ids
            ]
            more = start + limit < len(ids)
            return {
                "documents": items,
                "chunks": [],
                "memories": [],
                "pagination": {
                    "limit": limit,
                    "hasMore": more,
                    "nextCursor": str(start + limit) if more else None,
                },
            }

    def _search(self, ns: str, body: dict) -> dict:
        t0 = time.perf_counter()
        query = body["query"]
        limit = max(1, int(body.get("limit", 10)))
        query_terms = _extract_query_terms(query)

        with self._lock:
            docs = self._load_ns_docs(ns)
            if not docs:
                return {"results": [], "searchTime": 0}
            self._sync_krouter_index(ns)
            rel_to_doc = {rec["rel"]: rec for rec in docs.values()}
            ranked = self._rank(ns, query, limit, docs, rel_to_doc)

        results: list[dict] = []
        vdir = self._vault_dir(ns)
        for doc_id, score in ranked[:limit]:
            rec = docs.get(doc_id)
            if rec is None:
                continue
            raw = (vdir / rec["rel"]).read_text(encoding="utf-8", errors="replace")
            text = _strip_frontmatter(raw)
            chunk = _best_excerpt(text, query_terms, self.max_chunk_chars)
            results.append({
                "id": doc_id,
                "chunk": chunk,
                "similarity": round(float(score), 4),
                "metadata": rec["metadata"],
                "isLatest": True,
                "isInference": False,
                "system": {"updatedAt": rec["updated_at"]},
            })
        elapsed_ms = round((time.perf_counter() - t0) * 1000, 1)
        return {"results": results, "searchTime": elapsed_ms}

    def _rank(
        self,
        ns: str,
        query: str,
        limit: int,
        docs: dict[str, dict],
        rel_to_doc: dict[str, dict],
    ) -> list[tuple[str, float]]:
        if self._ri is None:
            return self._fts_index(ns).search(query, limit)

        vdir = self._vault_dir(ns)
        cdir = self._cache_dir(ns)
        prev_cache = os.environ.get("KROUTER_CACHE_DIR")
        prev_extras = os.environ.get("KROUTER_NO_EXTRAS")
        prev_sem = os.environ.get("KROUTER_SEMANTIC")
        prev_rerank = os.environ.get("KROUTER_RERANK")
        prev_qlog = os.environ.get("KROUTER_NO_QUERY_LOG")
        try:
            os.environ["KROUTER_CACHE_DIR"] = str(cdir)
            os.environ["KROUTER_NO_EXTRAS"] = "1"
            os.environ["KROUTER_SEMANTIC"] = "1" if self.semantic else "0"
            os.environ["KROUTER_RERANK"] = "0"
            os.environ["KROUTER_NO_QUERY_LOG"] = "1"
            fetch_k = max(limit, self.decision_k if self.decision_gate else limit)
            res = self._ri.recall(vdir, query, "", limit=fetch_k, gate=False)
            cands = self._dg.collect_candidates(res, fetch_k) if self._dg else list(res.get("hits") or [])[:fetch_k]
        finally:
            self._restore_env("KROUTER_CACHE_DIR", prev_cache)
            self._restore_env("KROUTER_NO_EXTRAS", prev_extras)
            self._restore_env("KROUTER_SEMANTIC", prev_sem)
            self._restore_env("KROUTER_RERANK", prev_rerank)
            self._restore_env("KROUTER_NO_QUERY_LOG", prev_qlog)

        if self.decision_gate and self._dg and cands:
            dg_ranked = self._score_with_decision_gate(vdir, query, cands, rel_to_doc)
            if dg_ranked is not None:
                return dg_ranked

        ranked: list[tuple[str, float]] = []
        for idx, hit in enumerate(cands):
            rec = rel_to_doc.get(hit.get("rel", ""))
            if rec is None:
                continue
            raw_score = hit.get("score")
            sim = float(raw_score) if isinstance(raw_score, (int, float)) else round(1.0 / (1.0 + idx * 0.1), 4)
            ranked.append((rec["id"], sim))
        return ranked

    def _score_with_decision_gate(
        self,
        vdir: Path,
        query: str,
        cands: list[dict],
        rel_to_doc: dict[str, dict],
    ) -> list[tuple[str, float]] | None:
        key = (
            os.environ.get("KROUTER_GEMINI_API_KEY")
            or os.environ.get("GEMINI_API_KEY")
            or self._dg._key_from_file()
        )
        if not key:
            return None
        pool = cands[: self.decision_k]
        rels = [h["rel"] for h in pool if h.get("rel") in rel_to_doc]
        if not rels:
            return None
        d_conf = {
            "key": key,
            "url": os.environ.get("KROUTER_DECISION_URL", "").strip() or self._dg.URL,
            "model": os.environ.get("KROUTER_DECISION_MODEL", "").strip() or self._dg.MODEL,
            "timeout": 60.0,
        }
        payload = self._dg.build_payload(vdir, query, rels, model=d_conf["model"])
        body = None
        for attempt in range(5):
            try:
                body = self._dg._call(d_conf, payload)
                break
            except Exception:
                if attempt == 4:
                    return None
                time.sleep(min(20.0, 1.5 * (2**attempt)))
        if body is None:
            return None
        ans_score, page_scores = self._dg.parse_scores(body, len(rels))
        hits = [{"rel": r} for r in rels]
        selected = self._dg.select_hits(hits, ans_score, page_scores, self.decision_threshold, self.decision_page_threshold)
        score_by_rel = dict(zip(rels, page_scores))
        if not selected:
            if self.decision_fallback_top_k > 0:
                return [(rel_to_doc[r]["id"], score_by_rel.get(r, 0.0)) for r in rels[: self.decision_fallback_top_k]]
            return []
        return [(rel_to_doc[h["rel"]]["id"], score_by_rel.get(h["rel"], ans_score)) for h in selected]


class KRouterHTTPTransport(httpx.BaseTransport):
    """Routes requests targeting `KROUTER_HOST` to `KRouterStore` and forwards all other hosts."""

    def __init__(self, store: KRouterStore, fallback: httpx.BaseTransport | None = None):
        self.store = store
        self._owns_fallback = fallback is None
        self._fallback = fallback or httpx.HTTPTransport()

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        if request.url.host == KROUTER_HOST:
            return self.store.handle(request)
        return self._fallback.handle_request(request)

    def close(self) -> None:
        if self._owns_fallback:
            self._fallback.close()
