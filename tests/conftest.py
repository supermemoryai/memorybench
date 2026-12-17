"""Offline test fixtures. Nothing in tests/ touches the network or a paid API."""

from __future__ import annotations

from pathlib import Path

import pytest

from protocol.fakes import FAKE_ENV, FakeLLM, FakeSupermemory, fake_config, fake_http
from protocol.pipeline import Run
from protocol.types import Doc, JudgeOutcome, Question, Unit, call_to_judgecall


class ToyBenchmark:
    """Two namespaces, four questions. Judge says CORRECT when the gold word is in the hypothesis."""

    name = "toy"

    def __init__(self, cfg: dict, data_dir: Path):
        self.cfg = cfg

    def provenance(self) -> dict:
        return {"note": "synthetic test data"}

    def deviations(self) -> list[str]:
        return []

    def load(self):
        units = [
            Unit(key="alice", supporting_context="Chat between Alice and an assistant.", docs=[
                Doc(id="s1", content="Session date: 2023-01-01\nuser: I adopted a cat named Miso.", date="2023-01-01T00:00:00Z",
                    metadata={"sessionDate": "2023-01-01"}),
                Doc(id="s2", content="Session date: 2023-02-01\nuser: I moved to Lisbon for work.", date="2023-02-01T00:00:00Z",
                    metadata={"sessionDate": "2023-02-01"}),
            ]),
            Unit(key="bob", docs=[
                Doc(id="s1", content="Session date: 2023-03-01\nuser: My favourite tea is oolong.", date="2023-03-01T00:00:00Z",
                    metadata={"sessionDate": "2023-03-01"}),
            ]),
        ]
        questions = [
            Question(qid="q1", unit="alice", text="What is the cat named?", gold="Miso", qtype="fact"),
            Question(qid="q2", unit="alice", text="Which city did I moved to?", gold="Lisbon", qtype="fact"),
            Question(qid="q3", unit="bob", text="What is my favourite tea?", gold="oolong", qtype="pref"),
            Question(qid="q4", unit="bob", text="What car do I drive?", gold="Volvo", qtype="pref"),
        ]
        return units, questions

    def search_query(self, q):
        return q.text

    def answer_request(self, q, context, profile):
        return {"messages": [{"role": "user", "content": f"CONTEXT:\n{context}\n\nQUESTION: {q.text}"}],
                "params": {"temperature": 0}}

    def hypothesis(self, q, answer_text):
        return answer_text.strip()

    def judge(self, q, hypothesis, chat):
        res = chat(model="toy-judge", messages=[{"role": "user", "content": f"GOLD: {q.gold}\nHYP: {hypothesis}"}],
                   params={"temperature": 0})
        ok = res.text.strip() == "CORRECT"
        return JudgeOutcome(score=1.0 if ok else 0.0, label=ok, calls=[call_to_judgecall(res)])

    def aggregate(self, rows):
        return {"accuracy": sum(r["score"] for r in rows) / len(rows), "n": len(rows)}


def toy_responder(body: dict) -> str:
    """Reader: repeat the context back. Judge: CORRECT iff the gold word appears in the hypothesis."""
    prompt = body["messages"][-1]["content"]
    if prompt.startswith("GOLD: "):
        gold, hyp = prompt[len("GOLD: "):].split("\nHYP: ", 1)
        return "CORRECT" if gold.lower() in hyp.lower() else "WRONG"
    return prompt.split("\n\nQUESTION:")[0]


@pytest.fixture
def toy(tmp_path):
    """Factory: toy(run_id="r", sm=FakeSupermemory(), cfg_edit=fn) -> (Run, FakeSupermemory, FakeLLM)."""
    made = []

    def make(run_id="r1", sm=None, llm=None, cfg_edit=None, run_dir=None):
        sm = sm or FakeSupermemory()
        llm = llm or FakeLLM(toy_responder)
        cfg = fake_config("toy", run_id)
        if cfg_edit:
            cfg_edit(cfg)
        run = Run(run_dir or tmp_path / run_id, cfg, ToyBenchmark, http_client=fake_http(sm, llm), env=FAKE_ENV,
                  sleep=lambda s: None, log=lambda m: None)
        made.append(run)
        return run, sm, llm

    yield make
    for run in made:
        run.close()
