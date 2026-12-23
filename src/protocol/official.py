"""Pinned upstream sources.

Judge prompts and scoring functions are not retyped into this repository. They
are loaded from the benchmark authors' own files, fetched at a pinned commit and
checked against a recorded sha256 before use. `load_symbols` executes only the
named top-level functions and constants from such a file, so the official code
runs unmodified without importing the rest of the upstream script (its CLI
entry point, model clients, and heavyweight dependencies).

Each benchmark lists what it pins in `src/benchmarks/<name>/pins.toml`. Fetched files are kept in
`data/protocol/cache/`, which is not in version control.
"""

from __future__ import annotations

import ast
import os
import shlex
import tomllib
import urllib.request
from pathlib import Path
from typing import Any

from .ledger import sha256_file

SRC = Path(__file__).resolve().parent.parent  # src/: this package and benchmarks/ live here
IN_CHECKOUT = SRC.name == "src" and (SRC.parent / "pyproject.toml").is_file()
REPO = SRC.parent if IN_CHECKOUT else Path.cwd()
DATA = Path(os.environ.get("MEMORYBENCH_DATA", REPO / "data" / "protocol"))
CACHE = DATA / "cache"
RUNS = DATA / "runs"


class PinError(Exception):
    pass


def pin_files() -> list[Path]:
    return sorted((SRC / "benchmarks").glob("*/pins.toml"))


def pins() -> dict:
    """Every pinned source, from each benchmark's pins.toml. A source name may be defined only once."""
    sources: dict[str, dict] = {}
    for path in pin_files():
        with open(path, "rb") as f:
            for name, entry in tomllib.load(f).get("sources", {}).items():
                if name in sources:
                    raise PinError(f"pinned source {name!r} is defined twice ({path.parent.name}/pins.toml)")
                sources[name] = entry
    return {"sources": sources}


def source_entry(source: str) -> dict:
    try:
        return pins()["sources"][source]
    except KeyError as exc:
        raise PinError(f"unknown pinned source {source!r}") from exc


def file_url(entry: dict, path: str) -> str:
    return entry["url_template"].format(commit=entry["commit"], path=path)


def local_path(source: str, path: str) -> Path:
    entry = source_entry(source)
    return CACHE / source / entry["commit"] / path


def ensure(source: str, path: str, *, download: bool = True) -> Path:
    """Return the verified local copy of one pinned file, fetching it if allowed."""
    entry = source_entry(source)
    expected = entry["files"].get(path)
    if expected is None:
        raise PinError(f"{source}:{path} is not listed in any pins.toml")
    dest = local_path(source, path)
    if not dest.exists():
        if not download:
            raise PinError(f"{source}:{path} missing; run `protocol fetch`")
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_suffix(dest.suffix + ".part")
        req = urllib.request.Request(file_url(entry, path), headers={"User-Agent": "memorybench"})
        with urllib.request.urlopen(req, timeout=600) as resp, open(tmp, "wb") as out:
            while block := resp.read(1 << 20):
                out.write(block)
        tmp.rename(dest)
    actual = sha256_file(dest)
    if actual != expected:
        raise PinError(f"sha256 mismatch for {source}:{path}\n  expected {expected}\n  actual   {actual}")
    return dest


def fetch_all(only: str | None = None, prefix: str | None = None) -> list[tuple[str, str, Path]]:
    out = []
    for source, entry in pins()["sources"].items():
        if only and source != only:
            continue
        for path in entry["files"]:
            if prefix and not path.startswith(prefix):
                continue
            out.append((source, path, ensure(source, path)))
    return out


def load_symbols(source: str, path: str, names: list[str], *, inject: dict[str, Any] | None = None) -> dict[str, Any]:
    """Execute only the named top-level defs/assignments of a pinned file.

    `inject` supplies the modules those definitions reference (for example
    {"re": re, "string": string}). Nothing else from the upstream file runs.
    """
    file = ensure(source, path, download=False)
    tree = ast.parse(file.read_text(encoding="utf-8"), filename=str(file))
    wanted = set(names)
    picked: list[ast.stmt] = []
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.ClassDef)) and node.name in wanted:
            picked.append(node)
        elif isinstance(node, ast.Assign):
            targets = {t.id for t in node.targets if isinstance(t, ast.Name)}
            if targets & wanted:
                picked.append(node)
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.target.id in wanted:
            picked.append(node)
    found = set()
    for node in picked:
        if isinstance(node, (ast.FunctionDef, ast.ClassDef)):
            found.add(node.name)
        elif isinstance(node, ast.Assign):
            found |= {t.id for t in node.targets if isinstance(t, ast.Name)}
        else:
            found.add(node.target.id)  # type: ignore[union-attr]
    missing = wanted - found
    if missing:
        raise PinError(f"{source}:{path} does not define {sorted(missing)}")
    module = ast.Module(body=picked, type_ignores=[])
    namespace: dict[str, Any] = dict(inject or {})
    # Runs code from the pinned upstream file only: ensure() above checked its sha256 against the recorded one
    exec(compile(module, filename=str(file), mode="exec"), namespace)
    return {n: namespace[n] for n in names}


def shell_path(path: Path | str) -> str:
    """A path as one shell word, for the re-check commands a run records. The commands name the pinned files and
    the run directory where they were on the machine that made the run."""
    return shlex.quote(str(path))


def provenance(source: str, paths: list[str]) -> dict:
    entry = source_entry(source)
    return {
        "source": source,
        "repo": entry.get("repo"),
        "commit": entry["commit"],
        "license": entry.get("license"),
        "files": {p: {"sha256": entry["files"][p], "url": file_url(entry, p)} for p in paths},
    }
