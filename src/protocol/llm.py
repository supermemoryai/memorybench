"""Model-provider client (OpenAI-compatible chat completions).

Parameters are passed through exactly as the caller gives them, because the
official judges specify exact parameters (model snapshot, temperature,
max_tokens). The served model id, system fingerprint and token usage reported by
the provider are returned and stored with every call.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .transport import RateLimiter, Transport


@dataclass
class ChatResult:
    text: str
    served_model: str | None
    system_fingerprint: str | None
    finish_reason: str | None
    usage: dict | None
    seq: int
    seqs: list[int]
    latency_ms: float
    request: dict
    raw: dict | None = None  # the provider's full response body


class ChatClient:
    def __init__(self, transport: Transport, *, name: str, base_url: str, api_key: str, rpm: float | None = None,
                 extra_headers: dict[str, str] | None = None, model_prefix: str = ""):
        self.t = transport
        self.name = name
        # A router that serves another lab's models names them with a prefix ("openai/gpt-4o-2024-08-06").
        # The prefix is applied to the model id only; the request recorded in traces is the one actually sent.
        self.model_prefix = model_prefix
        self.base_url = base_url.rstrip("/")
        self._headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json", **(extra_headers or {})}
        self._limiter = RateLimiter(rpm)

    def chat(self, *, purpose: str, model: str, messages: list[dict], params: dict | None = None,
             tags: dict | None = None) -> ChatResult:
        body: dict[str, Any] = {"model": self.model_prefix + model, "messages": messages, **(params or {})}
        res = self.t.request(
            kind="llm",
            purpose=purpose,
            method="POST",
            url=self.base_url + "/chat/completions",
            headers=self._headers,
            json_body=body,
            tags={"provider": self.name, **(tags or {})},
            limiter=self._limiter,
            timeout=600.0,
        )
        data = res.body or {}
        choice = (data.get("choices") or [{}])[0]
        return ChatResult(
            text=extract_text(data),
            served_model=data.get("model"),
            system_fingerprint=data.get("system_fingerprint"),
            finish_reason=choice.get("finish_reason"),
            usage=data.get("usage"),
            seq=res.seq,
            seqs=res.seqs,
            latency_ms=res.latency_ms,
            request=body,
            raw=data,
        )

    def responses(self, *, purpose: str, body: dict, tags: dict | None = None) -> ChatResult:
        """OpenAI Responses API. `body` is sent as given (some official evaluators use this API); only a
        configured router prefix is added to the model id."""
        if self.model_prefix and "model" in body:
            body = {**body, "model": self.model_prefix + body["model"]}
        res = self.t.request(
            kind="llm", purpose=purpose, method="POST", url=self.base_url + "/responses", headers=self._headers,
            json_body=body, tags={"provider": self.name, "api": "responses", **(tags or {})},
            limiter=self._limiter, timeout=600.0,
        )
        data = res.body or {}
        return ChatResult(
            text=extract_text(data), served_model=data.get("model"), system_fingerprint=None,
            finish_reason=data.get("status"), usage=data.get("usage"), seq=res.seq, seqs=res.seqs,
            latency_ms=res.latency_ms, request=body, raw=data,
        )


def extract_text(body: Any) -> str:
    """Completion text from a provider response body (OpenAI-compatible or Anthropic Messages shape)."""
    body = body or {}
    if "choices" in body:
        text = ((body["choices"] or [{}])[0].get("message") or {}).get("content")
        return text if isinstance(text, str) else ""
    if isinstance(body.get("output"), list):  # OpenAI Responses API: message items hold output_text parts
        return "".join(part.get("text", "") for item in body["output"] if item.get("type") == "message"
                       for part in item.get("content") or [] if part.get("type") == "output_text")
    if isinstance(body.get("content"), list):  # Anthropic: thinking blocks are skipped, text blocks concatenated
        return "".join(b.get("text", "") for b in body["content"] if b.get("type") == "text")
    return ""


class AnthropicChatClient:
    """Claude through the official Anthropic SDK (Messages API).

    The SDK's own retry is switched off so that every attempt passes through the
    ledger. The ledger stores the request body the SDK actually put on the wire
    and the raw response body. No fallback model is configured: if the named
    reader declines a request, that response stands as the answer.
    """

    def __init__(self, transport: Transport, *, name: str, api_key: str, base_url: str | None = None,
                 rpm: float | None = None, http_client: Any = None):
        import anthropic  # imported lazily: only needed when a run uses an Anthropic model

        self._anthropic = anthropic
        self.t = transport
        self.name = name
        kwargs: dict[str, Any] = {"api_key": api_key, "max_retries": 0, "timeout": 600.0}
        if base_url:
            kwargs["base_url"] = base_url
        if http_client is not None:
            kwargs["http_client"] = http_client
        self.client = anthropic.Anthropic(**kwargs)
        self._limiter = RateLimiter(rpm)

    def chat(self, *, purpose: str, model: str, messages: list[dict], params: dict | None = None,
             tags: dict | None = None) -> ChatResult:
        import json as _json

        from .transport import Attempt

        system = "\n\n".join(m["content"] for m in messages if m["role"] == "system")
        turns = [m for m in messages if m["role"] != "system"]
        kwargs: dict[str, Any] = {"model": model, "messages": turns, **(params or {})}
        if system:
            kwargs["system"] = system
        anthropic = self._anthropic

        def describe(request) -> dict:
            try:
                body = _json.loads(request.content)
            except Exception:
                body = kwargs
            return {"method": request.method, "url": str(request.url), "headers": dict(request.headers), "body": body}

        def attempt() -> Attempt:
            fallback = {"method": "POST", "url": str(self.client.base_url) + "v1/messages", "headers": {}, "body": kwargs}
            try:
                raw = self.client.messages.with_raw_response.create(**kwargs)
            except anthropic.APIStatusError as exc:
                return Attempt(request=describe(exc.request), status=exc.status_code,
                               headers=dict(exc.response.headers), body=exc.body)
            except anthropic.APIConnectionError as exc:
                req = getattr(exc, "request", None)
                return Attempt(request=describe(req) if req is not None else fallback, error=f"{type(exc).__name__}: {exc}")
            return Attempt(request=describe(raw.http_response.request), status=raw.status_code,
                           headers=dict(raw.headers), body=_json.loads(raw.http_response.text))

        res = self.t.run(kind="llm", purpose=purpose, tags={"provider": self.name, **(tags or {})},
                         limiter=self._limiter, attempt=attempt)
        data = res.body or {}
        return ChatResult(
            text=extract_text(data),
            served_model=data.get("model"),
            system_fingerprint=None,
            finish_reason=data.get("stop_reason"),
            usage=data.get("usage"),
            seq=res.seq,
            seqs=res.seqs,
            latency_ms=res.latency_ms,
            request=res.request_body,
            raw=data,
        )

    def responses(self, **_: Any) -> ChatResult:
        raise NotImplementedError("the Responses API is an OpenAI endpoint; configure an openai_compatible judge provider")
