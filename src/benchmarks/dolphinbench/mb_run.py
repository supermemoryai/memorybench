"""Runs DolphinBench through memorybench's driver.

Stages wrap DolphinBench's own runner (DolphinBench's evidence, grading and packaging, unchanged):
  setup                      clone DolphinBench at the pinned commit and build its Python environment
  prepare CONFIG --name N    create data/dolphinbench/runs/N and validate the driver (no model or memory calls)
  estimate CONFIG            time and cost estimate from the release data (no calls)
  pilot CONFIG --name N      small paid run to measure real time and cost (--window N: first N messages per
                             persona and the tests answerable from them)
  ingest RUN                 process the full history (paid)
  evaluate RUN               run and grade the 600 tests (paid)
  retest RUN CONFIG --name N run the tests again on RUN's frozen memory with CONFIG's recall settings, in a new
                             folder (paid); nothing is ingested and RUN is left untouched
  package RUN                build the submission ZIP (no calls)
  status RUN                 progress, cost and health so far (runs and pilots)
  reconcile RUN              clear interactions interrupted mid-flight so a resume reruns them
  hermes-image --source DIR  build the Hermes agent image (committed Supermemory plugin) for mb_hermes configs

The run config's optional "adapter" picks the agent: mb_harness:MemorybenchHarness (default, memorybench's own loop)
or mb_hermes:HermesSupermemoryHarness (DolphinBench's reference Hermes harness with the Supermemory plugin).

The judge is DolphinBench's (gpt-5.6-sol, medium). With AZURE_OPENAI_ENDPOINT set it goes to Azure, as in DolphinBench;
otherwise the same request goes to OpenAI with OPENAI_API_KEY, or to an OpenAI-compatible router named by
MB_JUDGE_BASE_URL, MB_JUDGE_KEY_ENV and MB_JUDGE_MODEL_PREFIX (see mb_judge.py).
"""

from __future__ import annotations

import argparse
import copy
import json
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from itertools import zip_longest
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
MB_ROOT = HERE.parents[2]  # the repository: this file is src/benchmarks/dolphinbench/mb_run.py
IS_CHECKOUT = HERE.parents[1].name == "src" and (MB_ROOT / "pyproject.toml").is_file()
DATA = (MB_ROOT if IS_CHECKOUT else Path.cwd()) / "data" / "dolphinbench"
RELEASE = Path(os.environ.get("DOLPHINBENCH_ROOT", DATA / "release"))
RUNS = DATA / "runs"
REPO = "https://github.com/mem0ai/dolphinbench.git"
PINNED = "81cb6f8405b40a9e76089cef650806a80af06ea2"
# What the driver adds to DolphinBench's own requirements (mb_memory talks to Supermemory through the SDK)
DRIVER_REQUIREMENTS = ("supermemory==5.0.0",)
PERSONAS = ("morgan", "alex", "riley")
ADAPTER = "mb_harness:MemorybenchHarness"
ADAPTERS = {ADAPTER, "mb_hermes:HermesSupermemoryHarness"}

sys.path.insert(0, str(HERE))
from mb_judge import JUDGE_PRICES_PER_1M, judge_transport

# ---- setup ----

def setup(_args):
    if not (RELEASE / ".git").exists():
        RELEASE.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "clone", REPO, str(RELEASE)], check=True)
    subprocess.run(["git", "-C", str(RELEASE), "checkout", "--quiet", PINNED], check=True)
    venv = DATA / ".venv"
    if not venv.exists():
        subprocess.run(["uv", "venv", str(venv), "--python", "3.12"], check=True)
    subprocess.run(["uv", "pip", "install", "--python", str(venv / "bin/python"), "-r",
                    str(RELEASE / "requirements.txt"), *DRIVER_REQUIREMENTS], check=True)
    print(f"DolphinBench {PINNED[:8]} at {RELEASE}\nPython: {venv / 'bin/python'}")


# ---- run directories ----

