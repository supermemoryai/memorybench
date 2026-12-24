"""Checkpoint the pinned V2 evaluator between ingestion, retrieval, reading and scoring."""

import asyncio
import json
import uuid
from pathlib import Path

from cloud_memory import CloudMemory
from evaluation import harness

from protocol.interactions import action


def save(path, value):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False))
    tmp.replace(path)


def read(path):
    return json.loads(path.read_text())


def write_rows(path, rows):
    tmp = path.with_suffix(".jsonl.tmp")
    with tmp.open("w") as dest:
        for row in rows:
            dest.write(json.dumps(row, ensure_ascii=False) + "\n")
    tmp.replace(path)


def prepare(index, question):
    text, image = harness.get_question_components(question["question"])
    qtype = question["question_type"]
    evaluator = harness.eval_name(question["eval_function"])
    if evaluator == "llm_abstention_checker" and "-abs" not in qtype:
        raise ValueError(f"Invalid abstention question {question['id']}")
    return {
        "index": index, "stream_index": index, "question_item": question,
        "question_id": question["id"], "query_invocation_id": uuid.uuid4().hex,
        "question_type": qtype, "category": harness.category_from_question_type(qtype),
        "eval_function": question["eval_function"], "eval_name": evaluator,
        "question_text": text, "question_image": image, "answer_gold": question["answer"],
    }


def restore_legacy(output, state, ids, stacks):
    """The previous runner wrote all prompts before reading, then one verdict per line."""
    prompts = output / "prompt_rows.jsonl"
    results = output / "per_question.jsonl"
    for path, kind in ((prompts, "prompt"), (results, "result")):
        if not path.exists():
            continue
        with path.open() as source:
            for index, line in enumerate(source):
                row = json.loads(line)
                qid = row["question_id"]
                if index >= len(ids) or ids[index] != qid or row["haystack_ids"] != stacks[qid]:
                    raise RuntimeError(f"Unexpected saved V2 {kind} for {qid}")
                if kind == "prompt":
                    if not (state / f"prompt-{index}.json").exists():
                        save(state / f"prompt-{index}.json", row)
                elif (row.get("response_raw") or "").strip():
                    prompt = read(state / f"prompt-{index}.json")
                    if row["prompt_messages"] != prompt["prompt_messages"] or not isinstance(row["score_bool"], bool):
                        raise RuntimeError(f"Inconsistent V2 result for {qid}")
                    if not (state / f"result-{index}.json").exists():
                        save(state / f"result-{index}.json", row)
    if any(not (state / f"prompt-{i}.json").exists() for i in range(len(ids))):
        raise RuntimeError("Incomplete V2 prompt export")


def open_history(path, params, history, trajectories):
    restoring = path.exists()
    if not restoring:
        prefix = params.get("namespace_prefix")
        ns = f"{prefix}_{path.stem.removeprefix('history-')}" if prefix else "lme-v2-" + uuid.uuid4().hex
        save(path, {"namespace": ns, "ready": 0, "documents": 0})
    progress = read(path)
    if not 0 <= progress["ready"] <= len(history) or progress["documents"] < progress["ready"]:
        raise RuntimeError(f"Inconsistent history checkpoint {path.name}")
    # A named namespace can outlive a checkpoint that predates creation of the history file.
    memory = CloudMemory({**params, "namespace": progress["namespace"],
                          "restoring": restoring or bool(params.get("namespace_prefix"))})
    memory.documents = progress["documents"]
    for tid in history[progress["ready"]:]:
        with action("ingest", tid, trajectories[tid]) as done:
            memory.insert(trajectories[tid])
            done(memory.documents)
        progress["ready"] += 1
        progress["documents"] = memory.documents
        save(path, progress)
    return memory


def build_prompts(args, state, questions, stacks, params, shared):
    # Load only histories whose prompts have not been saved. A reader or judge
    # retry never needs to parse the 1.2 GB trajectory archive.
    needed = {tid for i, q in enumerate(questions) if not (state / f"prompt-{i}.json").exists()
              for tid in stacks[q["id"]]}
    trajectories = {}
    if needed:
        with Path(args.trajectories_path).open("rb") as source:
            for line in source:
                trajectory = json.loads(line)
                tid = trajectory["id"]
                if tid in needed:
                    trajectories[tid] = trajectory
                    needed.remove(tid)
                    if not needed:
                        break
        if needed:
            raise ValueError(f"Missing trajectories: {sorted(needed)}")
    memory = None
    for index, question in enumerate(questions):
        path = state / f"prompt-{index}.json"
        history = stacks[question["id"]]
        if path.exists():
            prompt = read(path)
            if (prompt["question_id"] != question["id"] or prompt["haystack_ids"] != history
                    or prompt["answer_gold"] != question["answer"] or prompt["eval_function"] != question["eval_function"]):
                raise RuntimeError(f"Inconsistent prompt for {question['id']}")
            continue
        if memory is None or not shared:
            key = "shared" if shared else index
            memory = open_history(state / f"history-{key}.json", params, history, trajectories)
        with action("retrieve", question["id"], history) as done:
            row = harness.build_prompt_row(
                prepare(index, question), haystack_ids=history, memory=memory,
                system_prompt=harness.get_system_prompt(args.domain),
                memory_context_max_tokens=args.memory_context_max_tokens,
            )
            done(row["prompt_messages"])
        save(path, row)


