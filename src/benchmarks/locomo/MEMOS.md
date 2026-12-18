# MemOS Cloud on LoCoMo

The Python protocol runner supports MemOS Cloud through `locomo-memos.toml`.
It uses the existing LoCoMo reader template, final-answer extraction, pinned
Mem0 judge function and aggregation. The preset requests `gpt-4.1-mini` for both
the reader and judge; this differs from the Supermemory preset's Sonnet reader
and GPT-4o-mini judge. Model choices and gateway routes are recorded in the run.

## Run

Install MemoryBench as described in the [root guide](../../../README.md).
Set `MEMOS_API_KEY` and `OPENAI_API_KEY` in the process environment; credentials
are not written to the configuration or ledger. To use an OpenAI-compatible
gateway, copy the TOML preset and change `[providers.openai].base_url` and
`api_key_env` to your gateway and the name of its environment variable.

```bash
# A fresh run ID isolates the memory users from previous evaluations.
memorybench run -b locomo --preset locomo-memos -r memos-locomo-smoke --limit 3
memorybench run -b locomo --preset locomo-memos -r memos-locomo-full

memorybench verify data/protocol/runs/memos-locomo-full
memorybench audit data/protocol/runs/memos-locomo-full
memorybench report data/protocol/runs/memos-locomo-full
```

Repeat a run with the same ID and unchanged settings to resume its saved stages.
Use another ID for a fresh run or a configuration change. A limited run is only
a smoke check; the full result covers all 1,540 category 1–4 questions.

## Backend behavior

- Each conversation has its own run-specific MemOS `user_id`. Each native
  LoCoMo session document is sent unchanged as one `user` message, with its
  historical date in `chat_time` and date/position metadata in `info`.
  The original speaker names and shared-photo captions remain in the document.
- `conversation_id` combines the isolated user and document ID. `allow_public`
  is false. Supermemory's `supportingContext`, dreaming settings and custom
  reference-date header are not sent to MemOS.
- Sessions are submitted asynchronously in chronological order. The runner
  polls the documented `/get/status` endpoint and freezes only after every task
  reports `completed`. A failed task stops the run; it is not scored or silently
  re-ingested. HTTP and provider-response retries remain recorded and bounded.
- Search sends the original question, a shared recall limit of 20, fact and
  preference memory views, and relativity 0. Returned text is normalized for the
  shared context formatter without model rewriting or reranking. A returned
  `conversation_id` links a result to its original session metadata; returned
  historical metadata is also retained. Service creation timestamps are not
  presented as session dates.
- `delete_namespace(user_id)` calls `/delete/memory` only for that isolated
  evaluation user. Normal runs retain their memories for inspection and reuse.

All raw MemOS requests and responses are recorded with `kind=memos` in the
hash-chained ledger. Verification checks the original message content, user
isolation, actual completed-task responses before freeze, and question/model
calls. The HTML report identifies MemOS and shows its actual API response.
The service build and internal memory models are marked undisclosed because
these API responses do not identify them.

Validation on 2026-12-18 covered an isolated write/status/search/delete check
and a one-session, three-question LoCoMo smoke run. The latter passed the native
verifier, prompt audit and HTML report generation; it is a partial check rather
than a full benchmark result.

This integration is currently validated for the local Python LoCoMo runner;
the Cloudflare launcher and the separate V2/DolphinBench drivers still select
their existing Supermemory backends.

API references: [add message](https://memos.memtensor.com/docs/en/api_docs/core/add_message/),
[task status](https://memos.memtensor.com/docs/en/api_docs/message/get_status/),
[search memory](https://memos.memtensor.com/docs/en/api_docs/core/search_memory/).
