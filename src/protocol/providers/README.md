# Connect a memory provider

Use the built-in [Supermemory client](supermemory.py) for REST or [lexical](lexical.py) for an example that needs no memory service. The CLI selects the provider from `--provider` or `[run].memory_provider`. The default is `supermemory`.

## Register a provider

Implement the six methods in [MemoryProvider](__init__.py). Install your distribution in the same environment as MemoryBench and register one factory in its `pyproject.toml`.

```toml
[project.entry-points."memorybench.providers"]
acme = "acme_memory:make_provider"
```

```python
from protocol.providers import ProviderContext

def make_provider(ctx: ProviderContext):
    return Client(ctx.transport, ctx.config["base_url"], ctx.secret("ACME_API_KEY"))
```

Use a matching `[acme]` section for non-secret settings. A factory receives only that section, the store path, the transport and an environment lookup. Never store tokens in config, URLs, documents or response metadata. Only install trusted packages.

## Preserve the evidence

- Send requests through `ctx.transport.request` or `ctx.transport.run` for a local implementation. Return its `CallResult`. Set `kind` to the registered name, pass through the pipeline’s tags and use URLs under the provider’s `base_url`. Use the standard authorization header. The ledger redacts credentials.
- Keep the namespace in every operation. `add_document` records `ingest.add` with the supplied id, date, content and metadata. Return a stable id. Handle retries of that id without duplicating documents.
- `get_document` and `list_documents` return id and system status. Include `system.status`, `system.dreamingStatus` and the available memory count. Lists include `documents` and `pagination.nextCursor`. Set `synchronous = True` if documents are ready immediately. Use `ingest.status`, `ingest.list` and `ingest.delete` for status, listing and recovery.
- `search` returns a ranked `results` list with `memory` or `chunk` text and metadata. `profile` returns the available static and dynamic entries. Use the matching purpose on each call. Neither method may write to a frozen namespace.
- Reopen persistent state from `ctx.store_dir` when resuming. The directory can belong to another run if the user requested a frozen store. Each call must be safe under configured concurrency.

Run `memorybench run -c acme.toml --provider acme --limit 1 -r acme-smoke`, then `memorybench verify`, `memorybench audit` and `memorybench export-envelope` on the run directory. Compare the exported provider id, case count, context and verdict with the ledger. Test cold recovery before increasing scope.

## Read the envelope

The four versioned entries in `bricks` describe the task set, memory target, agent harness and grader. Changing the memory provider at the benchmark’s supported seam is allowed. Protocol changes produce `origin: modded` and a per-field diff. A saved store or answer set is named in `stage_refs`.

Read the metric named by `scoreboard.primary_metric`. Keep the reported macro average when applicable. A null pass count means the metric has no binary interpretation. A null cost means no authoritative dollar total was recorded. A case file contains the attempt, reference, verdict and raw evidence, which can include private prompts. Share it only with authorized recipients.
