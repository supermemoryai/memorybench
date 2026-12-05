"""HTTP layer. Every attempt, including every retry, is written to the ledger.

Retries exist only for infrastructure conditions (connection errors, 408/425/429,
5xx). A response is never retried because of what it says, so the harness cannot
re-ask a question until it gets an answer it likes.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

import httpx

from .ledger import Ledger

RETRYABLE_STATUS = {408, 425, 429, 500, 502, 503, 504, 529}
REDACTED_HEADERS = {"authorization", "x-api-key", "api-key", "openai-organization", "cookie", "set-cookie"}
KEPT_RESPONSE_HEADERS = {
    "content-type",
    "date",
    "retry-after",
    "x-request-id",
    "request-id",
    "cf-ray",
    "openai-processing-ms",
    "openai-version",
}


class CallFailed(Exception):
    def __init__(self, message: str, *, status: int | None, seqs: list[int], body: Any = None):
        super().__init__(message)
        self.status = status
        self.seqs = seqs
        self.body = body


@dataclass
class CallResult:
    status: int
    body: Any
    seq: int  # ledger sequence number of the successful attempt
    seqs: list[int] = field(default_factory=list)  # every attempt, in order
    latency_ms: float = 0.0
    request_body: Any = None  # the body exactly as sent on the successful attempt


@dataclass
class Attempt:
    """What one try sent and what came back."""

    request: dict  # {method, url, headers, body}
    status: int | None = None
    headers: dict | None = None
    body: Any = None
    error: str | None = None


class RateLimiter:
    """Spaces calls evenly so a run stays under a requests-per-minute budget."""

    def __init__(self, rpm: float | None):
        self._interval = 60.0 / rpm if rpm else 0.0
        self._lock = threading.Lock()
        self._next = 0.0

    def wait(self) -> None:
        if not self._interval:
            return
        with self._lock:
            now = time.monotonic()
            slot = max(now, self._next)
            self._next = slot + self._interval
        delay = slot - now
        if delay > 0:
            time.sleep(delay)


class Transport:
    def __init__(
        self,
        ledger: Ledger,
        client: httpx.Client,
        *,
        max_attempts: int = 8,
        backoff_base: float = 1.0,
        backoff_cap: float = 60.0,
        sleep=time.sleep,
    ):
        self.ledger = ledger
        self.client = client
        self.max_attempts = max_attempts
        self.backoff_base = backoff_base
        self.backoff_cap = backoff_cap
        self._sleep = sleep

    def request(
        self,
        *,
        kind: str,  # "supermemory" | "llm"
        purpose: str,  # e.g. "ingest.add", "search", "answer", "judge"
        method: str,
        url: str,
        headers: dict[str, str],
        json_body: Any = None,
        tags: dict | None = None,
        limiter: RateLimiter | None = None,
        timeout: float = 300.0,
    ) -> CallResult:
        def attempt() -> Attempt:
            request = {"method": method, "url": url, "headers": headers, "body": json_body}
            try:
                resp = self.client.request(method, url, headers=headers, json=json_body, timeout=timeout)
            except httpx.HTTPError as exc:  # connection reset, timeout, DNS, ...
                return Attempt(request=request, error=f"{type(exc).__name__}: {exc}")
            return Attempt(request=request, status=resp.status_code, headers=dict(resp.headers), body=_parse_body(resp))

        return self.run(kind=kind, purpose=purpose, tags=tags, limiter=limiter, attempt=attempt)

    def run(self, *, kind: str, purpose: str, tags: dict | None, limiter: RateLimiter | None,
            attempt: Callable[[], Attempt]) -> CallResult:
        """Run one logical call. `attempt` performs a single try and reports exactly what was sent and received."""
        seqs: list[int] = []
        last_status: int | None = None
        last_body: Any = None
        for n in range(1, self.max_attempts + 1):
            if limiter:
                limiter.wait()
            started = time.monotonic()
            a = attempt()
            latency_ms = round((time.monotonic() - started) * 1000, 1)
            resp_headers = {k.lower(): v for k, v in (a.headers or {}).items() if k.lower() in KEPT_RESPONSE_HEADERS}
            seq = self.ledger.append(
                {
                    "kind": kind,
                    "purpose": purpose,
                    "tags": tags or {},
                    "attempt": n,
                    "request": {**a.request, "headers": _redact(a.request.get("headers") or {})},
                    "response": {"status": a.status, "headers": resp_headers, "body": a.body},
                    "latency_ms": latency_ms,
                    "error": a.error,
                }
            )
            seqs.append(seq)
            if a.error is None and a.status is not None and a.status < 400:
                return CallResult(status=a.status, body=a.body, seq=seq, seqs=seqs, latency_ms=latency_ms,
                                  request_body=a.request.get("body"))
            last_status, last_body = a.status, a.body
            retryable = a.error is not None or a.status in RETRYABLE_STATUS
            if not retryable or n == self.max_attempts:
                break
            self._sleep(self._delay(n, resp_headers))
        raise CallFailed(
            f"{kind}/{purpose} failed after {len(seqs)} attempt(s); last status {last_status}",
            status=last_status,
            seqs=seqs,
            body=last_body,
        )

    def _delay(self, attempt: int, resp_headers: dict[str, str]) -> float:
        retry_after = resp_headers.get("retry-after")
        if retry_after:
            try:
                return min(float(retry_after), self.backoff_cap)
            except ValueError:
                pass
        return min(self.backoff_base * (2 ** (attempt - 1)), self.backoff_cap)


def _parse_body(resp: httpx.Response) -> Any:
    if not resp.content:
        return None
    try:
        return resp.json()
    except ValueError:
        return {"_non_json_text": resp.text[:20000]}


def _redact(headers: dict[str, str]) -> dict[str, str]:
    return {k: ("<redacted>" if k.lower() in REDACTED_HEADERS else v) for k, v in headers.items()}
