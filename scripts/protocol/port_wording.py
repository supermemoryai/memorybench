"""What the TypeScript port words differently from the Python runner in a run's provenance.

The Python runner executed the authors' pinned files; the port carries their functions as TypeScript and their
library versions as constants. A manifest written by the port must not say otherwise, so the fixtures are recorded
with the port's wording, and everything else in a manifest is still compared exactly.
"""

from __future__ import annotations

import html

TEXT = {
    "get_anscheck_prompt() from the pinned evaluate_qa.py, called unmodified":
        "get_anscheck_prompt() of the pinned evaluate_qa.py, ported",
    "eval_question_answering() from the pinned evaluation.py, executed unmodified; round(score, 3) as in evaluate_qa.py":
        "eval_question_answering() of the pinned evaluation.py, ported; round(score, 3) as in evaluate_qa.py",
    "evaluate_llm_judge() from the pinned llm_judge.py, executed unmodified":
        "evaluate_llm_judge() of the pinned llm_judge.py, ported",
    "run_atm() from the pinned evaluate_qa.py, called unmodified on one question at a time":
        "run_atm() of the pinned evaluate_qa.py, ported, on one question at a time",
    "unified_llm_judge_base_prompt from the pinned src/prompts.py, filled in by the pinned evaluate_<ability> functions":
        "unified_llm_judge_base_prompt from the pinned src/prompts.py, filled in as the pinned evaluate_<ability> functions fill it in",
}
# BEAM's provenance.environment: the library version the Python runner had installed is the one the port follows
VERSION_KEYS = {"installed": "ported"}
# ATM-Bench: the judge requests are built by the port of the authors' client
KEYS = {
    "judge_request_built_by_official_code": "judge_request_as_official_code_builds_it",
    "judge_fallback_request_built_by_official_code": "judge_fallback_request_as_official_code_builds_it",
}


def in_provenance(value):
    """A provenance value as the port writes it."""
    if isinstance(value, str):
        return TEXT.get(value, value)
    if isinstance(value, list):
        return [in_provenance(v) for v in value]
    if isinstance(value, dict):
        keys = {**KEYS, **VERSION_KEYS} if set(value) == {"installed", "official"} else KEYS
        return {keys.get(k, k): in_provenance(v) for k, v in value.items()}
    return value


def in_report(text: str) -> str:
    """The HTML report, which prints the provenance as JSON."""
    for old, new in TEXT.items():
        text = text.replace(html.escape(old), html.escape(new))
    for old, new in {**KEYS, **VERSION_KEYS}.items():
        text = text.replace(f"&quot;{old}&quot;: ", f"&quot;{new}&quot;: ")
    return text
