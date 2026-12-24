"""Read both supported layouts without editing historical records."""

from pathlib import Path

from .pipeline import read_json, safe_name


def scores(directory: Path) -> dict | None:
    if (directory / "scores.json").exists():
        return read_json(directory / "scores.json")
    if (directory / "report.json").exists():
        return read_json(directory / "report.json").get("official")
    return None


def trace(directory: Path, qid: str) -> dict | None:
    name = f"{safe_name(qid)}.json"
    if (directory / "scores.json").exists() or not (directory / "report.json").exists():
        path = directory / "questions" / name
        return read_json(path) if path.exists() else None
    path = directory / "results" / name
    return read_json(path).get("trace") if path.exists() else None
