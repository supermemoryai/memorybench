"""Turns a Supermemory search response into the text block the reader model sees.

It prints what the search response contains, laid out the way Supermemory's own formatter for language
models lays it out: each result with its dates, its flags, and the memories Supermemory linked to it.

Fields read from each result:
  memory / chunk                 the text
  metadata                       the flat metadata this harness attached to the document at ingestion
                                 (session date, item id), which Supermemory copies onto results
  metadata.temporalContext       {documentDate, eventDate}: the date Supermemory worked out for the event a
                                 memory describes
  isInference, isLatest          whether a memory was inferred rather than stated; whether it is current
  included.related               parents (earlier memories this one updates or derives from), children (newer
                                 memories that update or extend it), siblings (other linked memories); present
                                 when the search asks for `include.related`
  included.document              the source document's summary; present when the search asks for
                                 `include.documents`

Nothing is filtered out or re-ranked by a model here; the reader sees what search returned.
"""

from __future__ import annotations

from datetime import date
from itertools import pairwise
from typing import Any


def _date_of(result: dict) -> str:
    meta = result.get("metadata") or {}
    doc_meta = ((result.get("included") or {}).get("document") or {}).get("metadata") or {}
    return str(meta.get("sessionDate") or doc_meta.get("sessionDate") or "")


def _event_dates(result: dict) -> str:
    """The event date(s) Supermemory attached to a result, when they say more than the document date does.

    `metadata.temporalContext` is {"documentDate": "YYYY-MM-DD", "eventDate": ["YYYY-MM-DD", ...] | null}.
    An event date equal to the document date adds nothing to the session date already shown, so it is left out.
    A run of consecutive days is written as a range.
    """
    temporal = (result.get("metadata") or {}).get("temporalContext") or {}
    dates = temporal.get("eventDate")
    if isinstance(dates, str):
        dates = [dates]
    if not isinstance(dates, list):
        return ""
    dates = sorted({d for d in dates if isinstance(d, str) and d})
    if not dates or dates == [temporal.get("documentDate")]:
        return ""
    if len(dates) > 2:
        try:
            days = [date.fromisoformat(d) for d in dates]
            if all((b - a).days == 1 for a, b in pairwise(days)):
                return f"event dates: {dates[0]} to {dates[-1]}"
        except ValueError:
            pass
    return ("event date: " if len(dates) == 1 else "event dates: ") + ", ".join(dates)


def _sort_key(result: dict) -> str:
    meta = result.get("metadata") or {}
    return str(meta.get("sessionDateISO") or meta.get("sessionDate") or "")


RELATION_LABELS = {
    ("parents", "updates"): "version of this that the memory above replaced",
    ("parents", "extends"): "earlier memory that the one above adds to",
    ("parents", "derives"): "earlier memory that the one above was inferred from",
    ("children", "updates"): "version of this that replaces the memory above",
    ("children", "extends"): "later memory that adds to the one above",
    ("children", "derives"): "later memory inferred from the one above",
}


