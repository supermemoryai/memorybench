"""Integration tests for the pinned evaluator. Run in the V2 container with networking disabled."""
import json
import os
import sys
import tempfile
import unittest
from collections import Counter
from pathlib import Path
from unittest.mock import patch

import httpx

sys.path.insert(0, str(Path("src/benchmarks/longmemeval-v2").resolve()))
import cloud_memory
import run
from evaluation import harness


class RecoveryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.output = self.root / "run"
        self.calls = Counter()
        self.documents = {}
        self.bad = {"q2"}
        self.questions = [
            {"id": qid, "domain": "web", "question": qid, "question_type": "dynamic-environment",
             "eval_function": "mc_choice_match|require_non_empty=true", "answer": "A"}
            for qid in ("q1", "q2")
        ]
        (self.root / "questions.jsonl").write_text("".join(json.dumps(q) + "\n" for q in self.questions))
        (self.root / "haystacks").mkdir()
        self.stack = self.root / "haystacks/lme_v2_small.json"
        self.stack.write_text(json.dumps({"q1": ["a"], "q2": ["a"]}))
        (self.root / "trajectories.jsonl").write_text("".join(
            json.dumps({"id": tid, "states": [{"text": tid}]}) + "\n" for tid in ("a", "b")))
        self.enterContext(patch.dict(os.environ, OPENAI_API_KEY="offline", SUPERMEMORY_API_KEY="offline"))
        self.download = self.enterContext(patch("huggingface_hub.snapshot_download", return_value=str(self.root)))
        self.enterContext(patch.object(cloud_memory.CloudMemory, "_request_json", self.request))
        self.enterContext(patch.object(cloud_memory.time, "sleep", return_value=None))
        self.enterContext(patch.object(harness, "count_memory_context_tokens", return_value=1))
        self.enterContext(patch.object(harness, "call_reader_model_async", self.reader))
        self.grade = self.enterContext(patch.object(harness, "eval_from_spec", wraps=harness.eval_from_spec))

    def request(self, method, path, **kwargs):
        self.calls[method, path] += 1
        if path == "document":
            self.documents[kwargs["json"]["id"]] = kwargs["json"]
            return {"id": kwargs["json"]["id"]}
        if path == "search":
            return {"results": [{"memory": "example"}]}
        doc = self.documents.get(path.removeprefix("document/"))
        if doc is None:
            httpx.Response(404, request=httpx.Request("GET", "https://example.invalid")).raise_for_status()
        return {**doc, "system": {"status": "done", "dreamingStatus": "done"}}

    async def reader(self, client, args, messages):
        qid = messages[-1]["content"][-1]["text"].splitlines()[-1]
        self.calls["reader", qid] += 1
        return ("" if qid in self.bad else r"\boxed{A}"), {"prompt_tokens": 7, "completion_tokens": 3, "total_tokens": 10}

    def execute(self, *extra):
        with patch.object(sys, "argv", ["run", "--output", str(self.output), "--all", "--allow-existing", *extra]):
            run.main()

    def test_driver_resume_produces_one_auditable_chain(self):
        async def reply(client, args, messages):
            service = httpx.MockTransport(lambda _: httpx.Response(200, json={"result": "offline"}))
            async with httpx.AsyncClient(transport=service) as http:
                await http.post("https://example.invalid/reader", json={"messages": messages})
            return await self.reader(client, args, messages)

        with patch.object(harness, "call_reader_model_async", side_effect=reply):
            with self.assertRaisesRegex(RuntimeError, "Empty reader"):
                self.execute()
            path = self.output / "interactions.jsonl"
            saved = path.read_bytes()
            self.bad.clear()
            self.execute()
        self.assertTrue(path.read_bytes().startswith(saved))
        from protocol.interactions import audit
        rows = [json.loads(row) for row in (self.output / "per_question.jsonl").read_text().splitlines()]
        cases = [{"case_id": r["question_id"], "attempt": {"answer": r["response_raw"]},
                  "verdict": {"passed": r["score_bool"]}, "evidence": {"agent_trace": r["prompt_messages"]}}
                 for r in rows]
        self.assertTrue(audit(self.output, "longmemeval-v2", cases)["ok"])

    def test_empty_reader_retries_only_that_question(self):
        with self.assertRaisesRegex(RuntimeError, "Empty reader"):
            self.execute()
        self.assertFalse((self.output / "scores.json").exists())
        self.bad.clear()
        moved = self.root / "restored"
        self.output.rename(moved)
        self.output = moved
        self.execute()
        self.assertEqual(self.download.call_count, 1)
        self.assertEqual(self.calls["POST", "document"], 1, self.calls)
        self.assertEqual(self.calls["POST", "search"], 2)
        self.assertEqual(self.calls["reader", "q1"], 1)
        self.assertEqual(self.calls["reader", "q2"], 3)
        self.assertEqual(self.grade.call_count, 2)
        rows = [json.loads(line) for line in (self.output / "per_question.jsonl").read_text().splitlines()]
        self.assertEqual([r["question_id"] for r in rows], ["q1", "q2"])
        metrics = json.loads((self.output / "scores.json").read_text())["results"]
        self.assertEqual(metrics["tokens"]["total_tokens"], 20)
        self.assertTrue(metrics["shared_haystack"])


    def test_request_failure_keeps_a_valid_wrong_answer_and_never_reasks_it(self):
        async def fail_one(client, args, messages):
            if "q2" in str(messages):
                raise RuntimeError("provider refused request")
            return r"\boxed{B}", {"prompt_tokens": 7, "completion_tokens": 3, "total_tokens": 10}

        with patch.object(harness, "call_reader_model_async", side_effect=fail_one) as request:
            with self.assertRaisesRegex(RuntimeError, "provider refused request"):
                self.execute()
            self.assertEqual(request.call_count, 2)
        self.bad.clear()
        self.execute()
        self.assertEqual(self.calls["reader", "q1"], 0)
        rows = [json.loads(line) for line in (self.output / "per_question.jsonl").read_text().splitlines()]
        self.assertEqual([row["score"] for row in rows], [0, 1])

    def test_one_transient_empty_response_recovers_automatically(self):
        async def transient(client, args, messages):
            if self.bad and "q2" in str(messages):
                self.bad.clear()
                raise RuntimeError("Model returned empty text")
            return await self.reader(client, args, messages)
        with patch.object(harness, "call_reader_model_async", side_effect=transient) as request:
            self.execute()
        self.assertEqual(request.call_count, 3)
        self.assertEqual(self.grade.call_count, 2)

    def lose_ack(self):
        self.bad.clear()

        def lost_ack(method, path, **kwargs):
            response = self.request(method, path, **kwargs)
            if method == "POST" and path == "document":
                raise ConnectionError("lost response after commit")
            return response

        with (patch.object(cloud_memory.CloudMemory, "_request_json", side_effect=lost_ack),
              self.assertRaisesRegex(ConnectionError, "lost response")):
            self.execute()

    def test_lost_ingestion_acknowledgement_does_not_repeat_a_write(self):
        self.lose_ack()
        self.execute()
        self.assertEqual(self.calls["POST", "document"], 1)
        self.assertEqual(len(self.documents), 1)
        self.assertEqual(self.grade.call_count, 2)

    def test_restart_will_not_overwrite_a_different_document(self):
        self.lose_ack()
        next(iter(self.documents.values()))["content"] = "different payload"
        with self.assertRaisesRegex(RuntimeError, "Cannot reconcile"):
            self.execute()
        self.assertEqual(self.calls["POST", "document"], 1)
        self.assertEqual(self.grade.call_count, 0)

    def test_restart_will_not_treat_permission_failure_as_missing(self):
        self.lose_ack()
        response = httpx.Response(403, request=httpx.Request("GET", "https://example.invalid"))
        with (patch.object(cloud_memory.CloudMemory, "_request_json", side_effect=lambda *_: response.raise_for_status()),
              self.assertRaises(httpx.HTTPStatusError)):
            self.execute()
        self.assertEqual(self.calls["POST", "document"], 1)
        self.assertEqual(self.grade.call_count, 0)

    def test_resume_after_mid_ingestion_failure_uses_same_namespace(self):
        self.bad.clear()
        self.stack.write_text(json.dumps({"q1": ["a", "b"], "q2": ["a", "b"]}))
        original = cloud_memory.CloudMemory.insert
        seen = []

        def insert(memory, trajectory):
            seen.append((memory.namespace, trajectory["id"]))
            if len(seen) == 2:
                raise RuntimeError("interrupted")
            return original(memory, trajectory)

        with patch.object(cloud_memory.CloudMemory, "insert", insert):
            with self.assertRaisesRegex(RuntimeError, "interrupted"):
                self.execute()
            self.execute()
        self.assertEqual([tid for _, tid in seen], ["a", "b", "b"])
        self.assertEqual(len({ns for ns, _ in seen}), 1)
        rows = [json.loads(line) for line in (self.output / "per_question.jsonl").read_text().splitlines()]
        self.assertEqual([r["memory_post_query_metadata"]["documents_ready"] for r in rows], [2, 2])

    def test_nonshared_histories_and_judge_resume(self):
        self.bad.clear()
        self.stack.write_text(json.dumps({"q1": ["a"], "q2": ["b"]}))
        original = harness.score_prediction
        judged = []

        def grade(row, config):
            judged.append(row["question_id"])
            if len(judged) == 2:
                raise RuntimeError("judge unavailable")
            return original(row, config)

        with patch.object(harness, "score_prediction", grade):
            with self.assertRaisesRegex(RuntimeError, "judge unavailable"):
                self.execute()
            before = self.calls.copy()
            self.execute()
            self.execute()
        self.assertEqual(before, self.calls)
        self.assertEqual(judged, ["q1", "q2", "q2"])
        rows = [json.loads(line) for line in (self.output / "per_question.jsonl").read_text().splitlines()]
        self.assertEqual(len({r["memory_post_query_metadata"]["namespace"] for r in rows}), 2)
        self.assertEqual([r["haystack_ids"] for r in rows], [["a"], ["b"]])

    def test_reject_changed_settings_and_wrong_prompt_before_new_calls(self):
        with self.assertRaisesRegex(RuntimeError, "Empty reader"):
            self.execute()
        before = self.calls.copy()
        for flag, value in [("--search-limit", "50"), ("--answering-model", "gpt-5.2"),
                            ("--judge", "another-judge"), ("--reader-base-url", "https://example.invalid")]:
            with self.assertRaisesRegex(RuntimeError, "settings changed"):
                self.execute(flag, value)
        state = self.output / "v2_state"
        (state / "prompt-1.json").write_bytes((state / "prompt-0.json").read_bytes())
        with self.assertRaisesRegex(RuntimeError, "Inconsistent prompt"):
            self.execute()
        self.assertEqual(before, self.calls)

    def test_restores_missing_checkpoint_from_export(self):
        self.bad.clear()
        self.execute()
        before = self.calls.copy()
        state = self.output / "v2_state"
        (state / "result-0.json").unlink()
        (state / "prompt-0.json").unlink()
        self.execute()
        self.assertEqual(before, self.calls)
        self.assertEqual(self.grade.call_count, 2)

    def test_resume_previous_harness_artifacts(self):
        import shutil

        self.bad.clear()
        self.execute()
        expected = json.loads((self.output / "aggregated_metrics.json").read_text())
        # Generate original-format files with the unmodified upstream CLI.
        argv = ["evaluation.harness"]
        args = json.loads((self.output / "run_args.json").read_text())
        for key in ("domain", "questions_path", "trajectories_path", "haystack_path", "output_dir",
                    "memory_config_path", "model", "evaluator_model", "temperature", "top_p", "reader_max_concurrent_requests"):
            argv.extend(["--" + key.replace("_", "-"), str(args[key])])
        shutil.rmtree(self.output / "v2_state")
        scope = json.loads((self.output / "scope.json").read_text())
        del scope["inputs_sha256"]
        (self.output / "scope.json").write_text(json.dumps(scope))
        (self.output / "scores.json").unlink()
        with patch.object(sys, "argv", argv):
            harness.main()
        original = json.loads((self.output / "aggregated_metrics.json").read_text())
        for key in ("overall", "tokens", "memory_context", "shared_haystack_ids"):
            self.assertEqual(expected[key], original[key])

        path = self.output / "per_question.jsonl"
        rows = [json.loads(line) for line in path.read_text().splitlines()]
        rows[1].update(response_raw="", score=0.0, score_bool=False)
        path.write_text("".join(json.dumps(r) + "\n" for r in rows))
        self.calls.clear()
        self.grade.reset_mock()
        self.execute()
        self.assertEqual(self.calls, {("reader", "q2"): 1})
        self.assertEqual(self.grade.call_count, 1)
        self.assertEqual(json.loads(path.read_text().splitlines()[0]), rows[0])
        self.assertEqual(json.loads((self.output / "scores.json").read_text())["results"]["overall"], expected["overall"])


if __name__ == "__main__":
    unittest.main()