async def answer_missing(args, state, ids):
    pending = [i for i in range(len(ids)) if not (state / f"result-{i}.json").exists()
               and not (state / f"answer-{i}.json").exists()]
    if not pending:
        return
    client = harness.create_async_client(args.base_url, args.api_key_env, args.api_key_file)
    limit = asyncio.Semaphore(args.reader_max_concurrent_requests)

    async def answer(index):
        async with limit:
            prompt = read(state / f"prompt-{index}.json")
            # One retry for an empty response. Never retry a nonempty answer
            # based on its content, grade or whether the model abstained.
            for attempt in range(2):
                try:
                    with action("reader", ids[index], prompt["messages"]) as done:
                        raw, usage = await harness.call_reader_model_async(client, args, prompt["messages"])
                        done(raw)
                except RuntimeError as exc:
                    if str(exc) != "Model returned empty text":
                        raise
                    raw = ""
                if raw.strip():
                    break
                if attempt:
                    raise RuntimeError(f"Empty reader response for {ids[index]}")
            parsed = harness.extract_boxed_answer(raw)
            save(state / f"answer-{index}.json", {
                "question_id": ids[index], "response_raw": raw, "response_parsed_boxed": parsed,
                "is_unknown": harness.is_unknown(parsed), "usage": usage,
            })

    try:
        # Finish and persist other in-flight calls even if a single provider request fails.
        outcomes = await asyncio.gather(*(answer(i) for i in pending), return_exceptions=True)
    finally:
        await client.close()
    failures = [(ids[i], exc) for i, exc in zip(pending, outcomes, strict=True) if isinstance(exc, BaseException)]
    if failures:
        qid, error = failures[0]
        raise RuntimeError(f"{len(failures)} reader request(s) failed, first {qid}: {error}. Resume with --allow-existing.") from error


def score(args, state, ids):
    config = harness.make_eval_config(args)
    for index, qid in enumerate(ids):
        path = state / f"result-{index}.json"
        if path.exists():
            record = read(path)
        else:
            prompt = read(state / f"prompt-{index}.json")
            answer = read(state / f"answer-{index}.json")
            if answer["question_id"] != qid or not answer["response_raw"].strip():
                raise RuntimeError(f"Invalid saved answer for {qid}")
            row = {**prompt, **answer}
            with action("grade", qid, [row["response_raw"], row["answer_gold"]]) as done:
                correct, _, _ = harness.score_prediction(row, config)
                done([row["response_raw"], correct])
            # Match the upstream per_question.jsonl schema, excluding raw image bytes.
            record = {k: v for k, v in row.items()
                      if k not in ("question_item", "query_invocation_id", "messages", "eval_name")}
            record.update(score_bool=correct, score=float(correct), timestamp_utc=harness.utc_now_iso())
            save(path, record)
        if (record["question_id"] != qid or not record["response_raw"].strip()
                or not isinstance(record["score_bool"], bool) or record["score"] != float(record["score_bool"])):
            raise RuntimeError(f"Invalid saved verdict for {qid}")
        yield record


def metrics(rows, shared):
    # The upstream aggregator computes all scores. Its CLI adds usage and timing fields.
    result = harness.aggregate_metrics(rows)
    n = len(rows)
    tokens = {k: sum(row["usage"][k] for row in rows) for k in ("prompt_tokens", "completion_tokens")}
    tokens["total_tokens"] = sum(tokens.values())
    result["tokens"] = {**tokens, **{"avg_" + k: v / n for k, v in tokens.items()}}
    result["memory_context"] = {
        "avg_original_tokens": sum(r["memory_context_original_token_count"] for r in rows) / n,
        "avg_final_tokens": sum(r["memory_context_token_count"] for r in rows) / n,
        "num_truncated_sequences": sum(r["memory_context_was_truncated"] for r in rows),
    }
    for field in ("memory_query", "memory_post_query"):
        durations = [r[field + "_duration_seconds"] for r in rows]
        times = sorted(durations)
        result[field] = {"avg_seconds": sum(durations) / n, "p50_seconds": times[n // 2],
                         "p95_seconds": times[int(n * 0.95)], "max_seconds": times[-1],
                         "total_seconds": sum(durations)}
    result.update(completed_at_utc=harness.utc_now_iso(), shared_haystack=shared)
    if shared:
        result["shared_haystack_ids"] = rows[0]["haystack_ids"]
    return result
