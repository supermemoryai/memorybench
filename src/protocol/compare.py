#!/usr/bin/env python3
"""Compare two finished runs question by question.

    scripts/protocol/compare.py <run directory a> <run directory b> [--show 10]

Prints each run's mean score over the questions both runs scored, how many
questions changed in each direction, and the questions that changed. Also
flags changed retrieval context when the ordered result IDs match. With
`judge_runs > 1` a question's score is the mean over its judge runs.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path


def load(run: Path) -> dict[str, dict]:
    out = {}
    for path in sorted((run / "questions").glob("*.json")):
        t = json.loads(path.read_text())
        if t.get("status") == "judged" and t["judge"]["label"] != "excluded":
            out[t["qid"]] = t
    return out


def _result_ids(trace: dict) -> list[str | None]:
    results = (trace["search"].get("response") or {}).get("results") or []
    return [r.get("id") for r in results]


def compare_runs(a_path: Path, b_path: Path, show: int = 8) -> int:
    a, b = load(a_path), load(b_path)
    common = [q for q in a if q in b]
    if not common:
        print("no questions in common")
        return 1
    sa = [a[q]["judge"]["score"] for q in common]
    sb = [b[q]["judge"]["score"] for q in common]
    up = [q for q in common if b[q]["judge"]["score"] > a[q]["judge"]["score"] + 1e-9]
    down = [q for q in common if b[q]["judge"]["score"] < a[q]["judge"]["score"] - 1e-9]
    same_answer = sum(a[q].get("hypothesis") == b[q].get("hypothesis") for q in common)

    same_results = 0
    comparable = 0
    changed = []
    for q in common:
        ids = _result_ids(a[q])
        if ids != _result_ids(b[q]):
            continue
        same_results += 1
        # Older traces can lack the rendered context. Do not treat missing data as a match.
        if not ids or not all(ids) or not all(isinstance(t.get("context"), str) for t in (a[q], b[q])):
            continue
        comparable += 1
        if a[q]["context"] != b[q]["context"]:
            changed.append(q)

    print(f"A = {a_path.name}   B = {b_path.name}   questions compared: {len(common)}")
    print(f"mean score   A {sum(sa) / len(sa):.4f}   B {sum(sb) / len(sb):.4f}   difference {sum(sb) / len(sb) - sum(sa) / len(sa):+.4f}")
    print(f"questions scoring higher in B: {len(up)}   lower in B: {len(down)}   unchanged: {len(common) - len(up) - len(down)}")
    print(f"identical search results (same ids, same order): {same_results}   identical answer text: {same_answer}")
    print(f"changed context with same IDs: {len(changed)}/{comparable}")
    for q in changed[:show]:
        print(f"   [context changed] {q}")
    by: dict[str, list[float]] = {}
    for q in common:
        by.setdefault(a[q]["qtype"], []).append(b[q]["judge"]["score"] - a[q]["judge"]["score"])
    for qtype, diffs in sorted(by.items()):
        print(f"   {qtype:28s} n={len(diffs):3d}  mean change {sum(diffs) / len(diffs):+.3f}")
    for label, qids in (("higher in B", up), ("lower in B", down)):
        for q in qids[:show]:
            print(f"\n[{label}] {q} ({a[q]['qtype']})  A {a[q]['judge']['score']:.2f} -> B {b[q]['judge']['score']:.2f}")
            print(f"   Q: {a[q]['question'][:140]}")
            print(f"   A: {' '.join(str(a[q].get('hypothesis', '')).split())[-160:]}")
            print(f"   B: {' '.join(str(b[q].get('hypothesis', '')).split())[-160:]}")
    return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("a")
    p.add_argument("b")
    p.add_argument("--show", type=int, default=8)
    args = p.parse_args(argv)
    return compare_runs(Path(args.a), Path(args.b), args.show)


if __name__ == "__main__":
    raise SystemExit(main())
