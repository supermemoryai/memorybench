# Source Structure

```
src/
├── benchmarks/      # One folder per benchmark (LoCoMo, LongMemEval, ConvoMem, BEAM, ATM-Bench, DolphinBench)
├── protocol/        # What a run under a benchmark's own protocol uses: ledger, model clients, pinned files, verify
├── providers/       # Memory provider integrations (Supermemory, Mem0, Zep)
├── judges/          # LLM-as-judge implementations (OpenAI, Anthropic, Google)
├── orchestrator/    # The one pipeline: execution, checkpointing, run settings (protocol.ts, settings.ts)
│   └── phases/      # Individual phase runners (ingest, indexing, search, answer, evaluate, report)
├── prompts/         # Default judge prompts by question type
├── types/           # TypeScript interfaces
├── cli/             # CLI commands
├── server/          # Web UI server
└── utils/           # Config, logging, model utilities
```

## Key Files

| File | Purpose |
|------|---------|
| `types/provider.ts` | Provider interface |
| `types/benchmark.ts` | Benchmark interface |
| `types/protocol.ts` | A benchmark under its authors' protocol: units, questions, hooks, traces |
| `orchestrator/protocol.ts` | What a run under a protocol carries across the phases (settings, ledger, plan, traces) |
| `orchestrator/settings.ts` | Run settings files and presets (`--preset`, `--config`) |
| `protocol/files.ts` | Where a run directory keeps its record files, and how to read them |
| `types/judge.ts` | Judge interface |
| `types/unified.ts` | Shared data types (UnifiedSession, UnifiedQuestion) |
| `types/prompts.ts` | Prompt type definitions |
| `utils/models.ts` | Model configurations and aliases |
| `utils/config.ts` | Environment config loading |
| `prompts/defaults.ts` | Default judge prompts |
