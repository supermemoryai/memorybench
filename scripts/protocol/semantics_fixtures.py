"""Record what the Python libraries behind the scores return on adversarial inputs, for the TypeScript port's tests.

The benchmark fixtures exercise these functions only on the inputs a run happens to produce. This records them on
inputs built to reach their edge cases:

- LoCoMo's `normalize_answer` (the authors' file, loaded as the adapter loads it) on text mixing the articles it
  drops with letters and digits outside the Basic Multilingual Plane, which a JavaScript regex reads differently;
- `json.loads(json_repair.repair_json(text))`, BEAM's fallback for judge replies that are not valid JSON, on
  malformed JSON and on random mutations of it;
- `scipy.stats.kendalltau(x, y).statistic`, BEAM's event-ordering score, on rankings with and without ties;
- `np.sum` and `np.mean` of float64 arrays of every length up to past NumPy's pairwise-summation block sizes;
- `shlex.quote`, which writes the paths in a run's recorded re-check commands, on paths with spaces, quotes and
  non-ASCII letters;
- NLTK's `PorterStemmer`, which LoCoMo's token F1 stems with: on a word list, and on every distinct token of the
  pinned LoCoMo file. Of the second only the count and one digest are kept, because the dataset is not
  redistributed here.

src/protocol/tests/semantics.test.ts recomputes all of it.

Usage: PYTHONPATH=src python scripts/protocol/semantics_fixtures.py [--seed S] [--out PATH]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import shlex
import sys
from importlib import metadata
from pathlib import Path

import numpy as np
from json_repair import repair_json
from nltk.stem import PorterStemmer
from scipy.stats import kendalltau

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from benchmarks.locomo import adapter as L  # noqa: E402

ARTICLE_PIECES = ["a", "an", "the", "and", "A", "The", " ", "  ", "\t", "\n", "　", "\U0001d400", "\U0001d41a",
                  "\U0001d7ce", "\U00010400", "\U0001f600", "x", "é", "́", ",", ".", "'", "-", "_", "1", "١"]

MALFORMED = [
    '{"score": 1.0, "reason": "He said "yes" to it"}', "{'score': 0.5, 'reason': 'it's fine'}",
    '```json\n{"score": 1,}\n```', '{score: 1, reason: ok}', '[1, 2, 3', '{"a": [1,2], [3,4]}', '{"score": .5}',
    '{"score": 1e5, "x": -}', '{"k": tru}', '{"k": "v" "k2": "v2"}', '{"k": "v\\q"}', '“score”: 1', '{"score": 1/2}',
    '{"a":1}{"a":2}', '{"a":1} {"b":2}', '// c\n{"a": 1}', '/* x */ {"a": [1, /* y */ 2]}', '{"a": "line\n',
    '{"a": 1, "a": 2}', '[{"a": 1, "a": 2}]', '{"a": ...}', '[1, ..., 2]', 'The score is {"score": 0.5',
    '{"score": "1.0", "reason": "x"', '{"reason": "a, b", "score": 1}', '{"a": "b}"', '{"a": NaN}', '{"a": nul}',
    '{"a": None}', '{"a": True}', '{"a": -.5e-3}', '{"a": 007}', '{"a": 12,345}', '[12,345]', '{"a": "x\\\\"}',
    '{"text": "say \\"hi\\" now"}', '{"a": \'b"c\'}', '{"a": "b\'c"}', '{"":1}', '{"a": {"b": [}}', '{"\\u00e9": 1}',
    '{"a": "é ü 中文"}', '{"score": 1.0, "reason": "covered"}', '{"score": 0.5, "reason": "partly"}',
    '```json\n{"score": 0, "reason": "The response omits the date."}\n```',
    'Score: 1\nReason: the answer matches.', '{"equivalent": "yes"}', '["first event", "second event"]',
    '{"aligned": [["a", "b"], ["c", null]]}', '',
]
MUTATION_ALPHABET = list('{}[]",:\'\n\\ .-eE/#*1aT') + ["“", "”", "é", "中"]


def float_repr(x: float) -> str:
    return repr(float(x))


def normalize_answer_cases(rng: random.Random, n: int) -> list:
    bench = L.LoCoMo({"protocol": "official_f1"}, ROOT / "data" / "protocol")
    normalize = bench._eval_qa.__globals__["normalize_answer"]
    cases = ["\U0001d400a b", "\U0001d400 a b", "x\U0001d41athe end", "\U00010400and", "the a an and", ""]
    cases += ["".join(rng.choice(ARTICLE_PIECES) for _ in range(rng.randint(1, 14))) for _ in range(n)]
    return [[c, normalize(c)] for c in cases]


def mutate(rng: random.Random, text: str) -> str:
    s = list(text)
    for _ in range(rng.randint(1, 6)):
        op = rng.random()
        if op < 0.4 and s:
            del s[rng.randrange(len(s))]
        elif op < 0.8:
            s.insert(rng.randint(0, len(s)), rng.choice(MUTATION_ALPHABET))
        elif s:
            i = rng.randrange(len(s))
            del s[i:i + rng.randint(1, 30)]
    return "".join(s)


def integral_floats_as_ints(v):
    """repair_json's floats and ints both load as JavaScript numbers; the port is compared on values, not types."""
    if isinstance(v, float) and v.is_integer() and abs(v) < 1e16:
        return int(v)
    if isinstance(v, list):
        return [integral_floats_as_ints(x) for x in v]
    if isinstance(v, dict):
        return {k: integral_floats_as_ints(x) for k, x in v.items()}
    return v


