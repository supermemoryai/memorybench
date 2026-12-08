"""Record the benchmark authors' texts as the Python runner loads them from the pinned files, for the TypeScript
port's tests.

The TypeScript carries these texts as constants (src/benchmarks/*/protocol-prompts.ts). Each is recorded here
with the pinned file it comes from and that file's sha256, read through the same loaders the adapters use, so
src/protocol/tests/upstream.test.ts can check every constant against the file's text and every pin against the
file the text was read from.

Usage: PYTHONPATH=src python scripts/protocol/upstream_fixtures.py [--out PATH]
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from benchmarks.atmbench import adapter as A  # noqa: E402
from benchmarks.beam import adapter as B  # noqa: E402
from benchmarks.locomo import adapter as L  # noqa: E402
from benchmarks.longmemeval import adapter as M  # noqa: E402
from protocol import official  # noqa: E402

DATA = ROOT / "data" / "protocol"

# Arguments with braces, backslashes and newlines, so a template filled the wrong way shows
QUESTION, ANSWER, RESPONSE = "What {0} was it?\n", ["a {b}", 2], "It was {}. \\n {x}"
LME_TASKS = ["single-session-user", "single-session-assistant", "multi-session", "temporal-reasoning",
             "knowledge-update", "single-session-preference"]


def text(source: str, path: str, name: str, value) -> dict:
    return {"source": source, "path": path, "sha256": official.source_entry(source)["files"][path], "name": name,
            "value": value}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, default=ROOT / "src/protocol/tests/fixtures/upstream.json")
    args = ap.parse_args()
    out: dict[str, list] = {}

    lme = M.LongMemEvalS({}, DATA)
    out["longmemeval"] = [
        text(*M.EVAL, f"get_anscheck_prompt({task!r}, abstention={abstention})",
             {"args": [task, QUESTION, ANSWER, RESPONSE, abstention],
              "prompt": lme._anscheck(task, QUESTION, ANSWER, RESPONSE, abstention=abstention)})
        for task in LME_TASKS for abstention in (False, True)]

    locomo = L.LoCoMo({"protocol": "official_f1"}, DATA)
    out["locomo"] = [
        text(*L.GEN, "QA_PROMPT", locomo.qa_prompt),
        text(*L.GEN, "QA_PROMPT_CAT_5", locomo.qa_prompt_cat5),
        text(*L.GEN, "CAT2_SUFFIX", locomo.cat2_suffix),
        text(*L.GEN, "CAT5_TEMPLATE", locomo.cat5_template),
        text(*L.GEN, "CAT5_NOT_MENTIONED", locomo.cat5_not_mentioned),
        text(*L.MEM0_JUDGE, "ACCURACY_PROMPT", locomo.accuracy_prompt),
    ]

    beam = B.Beam({"tier": "100K"}, DATA)
    seen: list = []
    llm = SimpleNamespace(invoke=lambda messages: seen.append(messages) or SimpleNamespace(content="no"))
    llm_equivalence = next(iter(beam._evaluate.values())).__globals__["llm_equivalence"]
    llm_equivalence(QUESTION, RESPONSE, llm)
    out["beam"] = [
        text(*B.PROMPTS, "JUDGE_PROMPT", beam.judge_prompt),
        text(*B.COMPUTE_METRICS, "EQUIVALENCE_SYSTEM", seen[0][0]["content"]),
        text(*B.COMPUTE_METRICS, "equivalenceUser", {"args": [QUESTION, RESPONSE], "prompt": seen[0][1]["content"]}),
    ]

    atm = A.AtmBench({"question_set": "hard"}, DATA)
    out["atm_bench"] = [
        text(A.CODE, A.EVAL_CONFIG, "LLM_JUDGE_PROMPT", atm.judge_prompt_template),
        text(A.CODE, A.AUTHORS_PROMPTS, "AUTHORS_SYSTEM", atm.authors_prompts["SYSTEM"]),
        text(A.CODE, A.AUTHORS_PROMPTS, "AUTHORS_USER_TEXT", atm.authors_prompts["USER_TEXT"]),
    ]

    args.out.write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(args.out, {k: len(v) for k, v in out.items()})


if __name__ == "__main__":
    main()
