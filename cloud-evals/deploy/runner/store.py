"""Client for the run store: the three HTTP endpoints the Worker exposes over its R2 bucket.

    PUT  /store/<key>            store an object
    GET  /store/<key>            read an object
    GET  /store?prefix=<prefix>  list objects ({"objects": [{"key", "size"}], "cursor": str | null})

Standard library only, so the same file runs inside the container and on a laptop.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request


class StoreError(Exception):
    pass


class Store:
    def __init__(self, base_url: str, token: str, *, timeout: float = 120.0, attempts: int = 6):
        self.base_url = base_url.rstrip("/")
        self._token = token
        self.timeout = timeout
        self.attempts = attempts

    def _call(self, method: str, path: str, data: bytes | None = None) -> bytes:
        last: Exception | None = None
        for attempt in range(self.attempts):
            req = urllib.request.Request(self.base_url + path, data=data, method=method)
            req.add_header("Authorization", f"Bearer {self._token}")
            req.add_header("User-Agent", "smevals-runner")
            if data is not None:
                req.add_header("Content-Type", "application/octet-stream")
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    return resp.read()
            except urllib.error.HTTPError as exc:
                if exc.code == 404 and method == "GET":
                    raise KeyError(path) from None
                if exc.code in (400, 401, 403):
                    raise StoreError(f"{method} {path}: HTTP {exc.code} {exc.read()[:200]!r}") from None
                last = exc
            except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as exc:
                last = exc
            time.sleep(min(30.0, 1.5 ** attempt))
        raise StoreError(f"{method} {path} failed after {self.attempts} attempts: {last!r}")

    @staticmethod
    def _quote(key: str) -> str:
        return urllib.parse.quote(key, safe="/")

    def put(self, key: str, data: bytes) -> None:
        self._call("PUT", "/store/" + self._quote(key), data)

    def get(self, key: str) -> bytes:
        return self._call("GET", "/store/" + self._quote(key))

    def list(self, prefix: str) -> list[dict]:
        out: list[dict] = []
        cursor: str | None = None
        while True:
            query = {"prefix": prefix, **({"cursor": cursor} if cursor else {})}
            page = json.loads(self._call("GET", "/store?" + urllib.parse.urlencode(query)))
            out.extend(page.get("objects") or [])
            cursor = page.get("cursor")
            if not cursor:
                return out
