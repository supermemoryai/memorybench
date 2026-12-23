"""The memory side of the protocol. Providers never receive questions' reference answers."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from importlib.metadata import entry_points
from pathlib import Path
from typing import Protocol, runtime_checkable

from ..transport import CallResult, Transport
from .lexical import Lexical
from .supermemory import Supermemory


@runtime_checkable
class MemoryProvider(Protocol):
    """Return normalized, ledger-backed calls. Synchronous providers can immediately report done."""

    base_url: str

    def add_document(self, ns: str, body: dict, tags: dict | None = None) -> CallResult: ...
    def get_document(self, ns: str, doc_id: str, tags: dict | None = None) -> CallResult: ...
    def list_documents(self, ns: str, *, limit: int, cursor: str | None, tags: dict | None = None) -> CallResult: ...
    def delete_documents(self, ns: str, ids: list[str], tags: dict | None = None) -> CallResult: ...
    def search(self, ns: str, body: dict, tags: dict | None = None, reference_date: str | None = None) -> CallResult: ...
    def profile(self, ns: str, body: dict, tags: dict | None = None) -> CallResult: ...


@dataclass(frozen=True)
class ProviderContext:
    transport: Transport
    store_dir: Path
    config: dict
    secret: Callable[[str], str]


def create_provider(name: str, ctx: ProviderContext) -> MemoryProvider:
    if name == "supermemory":
        return Supermemory(ctx.transport, base_url=ctx.config.get("base_url", "https://api.supermemory.ai"),
                           api_key=ctx.secret(ctx.config.get("api_key_env", "SUPERMEMORY_API_KEY")), rpm=ctx.config.get("rpm"))
    if name == "lexical":
        return Lexical(ctx.transport, ctx.store_dir)
    plugins = list(entry_points(group="memorybench.providers", name=name))
    if len(plugins) != 1:
        raise ValueError(f"Expected one installed memorybench.providers entry point named {name!r}, found {len(plugins)}")
    provider = plugins[0].load()(ctx)
    if not isinstance(provider, MemoryProvider):
        raise TypeError(f"{name!r} does not implement MemoryProvider")
    return provider
