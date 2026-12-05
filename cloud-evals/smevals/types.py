"""Shared data shapes and the interface every benchmark adapter implements."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Protocol

from .llm import ChatResult


@dataclass(frozen=True)
class Doc:
    """One document sent to Supermemory (one conversation session, email, ...)."""

    id: str
    content: str
    date: str | None  # ISO 8601; the real date of the content, sent as the documented `date` field
    metadata: dict = field(default_factory=dict)  # flat: string | number | boolean | string[]


@dataclass
class Unit:
    """One isolated memory store: maps to exactly one Supermemory namespace."""

    key: str
    docs: list[Doc]  # in the order they must be ingested (oldest first)
    supporting_context: str | None = None  # documented per-namespace `supportingContext`, <= 1500 chars
    meta: dict = field(default_factory=dict)


@dataclass
class Question:
    qid: str
    unit: str  # Unit.key holding the memories this question is asked against
    text: str
    gold: Any
    qtype: str
    question_date: str | None = None
    meta: dict = field(default_factory=dict)


@dataclass
class JudgeCall:
    request: dict
    response_text: str
    served_model: str | None
    usage: dict | None
    ledger_seq: int


@dataclass
class JudgeOutcome:
    score: float  # the per-question score exactly as the official metric defines it
    label: Any = None
    detail: dict = field(default_factory=dict)
    calls: list[JudgeCall] = field(default_factory=list)  # empty for deterministic metrics


# A judge-side model call. Adapters receive this instead of a client so that every
# call they make is recorded; they supply the official model id and parameters.
JudgeChat = Callable[..., ChatResult]  # (model=, messages=, params=, tags=) -> ChatResult


class Benchmark(Protocol):
    name: str

    def __init__(self, cfg: dict, data_dir: Path) -> None: ...

    def provenance(self) -> dict:
        """Dataset files with sha256, pinned upstream commits, and the official protocol facts."""

    def deviations(self) -> list[str]:
        """Every place this run departs from the official protocol. Empty means none."""

    def load(self) -> tuple[list[Unit], list[Question]]: ...

    def search_query(self, q: Question) -> str: ...

    def answer_request(self, q: Question, context: str, profile: str | None) -> dict:
        """Reader call: {"messages": [...], "params": {...}}. The reader model comes from config."""

    def hypothesis(self, q: Question, answer_text: str) -> str:
        """The string handed to the judge. Must not use gold or the question type's answer."""

    def judge(self, q: Question, hypothesis: str, chat: JudgeChat) -> JudgeOutcome: ...

    def aggregate(self, rows: list[dict]) -> dict:
        """Official aggregation. Each row: {qid, qtype, unit, score, label, detail, meta, status, restarts}."""


def call_to_judgecall(res: ChatResult) -> JudgeCall:
    return JudgeCall(
        request=res.request,
        response_text=res.text,
        served_model=res.served_model,
        usage=res.usage,
        ledger_seq=res.seq,
    )
