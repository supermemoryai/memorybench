"""Record what the ATM-Bench scorers return on adversarial inputs, for the TypeScript port's tests.

The full-dataset fixtures (benchmark_fixtures.py) feed the scorers the dataset's own answers, which are mostly
ASCII. This records the authors' normalisation and scoring functions, loaded from the pinned files exactly as the
adapter loads them, on gold answers crossed with perturbed predictions: other answers, case changes, digits of
other scripts, Python-only whitespace, IGNORECASE variants ("ſ", "K", "İ", "ı"), dates, times, currencies and the
phrases the normaliser rewrites. It also records, for each character class the ported patterns use, the set of
code points Python's `re` matches. Results are stored as digests; src/protocol/tests/atm-scorers.test.ts
recomputes all of it.

The inputs are made of the dataset's questions and answers, which this repository does not redistribute. They are
stored enciphered with a keystream taken from the pinned question files, so the fixture can be read only beside
the dataset (`protocol fetch`).

Usage: PYTHONPATH=src python scripts/protocol/atm_scorer_fixtures.py [--pairs N] [--seed S] [--out PATH]
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import random
import re
import sys
from datetime import date
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from benchmarks.atmbench import adapter as A  # noqa: E402

OUT = ROOT / "src" / "protocol" / "tests" / "fixtures" / "atm_scorers.json"

SPECIALS = [
    "ſ", "K", "İ", "ı", "ß", "١", "٢", "٣", "０", "５", " ", "\x85",
    " ", " ", "\r", "\n", "\t", "\x1c", "–", "—", "£", "$", "€", "a.m.", "p. m.", "P.M.",
    "noon", "midnight", "Sept", "sept.", "Jan", "between ", " and ", " to ", " or ", "totaling £5 for two sessions",
    ", comprising £3 and £4", "per 60-minute session", "(note)", "12th", "3rd", "1,234.50", "five", "FIVE",
    "Twelve", "Today", "tomorrow", "Yesterday", "2023-02-30", "2022/7/3", "20220703", "20220703_210745",
    "email202201010001", "EMAIL2022", "USD", "usd", "GBP", "pounds", "€12", "12 EUR", "12:30", "9am", "9 - 11 pm",
    "10:00 to 12:00", "Mon", "thursday", "code: AB12CD", "REF: X9Y8", "yes", "no", "unknown", "Not available", "the ",
    "A ", "Street", "Oxford", "\x00", "\U0001d7ce\U0001d7cf", "May 25, 2024", "25th May", "March 3-5", "3 hours",
    "£12.85", "0.50", "1.2345678901234567890123456789012", "99999999999999999999999999995.5",
]
QUESTION_PREFIXES = ["", "", "Today is April 7, 2022. ", "The current date is July 18, 2023. ", "Today is Feb 30, 2023. ",
                     "today is ſept 3 2023. ", "Today is 9999-12-31. ", "Today is 2023-02-30. ",
                     "Today is ١٢/٣/2023 "]

# What a question's text is used for: the stated date (reference date, relative dates in the exact-match scorer)
QUESTION_FUNCTIONS = ["stated_today", "extract_reference_date", "extract_dates"]

# Character classes of the ported patterns, with the flags they are used with
CLASSES = [
    (r"\d", 0), (r"\w", 0), (r"\s", 0), (r".", 0), (r"[a-z0-9]", re.I), (r"[A-Z0-9]", re.I), (r"[A-Za-z]", re.I),
    (r"[^A-Za-z0-9_-]", 0), (r"[ \t>*_#-]", 0), (r"[ \t*_]", 0), (r"[\s\-–~:.]", 0),
] + [(ch, re.I) for ch in "abcdefghijklmnopqrstuvwxyz"]


def ranges(pattern: str, flags: int) -> list[int]:
    compiled = re.compile(pattern, flags)
    out: list[int] = []
    start = None
    for cp in range(0x110001):
        ok = cp <= 0x10FFFF and not 0xD800 <= cp <= 0xDFFF and compiled.fullmatch(chr(cp)) is not None
        if ok and start is None:
            start = cp
        if not ok and start is not None:
            out += [start, cp - 1]
            start = None
    return out


def encode(v):
    """Python results as JSON: Decimals as the canonical key of their value, tokens as their text."""
    if isinstance(v, Decimal):
        sign, digits, exponent = v.as_tuple()
        if not any(digits):
            return "0"
        return f"{'-' if sign else ''}{''.join(map(str, digits))}e{exponent}"
    if isinstance(v, date):
        return v.isoformat()
    if hasattr(v, "value") and type(v).__name__ in ("DateToken", "TimeToken"):
        return v.value
    if isinstance(v, (list, tuple)):
        return [encode(x) for x in v]
    if isinstance(v, set):
        return sorted(encode(x) for x in v)
    if isinstance(v, dict):
        return {k: encode(x) for k, x in v.items()}
    return v


def norm(v):
    """Integral floats as ints: JSON from JavaScript cannot tell 1.0 from 1 (a declared difference)."""
    if isinstance(v, float) and v.is_integer() and abs(v) < 2**53:
        return int(v)
    if isinstance(v, list):
        return [norm(x) for x in v]
    if isinstance(v, dict):
        return {k: norm(x) for k, x in v.items()}
    return v


def call(fn, *args) -> str:
    """The digest of what `fn` returns (or of the exception it raises), as the tests' `digest` computes it."""
    try:
        value = encode(fn(*args))
    except Exception as exc:  # noqa: BLE001 - recorded and compared
        value = {"error": f"{type(exc).__name__}: {exc}"}
    text = json.dumps(norm(value), sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def encipher(data: bytes) -> bytes:
    """XOR with SHAKE-256 of the pinned question files. The same call deciphers."""
    seed = b"memorybench atm_scorers fixture\0" + b"".join(
        A.official.local_path(A.DATA, path).read_bytes() for path in A.QUESTION_FILES.values())
    return bytes(a ^ b for a, b in zip(data, hashlib.shake_256(seed).digest(len(data))))


def perturb(rng: random.Random, text: str, golds: list[str]) -> str:
    for _ in range(rng.randint(0, 4)):
        op = rng.randrange(9)
        i = rng.randint(0, len(text))
        if op == 0:
            text = text[:i] + rng.choice(SPECIALS) + text[i:]
        elif op == 1 and text:
            j = rng.randrange(len(text))
            text = text[:j] + rng.choice(SPECIALS) + text[j + 1:]
        elif op == 2:
            text = rng.choice([str.upper, str.lower, str.swapcase, str.title])(text)
        elif op == 3:
            base = rng.choice([0x660, 0xFF10, 0x1D7CE, 0x966])
            text = "".join(chr(base + int(c)) if c in "0123456789" and rng.random() < 0.5 else c for c in text)
        elif op == 4:
            text = f"{text} ({rng.choice(golds)})"
        elif op == 5:
            text = rng.choice([", ", " and ", "; ", "/", " or "]).join([text, rng.choice(golds)])
        elif op == 6:
            text = rng.choice(["**{}**", "`{}`", "{}.", "\"{}\"", "Answer: {}", "{}\n"]).format(text)
        elif op == 7:
            text = text.replace(" ", rng.choice([" ", "\x85", " ", "  ", "\t", "　"]))
        else:
            text = rng.choice(golds)
    return text


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pairs", type=int, default=2500)
    ap.add_argument("--seed", type=int, default=20261207)
    ap.add_argument("--out", type=Path, default=OUT)
    args = ap.parse_args()

    bench = A.AtmBench({}, ROOT / "data" / "protocol")
    g = bench.official["_deterministic_accuracy_core"].__globals__
    entries = []
    for path in A.QUESTION_FILES.values():
        entries += json.loads((A.official.local_path(A.DATA, path)).read_text(encoding="utf-8"))
    golds = [e["answer"] for e in entries]
    questions = [e["question"] for e in entries]

    rng = random.Random(args.seed)
    texts: dict[str, None] = {}
    question_texts: dict[str, None] = {}
    pairs = []
    for n in range(args.pairs):
        gold = golds[n % len(golds)] if n < 2 * len(golds) else perturb(rng, rng.choice(golds), golds)
        pred = perturb(rng, rng.choice([gold, gold, rng.choice(golds)]), golds)
        question = rng.choice(QUESTION_PREFIXES) + rng.choice(questions)
        pairs.append([gold, pred, question])
        texts[gold] = texts[pred] = None
        question_texts[question] = None

    single = {
        "normalize_text": g["normalize_text"], "aggressive_preprocess": g["aggressive_preprocess"],
        "strip_parenthetical_details": g["strip_parenthetical_details"],
        "strip_currency_breakdowns": g["strip_currency_breakdowns"],
        "normalize_between_to_range": g["normalize_between_to_range"],
        "strip_leading_articles": g["strip_leading_articles"], "strip_context_phrases": g["strip_context_phrases"],
        "is_abstention": g["is_abstention"], "extract_dates": g["extract_dates"], "extract_times": g["extract_times"],
        "remove_date_time_text": g["remove_date_time_text"], "extract_numbers": g["extract_numbers"],
        "extract_currency_amounts": g["extract_currency_amounts"], "extract_codes": g["extract_codes"],
        "tokenize": g["tokenize"], "split_list_items": g["split_list_items"],
        "extract_reference_date": g["extract_reference_date"],
        "extract_list_ids": g["_extract_list_ids_from_text"], "parse_judge_response": g["parse_judge_response"],
        "safe_filename": g["safe_filename"], "extract_final_answer": A.extract_final_answer,
        "stated_today": A.stated_today, "document_id": A.document_id,
    }
    double = {
        "token_subset_match": g["token_subset_match"], "location_token_match": g["location_token_match"],
        "semantic_units_match": g["semantic_units_match"], "list_jaccard": g["_list_jaccard_core"],
        "normalize_currency_codes": lambda a, b: g["normalize_currency_codes"](a.split() + b.split()),
    }
    refs = [None, date(2022, 4, 7), date(2023, 12, 31), date(1, 1, 1), date(9999, 12, 31)]
    text_list, question_list = list(texts), list(question_texts)
    text_index = {t: i for i, t in enumerate(text_list)}
    question_index = {t: i for i, t in enumerate(question_list)}
    pair_functions = ["core", *double, "resolve_0", "resolve_1"]
    inputs = json.dumps({"texts": text_list, "questions": question_list}, ensure_ascii=False).encode("utf-8")
    # Compact layout: one row per input, in the order of `inputs`, with one digest per function of the header lists
    out = {
        "classes": [{"pattern": p, "ignore_case": bool(f & re.I), "ranges": ranges(p, f)} for p, f in CLASSES],
        "text_functions": list(single),
        "question_functions": QUESTION_FUNCTIONS,
        "pair_functions": pair_functions,
        "reference_dates": [encode(r) for r in refs],
        "inputs": base64.b64encode(encipher(inputs)).decode("ascii"),
        "inputs_sha256": hashlib.sha256(inputs).hexdigest(),
        "texts": [[call(fn, t) for fn in single.values()] for t in text_list],
        "questions": [[call(single[name], t) for name in QUESTION_FUNCTIONS] for t in question_list],
        "pairs": [[text_index[gold], text_index[pred], question_index[question],
                   call(g["_deterministic_accuracy_core"], gold, pred, question),
                   *[call(fn, gold, pred) for fn in double.values()],
                   *[call(g["resolve_relative_dates"], pred, refs[(i + k) % len(refs)]) for k in range(2)]]
                  for i, (gold, pred, question) in enumerate(pairs)],
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(out, ensure_ascii=False) + "\n", encoding="utf-8")
    print(args.out, len(out["texts"]), "texts", len(out["questions"]), "questions", len(out["pairs"]), "pairs")


if __name__ == "__main__":
    main()
