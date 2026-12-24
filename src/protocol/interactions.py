"""Live records for the isolated upstream drivers. No request headers or plaintext payloads.

Each driver runs in a dedicated interpreter. Its threads share one append-only writer.
The official clients own retry policy, prompts and grading. Observe individual HTTP
attempts underneath them and bind each logical result to its saved artifact.
"""

from __future__ import annotations

import hashlib
import json
import urllib.request
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

from .ledger import Ledger, canonical, read_ledger, sha256_text, verify_chain

_active: Ledger | None = None


def digest(value):
    if isinstance(value, bytes):
        return hashlib.sha256(value).hexdigest()
    return sha256_text(canonical(value))


@contextmanager
def action(step, key, inputs):
    log = _active
    if log is None:
        yield lambda value: value
        return
    started = log.append({"step": step, "key": str(key), "input_sha256": digest(inputs)})
    result = {}

    def done(value):
        result["output_sha256"] = digest(value)
        return value

    try:
        yield done
    except BaseException as error:
        log.append({"start": started, "error": type(error).__name__})
        raise
    else:
        log.append({"start": started, **result})


def _request(method, url, body):
    parts = urlsplit(str(url))
    return action("http", f"{method} {parts.hostname}", [parts.path, digest(body)])


@contextmanager
def _transports():
    # Both pinned runners create clients internally. Install observers only in
    # the driver process, while running, without reading a streaming response.
    import httpx

    send, send_async, open_url = httpx.Client.send, httpx.AsyncClient.send, urllib.request.urlopen

    def observe(req):
        try:
            data = req.content
        except httpx.RequestNotRead:
            data = None
        return _request(req.method, req.url, data)

    def complete(done, response):
        try:
            body = digest(response.content)
        except httpx.ResponseNotRead:
            body = None
        done([response.status_code, body])
        return response

    def sync(client, request, *args, **kwargs):
        with observe(request) as done:
            return complete(done, send(client, request, *args, **kwargs))

    async def asynchronous(client, request, *args, **kwargs):
        with observe(request) as done:
            return complete(done, await send_async(client, request, *args, **kwargs))

    def open_request(url, *args, **kwargs):
        req = url if isinstance(url, urllib.request.Request) else urllib.request.Request(url)
        with _request(req.get_method(), req.full_url, req.data) as done:
            response = open_url(url, *args, **kwargs)
            done(response.status)
            return response

    httpx.Client.send, httpx.AsyncClient.send, urllib.request.urlopen = sync, asynchronous, open_request
    try:
        yield
    finally:
        httpx.Client.send, httpx.AsyncClient.send, urllib.request.urlopen = send, send_async, open_url


def _validate(path, kind):
    chain = verify_chain(path)
    if not chain["ok"] or not chain["records"] or next(read_ledger(path)).get("driver") != kind:
        raise ValueError("invalid upstream interaction history")
    return chain


@contextmanager
def recording(directory: Path, kind: str):
    global _active
    if _active is not None:
        raise RuntimeError("one upstream driver per interpreter")
    path = directory / "interactions.jsonl"
    if path.exists():
        _validate(path, kind)
    log = Ledger(path)
    try:
        if not log.seq:
            log.append({"driver": kind, "format": 1})
        _active = log
        with _transports():
            yield
    finally:
        _active = None
        log.close()


def _expected(root, kind, cases):
    if kind == "longmemeval-v2":
        stacks = json.loads((root / "runtime_inputs/haystack.json").read_bytes())
        for tid in {tid for ids in stacks.values() for tid in ids}:
            yield "ingest", str(tid), None
        for case in cases:
            key = case["case_id"]
            answer = case["attempt"]["answer"]
            yield "retrieve", key, digest(case["evidence"]["agent_trace"])
            yield "reader", key, digest(answer)
            yield "grade", key, digest([answer, case["verdict"]["passed"]])
    else:
        for stage in ("ingestion", "tests", "grades"):
            if stage == "ingestion" and (root / "retest.json").exists():
                continue
            for file in (root / "output" / stage).glob("*/*.json"):
                yield stage, file.parent.name + "/" + file.stem, digest(json.loads(file.read_bytes()))


def audit(root: Path, kind: str, cases: list[dict]):
    """Legacy files may be exportable but cannot be promoted to an interaction audit."""
    path = root / "interactions.jsonl"
    if not path.exists():
        return None
    chain = _validate(path, kind)
    pending = {}
    outputs = {}
    for row in read_ledger(path):
        if "step" in row:
            pending[row["seq"]] = (row["step"], row["key"])
        if "start" in row:
            start = pending.pop(row["start"], None)
            if not start:
                raise ValueError("interaction without matching start")
            if "output_sha256" in row:
                outputs[start] = row["output_sha256"]
    complete = not pending and any(step == "http" for step, _ in outputs)
    for stage, key, expected in _expected(root, kind, cases):
        value = outputs.get((stage, key))
        if not value:
            complete = False
        elif expected and value != expected:
            raise ValueError(f"saved {stage} differs from recorded interaction")
    return chain if complete else None