def write_run(directory: Path, config: dict, name: str, output="output"):
    import yaml
    options = {**config, "run_name": name}
    adapter = options.pop("adapter", ADAPTER)
    if adapter not in ADAPTERS:
        raise SystemExit(f"Unknown adapter {adapter}; use one of {sorted(ADAPTERS)}")
    directory.mkdir(parents=True, exist_ok=True)
    run_yaml = directory / "run.yaml"
    run_yaml.write_text(yaml.safe_dump({
        "release": os.path.relpath(RELEASE.resolve(), directory.resolve()), "output": output,
        "adapter": adapter, "options": options}, sort_keys=False))
    # None when this is not a git checkout (a copied tree); the driver files' hashes are in the run's identity either way
    sha = subprocess.run(["git", "-C", str(MB_ROOT), "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip() if IS_CHECKOUT else None
    (directory / "provenance.json").write_text(json.dumps(
        {"memorybench_git_sha": sha or None, "dolphinbench_commit": PINNED, "judge_transport": judge_transport(),
         "created": time.strftime("%Y-%m-%dT%H:%M:%S%z")},
        indent=2))
    return run_yaml


def load_config(path):
    return json.loads(Path(path).read_text())


def official(stage, run_yaml, paid=False):
    """DolphinBench's own runner stage, unchanged (prepare, package, --sequential)."""
    return run_stage(runner_module(), stage, run_yaml, paid)


def _restore_state(runner, persona, item, source, snapshot, state):
    key = f"ingestion/{persona}/{item}"
    if not snapshot.exists():
        raise ValueError(f"No safe application checkpoint for {key}")
    before = runner.load_json(snapshot.read_bytes())
    if before.get("source") != source or before.get("item") != item or "state" not in before:
        raise ValueError(f"Mismatched application checkpoint for {key}")
    if before["state"] is None:
        state.unlink(missing_ok=True)
    else:
        runner.save(state, before["state"])


def _reconcile_history(controller, persona, item):
    """The durable snapshot may predate several captures, including the first in-flight marker."""
    from mb_harness import PERSONA_NAMES
    from mb_memory import PROFILE_SETUP_CONTENT

    key = f"ingestion/{persona}/{item}"
    adapter = controller.adapter
    if (controller.directory / "checkpoints" / f"{persona}.json").exists():
        raise ValueError(f"Refusing to change a frozen store for {key}")
    if adapter.provider == "none":
        return
    if adapter.provider != "supermemory":
        raise ValueError(f"Provider needs manual reconciliation for {key}")
    sessions = controller.release[persona]["sessions"]
    ids = [str(row["id"]).zfill(6) for row in sessions]
    start = ids.index(item)
    for uid in ids[:start]:
        if not controller._path("ingestion", persona, uid).is_file():
            raise ValueError(f"Missing saved reply for ingestion/{persona}/{uid}")
    docs = [f"{persona}-{uid}" for uid in ids]
    memory = adapter._memory(persona, writable=True, phase="ingestion")
    stored = set(memory.document_ids())
    # Profile buckets require a temporary document before the first capture. Only
    # roll back an interrupted setup, so the normal configuration step can retry.
    if start == 0 and stored and (adapter.memory_config.get("settings") or {}).get("profileBuckets"):
        setup = f"{memory.namespace}-setup"
        if stored == {setup} and not (adapter.state / f"configured-{persona}").exists():
            memory.wait_until_processed([setup])
            saved = memory.read_document(setup, length=len(PROFILE_SETUP_CONTENT) + 1)
            if (saved.get("id") != setup or saved.get("content") != PROFILE_SETUP_CONTENT
                    or saved.get("nextOffset") is not None):
                raise ValueError(f"Mismatched setup document for {key}")
            memory.delete_document(setup)
            if memory.document_ids():
                raise ValueError(f"Could not restore empty namespace for {key}")
            return
    if len(stored) < start or set(docs[:len(stored)]) != stored:
        raise ValueError(f"Unverified document history for {key}")
    suffix = docs[start:len(stored)]
    if not suffix:
        return
    # Never remove durable work or a document that belongs to another input.
    for uid in ids[start:len(stored)]:
        path = controller._path("ingestion", persona, uid)
        if path.exists() or path.with_suffix(".returned").exists():
            raise ValueError(f"Nonsequential saved reply for ingestion/{persona}/{uid}")
    memory.wait_until_processed(suffix)
    for index, doc in enumerate(suffix, start):
        spec = sessions[index]
        request = SimpleNamespace(narrative_time=spec["narrative_date"], message=spec["messages"][0].strip())
        prompt = adapter._capture_content(PERSONA_NAMES[persona], request, "")
        prefix = prompt + "\n\nAssistant: "
        saved = memory.read_document(doc, length=len(prefix))
        text = saved.get("content") or ""
        if (saved.get("id") != doc or saved.get("date") != request.narrative_time
                or not (text == prompt or text.startswith(prefix))):
            raise ValueError(f"Mismatched capture for ingestion/{persona}/{ids[index]}")
    for doc in reversed(suffix):
        memory.delete_document(doc)
    if set(memory.document_ids()) != set(docs[:start]):
        raise ValueError(f"Could not restore document history for {key}")


@contextmanager
def observe_runner(runner, directory, *, resume=False):
    """Observe official calls. Managed restarts can reconcile a matched, interrupted interaction."""
    sys.path.insert(0, str(HERE.parents[1]))
    import mb_harness
    from protocol.interactions import action, digest, recording
    execute, grade = runner.Runner._execute, runner.Runner._grade
    conversation = mb_harness.run_conversation
    ready = set()

    def restore_reply(controller, phase, persona, spec, path):
        """Run the release's original validators on a durable reply without calling the agent again."""
        from harness.adapter import InteractionRecord

        reply = InteractionRecord(**runner.load_json(path.with_suffix(".returned").read_bytes()))
        workspace = controller.directory / "apps" / persona / ("ingestion" if phase == "ingestion" else path.stem)
        replay = copy.copy(controller)
        replay.adapter = SimpleNamespace(run_interaction=lambda _: reply)
        replay._apps = lambda *_: {"env": {"DOLPHINBENCH_LOG_PATH": str(workspace / "calls.jsonl")}}
        with tempfile.TemporaryDirectory(dir=controller.directory, prefix=".replay-") as scratch:
            replay.directory = Path(scratch)
            value = execute(replay, phase, persona, spec)
        if path.exists():
            if runner.load_json(path.read_bytes()) != value:
                raise ValueError(f"Saved result differs from returned evidence for {phase}/{persona}/{path.stem}")
        else:
            runner.save(path, value)
        path.with_suffix(".inflight").unlink(missing_ok=True)
        return value

    def interaction(self, phase, persona, spec):
        item = str(spec["id"]).zfill(6 if phase == "ingestion" else 3)
        path = self._path(phase, persona, item)
        key = f"{persona}/{item}"
        managed = resume and isinstance(self.adapter, mb_harness.MemorybenchHarness)
        retry = (phase, key, digest(spec)) in interrupted
        marker = path.with_suffix(".inflight")
        returned = path.with_suffix(".returned").exists()
        if marker.exists() and runner.load_json(marker.read_bytes()) != {"source_sha256": runner.digest(spec)}:
            raise ValueError(f"Unmatched interruption for {phase}/{key}")
        if returned and not retry and (marker.exists() or not path.exists()):
            # A legacy reply can be validated but cannot retroactively prove an observed interaction.
            return restore_reply(self, phase, persona, spec, path)
        if path.exists() and not retry:
            return execute(self, phase, persona, spec)
        with action(phase, key, spec) as done:
            if returned and retry:
                return done(restore_reply(self, phase, persona, spec, path))
            if not managed:
                return done(execute(self, phase, persona, spec))
            snapshot = self.directory / "recovery" / f"{persona}.json"
            state = self.directory / "apps" / persona / "ingestion/state.json"
            source = runner.digest(spec)
            if marker.exists() or path.exists() or returned:
                if not retry:
                    raise ValueError(f"Unmatched interruption for {phase}/{key}")
                if path.exists():
                    raise ValueError(f"Missing returned evidence for {phase}/{key}")
                if phase == "ingestion":
                    _restore_state(runner, persona, item, source, snapshot, state)
            if phase == "ingestion" and persona not in ready:
                unresolved = path.with_suffix(".unresolved")
                try:
                    _reconcile_history(self, persona, item)
                except Exception:
                    runner.save(unresolved, {"source_sha256": source})
                    raise
                unresolved.unlink(missing_ok=True)
                ready.add(persona)
            if marker.exists():
                marker.unlink()
            if phase == "ingestion":
                runner.save(snapshot, {"source": source, "item": item,
                                       "state": runner.load_json(state.read_bytes()) if state.exists() else None})
            return done(execute(self, phase, persona, spec))

    def verdict(self, spec, evidence):
        row = evidence["row"]
        with action("grades", f"{row['persona']}/{row['test_id']}", [spec, evidence]) as done:
            return done(grade(self, spec, evidence))

    async def observed(model, system_messages, user_message, tools, execute_tool, max_turns, fill=None):
        async def invoke(name, arguments):
            with action("tool", name, arguments) as done:
                return done(await execute_tool(name, arguments))
        return await conversation(model, system_messages, user_message, tools, invoke, max_turns, fill)

    with recording(directory, "dolphinbench") as interrupted:
        try:
            runner.Runner._execute, runner.Runner._grade = interaction, verdict
            mb_harness.run_conversation = observed
            yield
        finally:
            runner.Runner._execute, runner.Runner._grade = execute, grade
            mb_harness.run_conversation = conversation


def run_stage(runner, stage, run_yaml, paid):
    command = [stage, "--config", str(run_yaml), *paid_flag(paid)]
    if stage not in {"ingest", "evaluate"}:
        return runner.main(command)
    with observe_runner(runner, run_yaml.parent, resume=os.environ.get("MEMORYBENCH_RESUME_INTERRUPTED") == "1"):
        return runner.main(command)


def paid_flag(confirmed):
    """DolphinBench's runner refuses paid stages without this flag; it is passed on only when the caller gave it."""
    return ["--confirm-paid-calls"] if confirmed else []


def runner_module():
    """DolphinBench's runner, imported from the pinned checkout with this driver importable."""
    for path in (str(HERE), str(RELEASE)):
        if path not in sys.path:
            sys.path.insert(0, path)
    os.chdir(RELEASE)
    from graders import llm_judge
    from harness import runner

    from mb_judge import openai_judge
    if judge_transport() != "azure":  # OpenAI itself, or the same request through a router (mb_judge)
        llm_judge._call_azure = openai_judge(llm_judge)
    return runner


def load_harness(run_yaml: Path, output: Path):
    """The run's adapter, constructed as DolphinBench's runner does (local-only, no model or memory calls)."""
    from importlib import import_module

    import yaml
    runner_module()
    config = yaml.safe_load(run_yaml.read_text())
    module, _, name = config["adapter"].partition(":")
    return getattr(import_module(module), name)(config["options"], output)


# ---- parallel stages (same evidence files as the official sequential loop) ----

def install_parallel(runner, workers, grade=True):
    def ingest(self):
        def one(persona):
            checkpoint = self.directory / "checkpoints" / f"{persona}.json"
            if checkpoint.exists():
                self.adapter.verify_checkpoint(persona, runner.load_json(checkpoint.read_bytes()))
                return
            sessions = self.release[persona]["sessions"]
            for index, spec in enumerate(sessions, 1):
                self._execute("ingestion", persona, spec)
                if index % 100 == 0 or index == len(sessions):
                    print(f"[{persona}] ingested {index}/{len(sessions)}", flush=True)
            runner.save(checkpoint, self.adapter.freeze(persona))
        with ThreadPoolExecutor(len(self.release)) as pool:
            list(pool.map(one, self.release))
        self._collect_cost("ingestion")

    def evaluate(self):
        for persona in self.release:
            path = self.directory / "checkpoints" / f"{persona}.json"
            if not path.exists():
                raise ValueError(f"Complete ingestion first: {persona}")
            self.adapter.verify_checkpoint(persona, runner.load_json(path.read_bytes()))
        self._saved_cost("ingestion")
        items = [(p, spec) for p in self.release for spec in self.release[p]["tests"]]
        done, failed = [0], []

        def one(item):
            persona, spec = item
            try:
                evidence = self._execute("tests", persona, spec)
                grade_path = self._path("grades", persona, str(spec["id"]).zfill(3))
                if grade and not grade_path.exists():
                    runner.save(grade_path, self._grade(spec, evidence))
            except Exception as error:  # one broken test must not cancel the others
                failed.append(f"{persona}/{spec['id']}")
                print(f"test {persona}/{spec['id']} failed: {type(error).__name__}: {error!r}"[:4000], flush=True)
                return
            done[0] += 1
            if done[0] % 25 == 0 or done[0] == len(items):
                print(f"tests {done[0]}/{len(items)}", flush=True)
        with ThreadPoolExecutor(workers) as pool:
            list(pool.map(one, items))
        if failed:
            raise ValueError(f"{len(failed)} tests failed ({', '.join(failed[:10])}); run reconcile, then evaluate again")
        self._collect_cost("tests")

    runner.Runner.ingest = ingest
    runner.Runner.evaluate = evaluate


def run_dir(name):
    for path in (RUNS / name, DATA / "pilots" / name):
        if (path / "run.yaml").exists():
            return path
    raise SystemExit(f"No prepared run or pilot named {name}; run prepare first")


def prepare(args):
    directory = RUNS / args.name
    if (directory / "run.yaml").exists():
        raise SystemExit(f"{directory} already exists; pick a new --name")
    run_yaml = write_run(directory, load_config(args.config), args.name)
    return official("prepare", run_yaml)


def saved_stage(args):
    directory = run_dir(args.run)
    if (directory / "pilot.json").exists():
        slice_release(runner_module(), json.loads((directory / "pilot.json").read_text()))
    return directory / "run.yaml"


def ingest(args):
    run_yaml = saved_stage(args)
    if args.sequential:
        return official("ingest", run_yaml, args.confirm_paid_calls)
    return parallel_stage("ingest", run_yaml, args)


def seal_run(directory):
    """Capture the rubric only after the agent has finished every test."""
    sys.path.insert(0, str(HERE.parents[1]))
    from protocol.composite_ledger import seal

    if subprocess.check_output(["git", "-C", str(RELEASE), "rev-parse", "HEAD"], text=True).strip() != PINNED:
        raise ValueError("DolphinBench checkout differs from the pinned release")
    runner = runner_module()
    # read_release already points at the pilot slice for pilot and retest runs.
    release = runner.read_release(RELEASE)
    cases = {p: {str(t["id"]).zfill(3): {"task": t["test"], "reference": t["grade"]}
                 for t in part["tests"]} for p, part in release.items()}
    runner.save(directory / "output" / "eval_cases.json", cases)
    seal(directory, "dolphinbench", PINNED)


def evaluate(args):
    run_yaml = saved_stage(args)
    result = (official("evaluate", run_yaml, args.confirm_paid_calls) if args.sequential
              else parallel_stage("evaluate", run_yaml, args))
    if not result:
        seal_run(run_yaml.parent)
    return result


def parallel_stage(stage, run_yaml, args):
    runner = runner_module()
    install_parallel(runner, args.workers)
    return run_stage(runner, stage, run_yaml, args.confirm_paid_calls)


def package(args):
    return official("package", run_dir(args.run) / "run.yaml")


# ---- pilot: measure real time and cost on a slice ----
# With --window, the release's fact sources pick which tests run, before anything starts. The agent and memory get the
# same requests as in a full run and never see facts or grading data.

def slice_release(runner, plan):
    """Makes DolphinBench's runner read only the plan's slice of the release (a pilot's pilot.json)."""
    full = runner.read_release

    def sliced(root):
        release = full(root)
        out = {}
        for persona in plan["personas"]:
            part = dict(release[persona])
            if plan["window"]:
                part["sessions"] = part["sessions"][:plan["window"]]
                kept = {spec["id"] for spec in part["sessions"]}
                facts = part["facts"]
                part["tests"] = [t for t in part["tests"] if t["load_bearing_facts"] and all(
                    set(facts[f]["source_session_ids"]) <= kept for f in t["load_bearing_facts"])]
            else:
                part["sessions"] = part["sessions"][:plan["sessions"]]
                part["tests"] = part["tests"][:plan["tests"]]
            out[persona] = part
        if "total_tests" in plan:
            # Select across personas in rounds. Leave ingestion and checkpoint
            # coverage alone, including personas without a test in this slice.
            remaining = plan["total_tests"]
            counts = dict.fromkeys(out, 0)
            for group in zip_longest(*(part["tests"] for part in out.values())):
                for persona, test in zip(out, group, strict=True):
                    if test is not None and remaining:
                        counts[persona] += 1
                        remaining -= 1
                if not remaining:
                    break
            for persona, count in counts.items():
                out[persona]["tests"] = out[persona]["tests"][:count]
        print(", ".join(f"{p}: {len(v['sessions'])} messages, {len(v['tests'])} tests" for p, v in out.items()),
              flush=True)
        return out
    runner.read_release = sliced


def pilot(args):
    directory = DATA / "pilots" / args.name
    personas = PERSONAS if args.persona == "all" else (args.persona,)
    plan = {"personas": list(personas), "window": args.window,
            "sessions": None if args.window else args.sessions,
            "tests": None if args.window else (args.tests or args.total_tests or 10)}
    if args.total_tests:
        plan["total_tests"] = args.total_tests
    if (directory / "run.yaml").exists():
        if json.loads((directory / "pilot.json").read_text()) != plan:
            raise SystemExit(f"{directory} exists with a different slice; pick a new --name")
        print(f"Resuming pilot {args.name}")
        run_yaml = directory / "run.yaml"
    else:
        run_yaml = write_run(directory, load_config(args.config), f"pilot-{args.name}")
        (directory / "pilot.json").write_text(json.dumps(plan))
    runner = runner_module()
    slice_release(runner, plan)
    install_parallel(runner, args.workers, grade=args.grade)
    stages = ("ingest", "evaluate") if (directory / "output" / "run.json").exists() else ("prepare", "ingest", "evaluate")
    for stage in stages:
        code = run_stage(runner, stage, run_yaml, args.confirm_paid_calls)
        if code:
            return code
    if args.grade:
        seal_run(directory)
    report(directory / "output", directory / "run.yaml", extrapolate=True)


# ---- retest: the same frozen memory, asked again under other recall settings ----
# What is in memory was decided by the source run's ingestion. A retest may change only how the agent reads it
# (memory.recall and memory.reference_date); the agent, the memory settings and the namespaces must be the source's.
RETEST_MAY_CHANGE = ("recall", "reference_date")


def retest_plan(plan, total_tests):
    """A retest can narrow a frozen pilot but must never expand it."""
    if total_tests is None or total_tests >= 600:
        return plan
    if plan is None:
        plan = {"personas": list(PERSONAS), "window": None, "sessions": None, "tests": None}
    return {**plan, "total_tests": min(plan.get("total_tests", total_tests), total_tests)}


def retest(args):
    import yaml
    source = run_dir(args.run)
    old = yaml.safe_load((source / "run.yaml").read_text())
    new = {**load_config(args.config), "run_name": old["options"]["run_name"]}
    adapter = new.pop("adapter", ADAPTER)

    def fixed(options):
        """The options with the parts a retest may change left out."""
        return {**options, "memory": {k: v for k, v in options["memory"].items() if k not in RETEST_MAY_CHANGE}}

    if adapter != old["adapter"] or fixed(new) != fixed(old["options"]):
        differing = sorted(k for k in set(new) | set(old["options"]) if fixed(new).get(k) != fixed(old["options"]).get(k))
        raise SystemExit(f"{args.config} differs from {args.run} outside memory.{'/'.join(RETEST_MAY_CHANGE)} "
                         f"(in: {', '.join(differing) or 'adapter'}); a retest only changes how memory is read")
    plan = json.loads((source / "pilot.json").read_text()) if (source / "pilot.json").exists() else None
    plan = retest_plan(plan, args.total_tests)
    for persona in (plan["personas"] if plan else PERSONAS):
        if not (source / "output" / "checkpoints" / f"{persona}.json").exists():
            raise SystemExit(f"{args.run} has not frozen {persona}'s memory yet")
    directory = source.parent / args.name
    output = directory / "output"
    run_yaml = directory / "run.yaml"
    if run_yaml.exists():
        record = directory / "retest.json"
        if not record.exists() or json.loads(record.read_text())["source"] != args.run:
            raise SystemExit(f"{directory} exists and is not a retest of {args.run}; pick a new --name")
        if yaml.safe_load(run_yaml.read_text())["options"] != new:
            raise SystemExit(f"{directory} was started with a different config; pick a new --name")
        saved = directory / "pilot.json"
        if (json.loads(saved.read_text()) if saved.exists() else None) != plan:
            raise SystemExit(f"{directory} was started with a different slice; pick a new --name")
        print(f"Resuming retest {args.name}")
    else:
        write_run(directory, {**load_config(args.config), "adapter": adapter}, old["options"]["run_name"])
        if plan:
            (directory / "pilot.json").write_text(json.dumps(plan))
        changed = {k: {"source": old["options"]["memory"].get(k), "retest": new["memory"].get(k)}
                   for k in RETEST_MAY_CHANGE if old["options"]["memory"].get(k) != new["memory"].get(k)}
        (directory / "retest.json").write_text(json.dumps({"source": args.run, "changed": changed}, indent=2))
    runner = runner_module()
    if plan:
        slice_release(runner, plan)
    install_parallel(runner, args.workers, grade=True)
    if not (output / "run.json").exists():
        code = runner.main(["prepare", "--config", str(run_yaml)])
        if code:
            return code
    # What the test stage reads from an ingestion: the frozen checkpoints and the ingestion cost. Copied whenever a
    # part is missing, so a retest interrupted during the copy picks it up again.
    for part in ("checkpoints", "costs/ingestion.json", "memorybench/checkpoints"):
        origin, target = source / "output" / part, output / part
        if target.exists():
            continue
        staging = target.with_name(target.name + ".copying")
        if staging.is_dir():
            shutil.rmtree(staging)
        staging.parent.mkdir(parents=True, exist_ok=True)
        if origin.is_dir():
            shutil.copytree(origin, staging)
        else:
            shutil.copy2(origin, staging)
        staging.rename(target)
    code = run_stage(runner, "evaluate", run_yaml, args.confirm_paid_calls)
    if code:
        return code
    seal_run(directory)
    grades = [json.loads(f.read_text()) for f in sorted((output / "grades").glob("*/*.json"))]
    print(f"retest of {args.run}: {passed_tests(grades)}/{len(grades)} passed; changed: "
          f"{json.loads((directory / 'retest.json').read_text())['changed']}")


def passed_tests(grades):
    """A test passes only if every one of its checks passed."""
    return sum(all(check["passed"] is True for check in grade["checks"]) for grade in grades)


# ---- reconcile ----

def reconcile(args):
    """DolphinBench refuses to resume past an interaction that was interrupted mid-flight. Its agent work is
    lost either way; a partial ingestion capture is deleted so the rerun stores the conversation exactly once."""
    directory = run_dir(args.run)
    output = directory / "output"
    markers = sorted(output.glob("*/*/*.inflight"))
    if not markers:
        print("Nothing to reconcile")
        return 0
    harness = load_harness(directory / "run.yaml", output)
    for marker in markers:
        phase, persona, item = marker.parent.parent.name, marker.parent.name, marker.stem
        if marker.with_suffix(".json").exists() or marker.with_suffix(".returned").exists():
            print(f"{phase}/{persona}/{item}: kept returned evidence for validation on resume")
            continue
        note = ""
        if hasattr(harness, "reconcile"):
            done = harness.reconcile(phase, persona, item)
            note = f" ({done})" if done else ""
        elif (phase == "ingestion" and harness.provider == "supermemory"
              and harness._memory(persona, writable=True, phase="ingestion").delete_document(f"{persona}-{item}")):
            note = " (deleted its partial capture)"
        marker.unlink()
        print(f"{phase}/{persona}/{item}: cleared, reruns on resume{note}")


# ---- Hermes agent image (mb_hermes) ----

def hermes_image(args):
    """Builds DolphinBench's Hermes agent image (reference.execution.build_agent_image --memory supermemory) from one
    commit of a Hermes checkout. It builds from a fresh clone, so only committed files go in, and records the Hermes
    and plugin commits under data/dolphinbench/hermes-images/ for the run identity."""
    import yaml
    source = Path(args.source).resolve()

    def git(*command):
        return subprocess.run(["git", "-C", str(source), *command], check=True, capture_output=True,
                              text=True).stdout.strip()
    commit = git("rev-parse", f"{args.ref}^{{commit}}")
    plugin = "plugins/memory/supermemory"
    left_out = git("status", "--porcelain", "--", plugin)
    with tempfile.TemporaryDirectory(prefix="mb-hermes-src-") as raw:
        clone = Path(raw) / "hermes"
        subprocess.run(["git", "clone", "--quiet", "--no-hardlinks", "--no-checkout", str(source), str(clone)],
                       check=True)
        subprocess.run(["git", "-C", str(clone), "checkout", "--quiet", commit], check=True)
        subprocess.run([sys.executable, "-m", "reference.execution.build_agent_image", "--source", str(clone),
                        "--memory", "supermemory", "--tag", args.tag], cwd=RELEASE, check=True)
    image = subprocess.run(["docker", "--context", "default", "image", "inspect", "--format", "{{.Id}}", args.tag],
                           check=True, capture_output=True, text=True).stdout.strip()
    record = DATA / "hermes-images" / f"{image.removeprefix('sha256:')}.json"
    if not record.exists():
        record.parent.mkdir(parents=True, exist_ok=True)
        record.write_text(json.dumps({
            "image": image, "tag": args.tag, "source": str(source), "ref": args.ref, "commit": commit,
            "subject": git("log", "-1", "--format=%s", commit),
            "plugin_commit": git("log", "-1", "--format=%H", commit, "--", plugin),
            "plugin_tree": git("rev-parse", f"{commit}:{plugin}"),
            "plugin_version": yaml.safe_load(git("show", f"{commit}:{plugin}/plugin.yaml")).get("version"),
            "memory": "supermemory", "dolphinbench_commit": PINNED,
            "built": time.strftime("%Y-%m-%dT%H:%M:%S%z")}, indent=2))
    if left_out:
        print(f"Note: uncommitted changes in {plugin} were left out:\n{left_out}")
    print(f"Hermes {commit[:10]} (plugin {json.loads(record.read_text())['plugin_commit'][:10]})\n"
          f"export DOLPHINBENCH_AGENT_IMAGE={image}")


# ---- status / estimate ----

def report(output: Path, run_yaml: Path, extrapolate=False):
    harness = load_harness(run_yaml, output)
    max_turns = harness.max_turns
    manifest = json.loads((RELEASE / "manifest.json").read_text())["sources"]
    largest = max(s["sessions"] for s in manifest.values())
    workers = 8
    for phase, full_count in (("ingestion", sum(s["sessions"] for s in manifest.values())), ("tests", 600)):
        rows = [json.loads(p.read_text())["row"] for p in sorted((output / phase).glob("*/*.json"))]
        if not rows:
            print(f"{phase}: nothing completed yet")
            continue
        durations = [r["duration_ms"] / 1000 for r in rows]
        mean = statistics.mean(durations)
        records = list(harness.ledger.records(phase))
        try:
            agent_usd = harness.total_cost_usd(phase) - harness.memory_cost(phase)
        except ValueError as error:
            agent_usd = None
            print(f"{phase}: {error}")
        print(f"{phase}: {len(rows)} done, {mean:.1f}s mean, {statistics.median(durations):.1f}s median"
              + (f", agent ${agent_usd:.4f} (${agent_usd / len(rows):.5f} each)" if agent_usd is not None else ""))

        from harness.submission import token_counts
        usages = [token_counts(r["usage"]) for r in records if r["t"] == "agent"]
        calls = [sum(1 for m in r["messages"] if m["role"] == "assistant") for r in rows]
        prompt = [u["input_tokens"] + u["cache_read_input_tokens"] + u["cache_creation_input_tokens"] for u in usages]
        cached = sum(u["cache_read_input_tokens"] for u in usages)
        reasoning = [u["reasoning_tokens"] for u in usages]
        print(f"  model calls/interaction {statistics.mean(calls):.1f} (max {max(calls)}, "
              f"{sum(c >= max_turns for c in calls)} hit the {max_turns} limit); prompt tokens/call "
              f"{statistics.mean(prompt):.0f}, cached {cached / max(sum(prompt), 1):.0%}; reasoning tokens/call "
              f"{statistics.mean(reasoning):.0f}")
        tools = {}
        for r in rows:
            for m in r["messages"]:
                for call in m.get("tool_calls") or []:
                    name = call["name"]
                    if name == "tool_call" and isinstance((call.get("arguments") or {}).get("name"), str):
                        name = call["arguments"]["name"].removeprefix("mcp__dolphinbench_apps__")  # Hermes' deferred tools
                    tools[name] = tools.get(name, 0) + 1
        if tools:
            print("  tool calls: " + ", ".join(f"{k} {v}" for k, v in sorted(tools.items(), key=lambda kv: -kv[1])))
        recalls = [r for r in records if r["t"] == "recall"]
        if recalls:
            quarter = max(len(recalls) // 4, 1)
            memories = [r["memories"] for r in recalls if "memories" in r]  # mb_hermes: the plugin doesn't mark them
            print(f"  recall: {sum(r['results'] > 0 for r in recalls) / len(recalls):.0%} returned results, "
                  f"{statistics.mean(r['results'] for r in recalls):.1f} results"
                  + (f" ({statistics.mean(memories):.1f} memories)" if memories else "") + ", "
                  f"profile items first/last quarter {statistics.mean(r['profile_items'] for r in recalls[:quarter]):.0f}"
                  f"/{statistics.mean(r['profile_items'] for r in recalls[-quarter:]):.0f}, "
                  f"{statistics.mean(r['chars'] for r in recalls):.0f} chars")
        memory_errors = [r for r in records if r["t"] == "memory_error"]
        tool_errors = [r for r in records if r["t"] == "tool_error"]
        print(f"  memory outages: {len(memory_errors)}; tool errors shown to the agent: {len(tool_errors)}"
              + (" (" + ", ".join(sorted({e['tool'] for e in tool_errors})) + ")" if tool_errors else ""))
        failures = [r for r in records if r["t"] == "memory_failure"]
        if failures:
            kinds = {}
            for r in failures:
                kinds[r["where"]] = kinds.get(r["where"], 0) + 1
            print(f"  memory failures seen by the agent's plugin: {len(failures)} ("
                  + ", ".join(f"{k} {v}" for k, v in sorted(kinds.items())) + ")")
        for kind, label in (("usage_mismatch", "sessions whose state.db call count differs from the trace"),
                            ("receipt_mismatch", "captures where the seed receipt and the proxy disagree")):
            if any(r["t"] == kind for r in records):
                print(f"  {label}: {sum(r['t'] == kind for r in records)}")
        aux = [r for r in records if r["t"] == "agent_aux"]
        if aux:
            print(f"  auxiliary model calls (in cost, not in traces): {sum(r['calls'] for r in aux)} ("
                  + ", ".join(sorted({r['task'] for r in aux})) + ")")
        denied = [r for r in records if r["t"] == "proxy_denied"]
        if denied:
            print(f"  memory requests refused by the proxy: {len(denied)} ("
                  + ", ".join(sorted({f"{r['method']} {r['path']}" for r in denied})[:5]) + ")")
        # mb_harness lists failed HTTP attempts; mb_hermes lists every Hermes attempt with driver_ok
        retries = sum(sum(1 for a in json.loads(p.read_text()).get("attempts") or [] if a.get("driver_ok") is not True)
                      for p in (output / phase).glob("*/*.json"))
        if retries:
            print(f"  model call retries: {retries}")
        if hasattr(harness, "retry_summary"):
            reasons = harness.retry_summary(phase)
            print(f"  automatic interaction retries: {sum(reasons.values())}"
                  + (" (" + ", ".join(f"{k} {v}" for k, v in sorted(reasons.items())) + ")" if reasons else ""))
        rollbacks = [r for r in records if r["t"] == "rollback"]
        if rollbacks:
            print(f"  rolled-back attempts: {len(rollbacks)} ({sum(len(r.get('doc_ids') or []) for r in rollbacks)} "
                  "documents deleted)")
        if extrapolate:
            wall = mean * (largest if phase == "ingestion" else full_count / workers) / 3600
            how = "personas in parallel" if phase == "ingestion" else f"{workers} workers"
            extra = f", agent ~${agent_usd / len(rows) * full_count:.2f}" if agent_usd is not None else ""
            print(f"  full {phase} ({full_count}): ~{wall:.1f}h with {how}{extra}")
    inflight = list(output.glob("*/*/*.inflight"))
    if inflight:
        print(f"in flight: {len(inflight)} (if nothing is running, these were interrupted: run reconcile before resuming)")
    for checkpoint in sorted((output / "checkpoints").glob("*.json")):
        c = json.loads(checkpoint.read_text())
        print(f"frozen {c['persona']}: {c.get('documents')} documents, {c.get('memories')} memories")
    grades = [json.loads(p.read_text()) for p in sorted((output / "grades").glob("*/*.json"))]
    if grades:
        passed = passed_tests(grades)
        judged = [m.get("usage") or {} for g in grades for c in g["checks"] for m in c.get("messages") or []
                  if m.get("role") == "assistant"]
        judge_usd = sum(((u.get("prompt_tokens", 0) - ((u.get("prompt_tokens_details") or {}).get("cached_tokens") or 0))
                         * JUDGE_PRICES_PER_1M["input"]
                         + ((u.get("prompt_tokens_details") or {}).get("cached_tokens") or 0) * JUDGE_PRICES_PER_1M["cached_input"]
                         + u.get("completion_tokens", 0) * JUDGE_PRICES_PER_1M["output"]) / 1e6 for u in judged)
        print(f"graded: {passed}/{len(grades)} passed ({passed / len(grades):.1%}); judge {len(judged)} calls, "
              f"${judge_usd:.4f} (${judge_usd / len(grades):.4f}/test"
              + (f", full 600 ~${judge_usd / len(grades) * 600:.2f})" if extrapolate else ")"))


def status(args):
    directory = run_dir(args.run)
    report(directory / "output", directory / "run.yaml")


def estimate(args):
    """Back-of-envelope numbers from the release; replace with pilot measurements before committing."""
    config = load_config(args.config)
    manifest = json.loads((RELEASE / "manifest.json").read_text())["sources"]
    sessions = sum(s["sessions"] for s in manifest.values())
    user_tokens = sum(s["user_message_tokens"] for s in manifest.values())
    largest = max(s["sessions"] for s in manifest.values())
    reply_tokens = args.reply_tokens * sessions
    capture = (config.get("memory") or {}).get("capture", "conversation")
    stored = user_tokens + (reply_tokens if capture == "conversation" else 0)
    provider = (config.get("memory") or {}).get("provider", "none")
    settings = (config.get("memory") or {}).get("settings") or {}
    from mb_memory import SUPERMEMORY_PRICES as P
    memory_usd = 0.0
    if provider == "supermemory":
        searches = sessions * 2 + 600 * args.searches_per_test
        operations = sessions if settings.get("dreaming") == "instant" else 0
        memory_usd = (stored / 1000 * P["memory_per_1k_tokens"] + searches / 1000 * P["search_per_1k_queries"]
                      + operations / 1000 * P["operation_per_1k"])
    prices = (config.get("agent") or {}).get("prices_per_1m") or {}
    agent_usd = None
    if all(prices.get(k) is not None for k in ("input", "cached_input", "output")):
        per_turn_in, per_turn_cached = args.input_tokens * 0.25, args.input_tokens * 0.75
        ingestion_agent = sessions * (per_turn_in * prices["input"] + per_turn_cached * prices["cached_input"]
                                      + args.output_tokens * prices["output"]) / 1e6
        tests_agent = 600 * args.test_steps * (per_turn_in * prices["input"] + per_turn_cached * prices["cached_input"]
                                               + args.output_tokens * prices["output"]) / 1e6
        agent_usd = ingestion_agent + tests_agent
    print(f"History: {sessions} messages ({user_tokens:,} user tokens), 600 tests")
    if provider == "supermemory":
        print(f"Stored in memory: ~{stored:,} tokens ({capture}) -> memory processing ~${memory_usd:.2f}")
    else:
        print("Memory: none")
    print("Agent: " + (f"~${agent_usd:.2f}" if agent_usd is not None else "set agent.prices_per_1m to estimate"))
    for seconds in (6, 12, 20):
        print(f"  at {seconds}s per ingestion turn: {sessions * seconds / 3600:.0f}h sequential, "
              f"{largest * seconds / 3600:.0f}h with personas in parallel")
    print(f"  tests at ~50s each: {600 * 50 / 3600:.1f}h sequential, {600 * 50 / 3600 / args.workers:.1f}h "
          f"with {args.workers} workers")
    print(f"Grading: gpt-5.6-sol (medium) on {judge_transport()}, one call per semantic check (~1-3 per test)")


def positive(value):
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("expected a positive count")
    return number


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="stage", required=True)
    sub.add_parser("setup")
    p = sub.add_parser("prepare")
    p.add_argument("config")
    p.add_argument("--name", required=True)
    p = sub.add_parser("estimate")
    p.add_argument("config")
    p.add_argument("--reply-tokens", type=int, default=190, help="mean agent reply (published Hermes runs: ~190)")
    p.add_argument("--input-tokens", type=int, default=9000, help="prompt tokens per model call")
    p.add_argument("--output-tokens", type=int, default=800, help="output incl. reasoning per model call")
    p.add_argument("--test-steps", type=int, default=5, help="model calls per test")
    p.add_argument("--searches-per-test", type=int, default=5)
    p.add_argument("--workers", type=int, default=8)
    for stage in ("ingest", "evaluate"):
        p = sub.add_parser(stage)
        p.add_argument("run")
        p.add_argument("--confirm-paid-calls", action="store_true")
        p.add_argument("--sequential", action="store_true", help="DolphinBench's own one-at-a-time loop")
        p.add_argument("--workers", type=int, default=8, help="parallel tests (ingestion runs one thread per persona)")
    p = sub.add_parser("retest")
    p.add_argument("--total-tests", type=positive, help="maximum number of tests across all source personas")
    p.add_argument("run")
    p.add_argument("config")
    p.add_argument("--name", required=True)
    p.add_argument("--workers", type=int, default=8)
    p.add_argument("--confirm-paid-calls", action="store_true")
    for stage in ("package", "status", "reconcile"):
        p = sub.add_parser(stage)
        p.add_argument("run")
    p = sub.add_parser("hermes-image")
    p.add_argument("--source", required=True, help="Hermes git checkout")
    p.add_argument("--ref", default="HEAD", help="commit, branch or tag to build (committed files only)")
    p.add_argument("--tag", default="memorybench-hermes-supermemory:local")
    p = sub.add_parser("pilot")
    p.add_argument("config")
    p.add_argument("--name", required=True)
    p.add_argument("--persona", choices=(*PERSONAS, "all"), default="morgan")
    p.add_argument("--sessions", type=positive, default=100)
    p.add_argument("--tests", type=positive, help="tests per persona (default 10 without --total-tests)")
    p.add_argument("--total-tests", type=positive, help="maximum number of tests across all selected personas")
    p.add_argument("--window", type=positive, help="first N messages per persona, and only tests answerable from them")
    p.add_argument("--workers", type=int, default=4)
    p.add_argument("--grade", action="store_true", help="also grade (needs a key for the judge; see the README)")
    p.add_argument("--confirm-paid-calls", action="store_true")
    args = parser.parse_args(argv)
    if args.stage != "setup" and not (RELEASE / "manifest.json").exists():
        raise SystemExit(f"DolphinBench not found at {RELEASE}; run setup first")
    return {"setup": setup, "prepare": prepare, "estimate": estimate, "pilot": pilot, "ingest": ingest,
            "evaluate": evaluate, "retest": retest, "package": package, "status": status, "reconcile": reconcile,
            "hermes-image": hermes_image}[args.stage](args)


if __name__ == "__main__":
    raise SystemExit(main())