def json_repair_cases(rng: random.Random, n: int) -> list:
    out = []
    for text in MALFORMED + [mutate(rng, rng.choice(MALFORMED)) for _ in range(n)]:
        try:
            loaded = json.loads(repair_json(text))
        except RecursionError:
            continue  # not ported: the TypeScript reports its own stack limit instead
        out.append([text, json.dumps(integral_floats_as_ints(loaded), ensure_ascii=False)])
    return out


def kendalltau_cases(rng: random.Random, n: int) -> list:
    cases = [[[], []], [[1], [1]], [[1, 1], [1, 2]], [[1, 2], [2, 2]], [[1, 2, 3], [3, 2, 1]], [[1, 2, 3], [1, 2, 3]]]
    for _ in range(n):
        size = rng.randint(2, 14)
        if rng.random() < 0.7:
            # BEAM's input: 1-based positions, with unmatched items sharing the rank after the last
            top = rng.randint(1, size + 1)
            cases.append([[rng.randint(1, top) for _ in range(size)], [rng.randint(1, top) for _ in range(size)]])
        else:
            cases.append([[round(rng.uniform(-5, 5), rng.randint(0, 3)) for _ in range(size)],
                          [round(rng.uniform(-5, 5), rng.randint(0, 3)) for _ in range(size)]])
    return [[x, y, float_repr(kendalltau(x, y).statistic)] for x, y in cases]


def np_sum_cases(rng: random.Random) -> list:
    out = []
    for length in [*range(0, 140), 255, 256, 257, 300, 513, 1000, 1031]:
        for _ in range(3):
            kind = rng.random()
            if kind < 0.4:
                xs = [rng.random() for _ in range(length)]
            elif kind < 0.7:
                xs = [rng.choice([0.0, 1.0, 0.5, 1 / 3, 2 / 3, 0.25]) for _ in range(length)]
            else:
                xs = [rng.uniform(-1, 1) * 10 ** rng.randint(-12, 12) for _ in range(length)]
            arr = np.asarray(xs, dtype=np.float64)
            mean = float_repr(np.mean(arr)) if length else None  # np.mean of [] warns and returns nan
            out.append([xs, float_repr(np.sum(arr)), mean])
    return out


def shell_quote_cases(rng: random.Random, n: int) -> list:
    pieces = ["/", "/", "a", "Z", "9", "_", "-", ".", "+", "=", ":", ",", "@", "%", " ", "'", '"', "$", "~", "(", "\\",
              "\n", "é", "中", "\U0001f600", "runs", "final1-lme"]
    cases = ["", "/", "plain/path.json", "has space/x", "it's", "''", "a'b'c", "/tmp/é"]
    cases += ["".join(rng.choice(pieces) for _ in range(rng.randint(1, 12))) for _ in range(n)]
    return [[text, shlex.quote(text)] for text in cases]


PORTER_WORDS = """
caresses ponies ties caress cats feed agreed plastered bled motoring sing conflated troubled sized hopping tanned
falling hissing fizzed failing filing happy sky relational conditional rational valenci hesitanci digitizer
conformabli radicalli differentli vileli analogousli vietnamization predication operator feudalism decisiveness
hopefulness callousness formaliti sensitiviti sensibiliti triplicate formative formalize electriciti electrical
hopeful goodness revival allowance inference airliner gyroscopic adjustable defensible irritant replacement
adjustment dependent adoption homologou communism activate angulariti homologous effective bowdlerize probate rate
cease controll roll dying lying tying skies sky news innings inning outings outing cannings canning howe proceed
exceed succeed died agreed owed humbled meeting stating siezed itemization sensational traditional reference
colonizer plotted possibly generously running ran easily flies denied spied fishing fished argued argue argues
arguing argus try tries tried trying a an as is was its us be yes abilities ability university universe generalizations
oscillators y ya yed ying eed eedly ingly edly s ss sses ies ied ee ion tion sion ization ational tional alize icate
iciti ical ful ness ement ment ent ou ism ate iti ous ive ize Running SKIES naïve café 123 12th mother-in-law
""".split()


def porter_cases() -> dict:
    ps = PorterStemmer()  # as evaluation.py creates it
    bench = L.LoCoMo({"protocol": "official_f1"}, ROOT / "data" / "protocol")
    normalize = bench._eval_qa.__globals__["normalize_answer"]
    tokens: set[str] = set()

    def walk(v) -> None:
        if isinstance(v, str):
            tokens.update(normalize(v).split())  # the tokens f1_score stems
        elif isinstance(v, list):
            for x in v:
                walk(x)
        elif isinstance(v, dict):
            for x in v.values():
                walk(x)

    walk(json.loads(bench.data_path.read_text(encoding="utf-8")))
    lines = "".join(f"{t}\t{ps.stem(t)}\n" for t in sorted(tokens))
    return {"words": [[w, ps.stem(w)] for w in PORTER_WORDS], "dataset_tokens": len(tokens),
            "dataset_sha256": hashlib.sha256(lines.encode("utf-8")).hexdigest()}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--seed", type=int, default=20261207)
    ap.add_argument("--out", type=Path, default=ROOT / "src/protocol/tests/fixtures/semantics.json")
    args = ap.parse_args()
    rng = random.Random(args.seed)
    out = {
        "versions": {
            "python": sys.version.split()[0], "numpy": np.__version__, "scipy": metadata.version("scipy"),
            "json_repair": metadata.version("json_repair"),
        },
        "normalize_answer": normalize_answer_cases(rng, 3000),
        "json_repair": json_repair_cases(rng, 3000),
        "kendalltau": kendalltau_cases(rng, 2000),
        "np_sum": np_sum_cases(rng),
        "shell_quote": shell_quote_cases(rng, 500),
        "porter": porter_cases(),
    }
    args.out.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    print(args.out, {k: len(v) for k, v in out.items() if isinstance(v, list)})


if __name__ == "__main__":
    main()