def format_context(results: list[dict], opts: dict[str, Any] | None = None) -> str:
    """opts:
    order          "rank" (default: as returned) | "chronological"
    date_label     label for an item's date (default "session date")
    id_field       name of a document-metadata field to print as each entry's id (default: none)
    event_dates    true (default): also print the event date(s) Supermemory returned for an item when they
                   differ from its document date; false: print only the session date
    max_related    related memories printed under one memory, per group (default 4, as in Supermemory's own
                   formatter)
    memory_title / excerpt_title / document_title   section headings
    """
    opts = opts or {}
    # Analysis runs only ([context] only = "memories" | "chunks" | "none"): give the reader part of what search
    # returned, to measure what each part contributes. Reported runs do not set it.
    only = opts.get("only")
    if only == "none":
        return "(The memory system returned nothing for this question.)"
    if only == "memories":
        results = [r for r in results if r.get("memory")]
    elif only == "chunks":
        results = [r for r in results if not r.get("memory")]
    elif only is not None:
        raise ValueError(f"unknown [context] only value {only!r}")
    order = opts.get("order", "rank")
    date_label = opts.get("date_label", "session date")
    id_field = opts.get("id_field")
    max_related = int(opts.get("max_related", 4))

    def tail(result: dict) -> str:
        bits = []
        if id_field:
            meta = result.get("metadata") or {}
            doc_meta = ((result.get("included") or {}).get("document") or {}).get("metadata") or {}
            ident = meta.get(id_field) or doc_meta.get(id_field)
            if ident:
                bits.append(f"id: {ident}")
        date = _date_of(result)
        if date:
            bits.append(f"{date_label}: {date}")
        if opts.get("event_dates", True):
            event = _event_dates(result)
            if event:
                bits.append(event)
        if result.get("isInference") is True:
            bits.append("inferred")
        if result.get("isLatest") is False:
            bits.append("not the latest version")
        return f" ({'; '.join(bits)})" if bits else ""
    memories = [r for r in results if isinstance(r.get("memory"), str)]
    chunks = [r for r in results if isinstance(r.get("chunk"), str) and not isinstance(r.get("memory"), str)]
    if order == "chronological":
        memories = sorted(memories, key=_sort_key)
        chunks = sorted(chunks, key=_sort_key)
    elif order != "rank":
        raise ValueError(f"unknown context order {order!r}")

    lines: list[str] = []
    if memories:
        lines.append("## " + opts.get("memory_title", "Memories"))
        for i, r in enumerate(memories, 1):
            head = f"[M{i}]" + tail(r)
            root = r["memory"].strip()
            lines.append(f"{head} {root}")
            related = ((r.get("included") or {}).get("related")) or {}
            for group in ("parents", "children", "siblings"):
                seen = {root}
                shown = 0
                for rel in related.get(group) or []:
                    text = (rel.get("memory") or "").strip()
                    if not text or text in seen:
                        continue
                    seen.add(text)
                    if shown == max_related:
                        continue
                    shown += 1
                    label = RELATION_LABELS.get((group, rel.get("relation")), "related memory")
                    lines.append(f"    - {label}{tail(rel)}: {text}")
        lines.append("")
    if chunks:
        lines.append("## " + opts.get("excerpt_title", "Conversation excerpts"))
        for i, r in enumerate(chunks, 1):
            head = f"[E{i}]" + tail(r)
            lines.append(head)
            lines.append(r["chunk"].strip())
            lines.append("")
    # Summaries of the source documents, each once, when the search was asked to include documents.
    documents: dict[str, dict] = {}
    for r in results:
        doc = (r.get("included") or {}).get("document") or {}
        if doc.get("id") and (doc.get("summary") or "").strip():
            documents.setdefault(doc["id"], doc)
    if documents:
        lines.append("## " + opts.get("document_title", "Summaries of the sessions these items come from"))
        ordered = sorted(documents.values(), key=lambda d: str((d.get("metadata") or {}).get("sessionDateISO") or ""))
        for i, doc in enumerate(ordered, 1):
            lines.append(f"[S{i}]" + tail(doc) + " " + " ".join(doc["summary"].split()))
        lines.append("")
    if not lines:
        return "(no memories were retrieved)"
    return "\n".join(lines).strip()


def format_profile(profile_body: dict | None, sections: list[str] | tuple[str, ...] | None = None) -> str | None:
    """Documented shape: {profile: {static: [{id, memory}], dynamic: [{id, memory}], buckets: {...}}}."""
    if not profile_body:
        return None
    titles = {"static": "Long-term facts", "dynamic": "Recent context"}
    chosen = ("static", "dynamic") if sections is None else tuple(sections)
    unknown = [k for k in chosen if k not in titles]
    if unknown:
        raise ValueError(f"unknown [context] profile_sections value(s): {unknown!r}; expected 'static' and/or 'dynamic'")
    profile = profile_body.get("profile") or {}
    parts: list[str] = []
    for key in chosen:
        items = [i.get("memory", "").strip() for i in profile.get(key) or [] if i.get("memory")]
        if items:
            parts.append(f"### {titles[key]}\n" + "\n".join(f"- {t}" for t in items))
    return "\n\n".join(parts) or None


def reader_context(benchmark: str, context: str, profile: str | None) -> str:
    """The evidence block the published adapters put in the reader prompt."""
    if not profile:
        return context
    heading = "Profile" if benchmark == "locomo" else "User profile"
    return f"## {heading}\n{profile}\n\n{context}"


def recorded_context(trace: dict, manifest: dict) -> str:
    """Project only selected profile sections. Keep the unfiltered provider response separate."""
    sections = manifest["config"].get("context", {}).get("profile_sections")
    profile = format_profile((trace.get("profile") or {}).get("response"), sections)
    return reader_context(manifest["benchmark"], trace["context"], profile)
