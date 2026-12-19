# pi-context-engine

Semantic code context for [pi](https://pi.dev). Your agent searches an index
instead of re-reading files.

It is a native TypeScript port of
[code-context-engine](https://github.com/elara-labs/code-context-engine) (MIT).
Everything runs locally: no cloud, no Python, no API keys.

```bash
pi install npm:pi-context-engine
```

Then index a project once and every later question hits the index:

```
/context-index
```

## Why this exists

Input tokens dominate an AI coding bill. Re-reading whole files to answer "where
is the retry logic" wastes most of them.

This package indexes your code into semantic chunks and serves only the relevant
ones. On this package's own source (46 files, 593 chunks) a real run measured:

| Metric | Result |
|---|---|
| Baseline (whole files) | 49,698 tokens |
| Served (retrieved chunks) | 1,252 tokens |
| Savings | **97%** |
| Warm query latency | ~11 ms |

Numbers come from `npm run smoke:real-world`, which re-indexes this repo and
runs fixed queries. Run it yourself; nothing is cherry-picked.

## What you get

Six tools the agent can call directly, four more it reaches from codemode
scripts, plus seven slash commands.

**Search**
- **`context_search`**: hybrid vector + BM25 retrieval with confidence scores.
  The system prompt tells the agent to prefer it over `grep`/`read` for questions.
- **`expand_chunk`, `related_context`** (codemode scripts): full source for a
  compressed hit; code reachable through `imports`/`defines`/`calls` graph
  edges, ordered by symbol-level centrality so hub symbols come first.
  Markdown links add `references` edges, so notes reach their linked pages too.

**Memory**
- **`record_decision`**: store a choice and its reason (labeled `by=agent`, model-authored).
- **`record_code_area`**: store a file and what it does.
- **`session_recall`**: search past decisions and turn summaries by topic.
  Every decision hit carries provenance (`by=agent` vs `by=owner`).
- **`session_timeline`**: walk a session's turns, oldest first. Each turn lists
  its captured tool calls with the event ids `session_event` accepts.
- **`session_event`**: inspect the raw payload behind one captured tool call.

**Index**
- **`index_status`, `reindex`** (codemode scripts): chunk count and measured
  savings; refresh a path or the whole project.

Commands: `/context-index [--full] [--reset]`, `/context-status`, `/context-savings`,
`/context-usage`, `/context-warmup`, `/context-dashboard`, `/context-decide`.

**Codemode-only tools.** `expand_chunk`, `related_context`, `index_status` and
`reindex` are registered with `exposure: "codemode"`. They are not declared to
the model, so their schemas cost no prompt tokens, and a direct call fails.

- **How the agent calls them:** from a `codemode` script, for example
  `await tools.expand_chunk({ chunk_id })`. The `codemode` section lists them by name.
- **Why:** in the maintainer's 30-day usage log `expand_chunk` and
  `related_context` were never called, `index_status` and `reindex` in at most
  two sessions, while every session paid for all four schemas.
- **Requirement:** the `codemode` tool must be active (`defaultTools:
  ["+codemode"]`). Without it the agent cannot reach the four tools. The slash
  commands keep working for you.
- **Scope and opt-out:** this applies to new sessions. A session resumed from a
  transcript that declared the four keeps them until it ends. To declare one
  again, add it to `defaultTools`, for example `"+reindex"`.

**Shipped guidance.** While `context_search` is active, the package injects a
short guidance section of about 120 tokens into the system prompt: when to
search, how to phrase a query, that hits are expanded from codemode scripts,
and to read a file before editing it. The detail (query examples, iterative
search, confidence and overflow markers, index lifecycle) ships as the
`context-search` skill and is read only when a search needs it.

- **Why it ships:** retrieval only saves tokens when queries are good, and
  these rules describe this package's own semantics. Keeping them in the tool
  description alone would leave every user guessing.
- **Cost-aware gate:** the section appears only while the tool is selected, and
  `guidance.enabled: false` turns it off. The skill stays listed by pi like any
  other package skill; set `"skills": []` on this package to drop it as well.
- **Structured, not forced:** it is written to `systemPromptOptions.sections`,
  so pi replays and diffs it like any other section instead of freezing the
  whole prompt.

## How it works

1. **Chunk**: tree-sitter parses source into functions, classes and modules.
   Grammars ship as WASM, so there is no C toolchain to install. Markdown and
   plain text take a prose path instead: sections split at headings (with the
   heading path carried as context), paragraphs packed to the chunk budget.
2. **Embed**: a content-hash cache skips unchanged code. Ollama is used when it
   is reachable; otherwise a local ONNX model runs in-process.
3. **Search**: vector similarity and BM25 are merged with Reciprocal Rank
   Fusion — the BM25 list head gets extra weight when the query's own tokens
   are corpus-rare, so one distinctive prose term can outvote generic noise —
   then scored by similarity, keyword match and recency.
4. **Compress**: chunks are cut to signatures and docstrings, or summarised by
   a local LLM when one is available.
5. **Remember**: decisions and turn summaries persist in SQLite, keyed for both
   full-text and semantic recall.

Re-indexing only touches changed files. In the run above, a second pass over an
unchanged repo took 237 ms.

### Automatic indexing

- **Never freezes the UI**: indexing runs on a worker thread. Walking,
  chunking, embedding, sqlite writes and the graph passes all happen off pi's
  main thread, so the TUI keeps typing and rendering while a build runs. The
  footer shows live progress (`Embedding 240 chunks — batch 69/219,
  3,450/10,939 files`) for `/context-index` and for a first background build.
  Why: the local embedder blocks its thread for a whole sub-batch and a large
  repo has hundreds of them. On the main thread that starved the UI for most
  of the run (measured on a 10k-file repo: 95 % blocked, stalls up to 22 s);
  on the worker the main thread's worst lag was the OS timer granularity.
  Needs the package's compiled `dist/` (npm installs ship it). Without it, or
  when the worker cannot start, indexing runs on the pi thread as before and
  the session gets one warning. Set `indexer.offload: false` or
  `PCE_INDEX_WORKER=0` to force the in-process path.
- **Fast deletes at scale**: the FTS index keeps a small side table that maps
  chunk ids and file paths to rowids, and the vector store addresses its rows
  the same way. Why: neither FTS5 nor sqlite-vec can index an id or a path,
  so every delete scanned the whole table and a re-index grew quadratically
  with the number of chunks (70 ms per delete at 50k rows; vector ingest 14 ms
  per batch on an empty index, 2,000 ms at 35k). Existing FTS indexes are
  migrated in place on the first write, with no rebuild.
- **Cheap incremental runs on big repos**: a run over an unchanged repo re-reads
  no prose file for its document links. Why: deriving those links follows the
  file on disk, and doing it for every file on every save was the largest
  cost of a run at 10k files. A file is re-read only when its content, its
  indexed chunks, or the set of files changed, so links still self-heal.
- **Thread budget for the embedder**: `indexer.embed_threads` (default 4 on
  machines with 8+ logical CPUs, 2 or 1 below) caps ONNX's intra-op threads.
  Why: the library default uses every physical core, which cost 4× the CPU
  for about 40 % less wall time on a 16-core desktop. Set `0` for the library
  default when you want the fastest possible build and the machine to
  yourself.
- **Auto-index at session start**: ~2 s after a session opens, an incremental
  reindex runs in the background, so the index is warm before the agent needs
  it. You get a notification only when something changed.
- **Lazy fallback**: if a search still lands on an empty index, indexing kicks
  off on the spot and the tool asks you to retry in a few seconds.
- **Live reindex while you work**: a recursive file watcher re-indexes on
  edits, saves and branch switches (debounced, so a `git checkout` collapses
  into one run). The agent's own edits are searchable right away instead of
  after the next session.
- **Switches**: `indexer.auto_index: false` disables the session-start and
  lazy kicks; `indexer.watch: false` disables the file watcher. Use
  `/context-index` for manual builds.
- **Failure toasts**: watcher/background errors surface as a toast with the
  message truncated to 240 characters (up from 120), so the diagnostic
  fingerprint (e.g. `web-tree-sitter malformed: keys=[…]`) is not cut off
  before the part that identifies the cause.
- **Large-workspace guard**: automatic indexing and the watcher pause with a
  warning above `indexer.max_auto_files` (default 10,000). The check uses the
  normal directory walk and stops at the first file above the limit, so it does
  not add a full directory scan. Periodic yields keep the check responsive.
  This prevents an accidental parent-directory
  session from starting an unrequested multi-minute workload. `/context-index`
  remains available as an explicit manual build. While the pause is active,
  every `context_search` result carries a stale-note and `/context-status`
  leads with the pause line, so outdated results are never served silently;
  all messages name the config file that raises the limit.
- **Resume after interruption**: the manifest checkpoints completed batches,
  starting with the first batch and then at most once every five seconds. An
  interrupted build can skip completed files instead of starting from zero.
  Migration runs (schema reset, embedding-dimension change, AL re-chunk) are
  exempt: their manifest stays untouched on disk until the run completes, so
  an interrupted migration resumes cleanly instead of stranding stale rows.
- **Multi-session safe**: several pi sessions on one project share one index
  without "database is locked" errors. Write transactions start `BEGIN
  IMMEDIATE`, so concurrent writers queue instead of failing, and a
  cross-process `index.lock` lets only one session index at a time. Other
  sessions' background runs skip with a status line and retry later, manual
  `/context-index` waits up to 10 s before skipping, and `--reset` reports
  the holder PID instead of deleting under a live run.
- **One-command reset**: `/context-index --reset` deletes the index through the
  engine while the session is running: sqlite handles are closed first, so it
  succeeds where manual deletion of the storage directory fails with locked
  file errors (EPERM on Windows). The report shows how many files and bytes
  were freed, and memory, sessions, and the savings ledger survive. The
  embedding cache is deleted too, so a rebuild re-embeds from scratch. The
  next search rebuilds via the lazy kick, guarded by the same file budget as
  every automatic run.
- **Cold-start visibility**: the first build on an empty index announces its
  start (`building the first index…`) and always closes with a result line
  (`updated: N file(s)` or `no files to index`). This is the one background
  run that can take minutes, so a pause reads as "indexing", not as a hung
  session. Warm incremental runs stay quiet on start: they finish in a few
  hundred ms, and a toast per session would be noise.
- **Why it matters**: incremental runs are cheap (a few hundred ms on an
  unchanged repo), so this removes the classic cold-start failure of searching
  an empty index, without ever blocking the UI.

### Session bootstrap

- **Where you left off**: the first prompt of a session injects a compact
  hidden block: prior decisions from earlier sessions, the last session's
  most-touched files, and the index state. The agent starts oriented without
  re-reading anything.
- **Compaction recovery**: compaction removes that block from active context
  like any other message. On `session_compact` the extension re-injects it:
  the next prompt gets a fresh persisted copy, and the mid-run retry path
  (threshold/overflow recovery, where `before_agent_start` never fires) gets
  it re-asserted per request until the persisted copy is back. The text is
  regenerated, not replayed, so decisions recorded mid-session still appear.
  A build failure during the recovery window is surfaced once (notification)
  and retried on the next request.
- **Why it matters**: compaction is exactly when orientation is most needed,
  and also when it is most likely to be lost. Without recovery the agent
  silently forgets prior decisions halfway through a long task.
- **Cost**: zero while not recovering. Outside the armed window the
  `context` hook is an O(1) check, and the block itself is injected only on
  change (first prompt, after each compaction).

### Decision provenance

Decisions come from two authorship paths, and recall never blurs them:

- **`by=agent` (model-authored)**: everything written through the
  model-callable `record_decision` tool, the auto-extractor, and older
  migrated records. Useful leads, but unverified: a model can invent a
  "decision" that later reads as owner intent.
- **`by=owner` (human-authored)**: recorded only through `/context-decide`,
  which runs on the human input path and asks for an interactive
  confirmation before writing. This is a best-effort trust boundary, not a
  cryptographic guarantee: `by=owner` means a human approved the exact text
  at the TUI, so treat it as intent that survived one explicit yes.

Workflow:

1. The agent resolves an ambiguity and calls `record_decision` → stored as
   `by=agent`, recalled as `[decision #12 src=manual by=agent|sid:…]`.
2. You record the convention yourself with
   `/context-decide Use pnpm, not npm --because repo convention` and approve
   the confirmation prompt → stored as `by=owner`, recalled as
   `[… by=owner …]`.
3. In `session_recall`, treat `by=agent` hits as leads to re-check and
   `by=owner` hits as settled intent. The dashboard shows the same label.

- **Why it matters**: provenance is what lets a future session distinguish
  "the model decided once" from "the human decided this". Without labels the
  two are indistinguishable after compaction, which is exactly when recall
  matters most.
- **Migration**: databases from earlier releases get the `authored_by`
  column backfilled as `agent`, because every write path until now was
  model-callable. Nothing existing becomes owner authority retroactively.

### Model warmup

- **`/context-warmup`** downloads the embedding model up front, no project or
  index needed. It also reports which local model `auto` resolves to and why
  (config override vs project kind). With `retrieval.rerank: local` it also fetches the reranker
  model; with Ollama as the backend it forces the model pull through the same
  command.
- **Why it matters**: the embedder initializes lazily, only when a run has
  chunks to embed. An empty repo or an already up-to-date index never touches
  the network, so on a fresh machine or an ephemeral container the download
  lands inside the first search. Warming turns it into an explicit
  provisioning step (a devcontainer `postCreateCommand`, a CI cache setup),
  keeping first searches fast.

### Web dashboard

`/context-dashboard` starts a small read-only web server inside the pi process
and opens it in your browser. Port is picked per session; set `dashboard.port`
in config for a stable URL.

### pce CLI

The package also ships `pce`, a standalone CLI over the same `engine.ts` and
the same store the extension uses:

```bash
pce search "how does hybrid retrieval merge results"   # hybrid retrieval
pce status                                            # index health + savings
pce recall "auth strategy"                            # decisions by topic
pce index [--full]                                    # build or refresh
```

- **Same data, no session**: it reads the project's real index and memory,
  so what you see in a terminal is what the tools return inside pi. Debug
  retrieval without starting a session; script sanity checks in CI.
- **Read-only habits**: CLI runs are ephemeral: no session row, no session
  file, no rollup. They never pollute session history or recall results.
  `pce search` also never triggers background indexing; an empty index tells
  you to run `pce index` explicitly.
- **Flags**: `--project <dir>` targets another workspace (default: cwd),
  `--top-k N` / `--max-tokens N` shape search output.
- **Exit codes**: `0` ok, `1` operational failure (`search`: empty index or
  zero hits; `index`: build errors; any runtime error), `2` usage error, so
  CI can assert on them. `recall` with no match is a normal answer (exit `0`)
  and prints its guidance instead.
- **Where it lives**: the `pce` bin is linked wherever the package is
  installed (`node_modules/.bin/pce`), or run it directly with
  `node <pkg>/dist/cli.js`.

- **Overview**: donut of measured savings, chunk/file counts, live indexing
  state (polled every 5 s), and the active configuration.
- **Files**: every indexed file with its chunk count, largest first.
- **Sessions**: past sessions with per-turn summaries and tool events.
- **All pi sessions**: every pi session across all projects with message
  count, tokens, and catalog cost parsed from each session file —
  cross-project spend at a glance (see `/context-usage` for the current
  session's breakdown in the TUI).
- **Memory**: recorded decisions and code areas.
- **Savings**: the per-bucket ledger with dollar estimates and a 30-day trend.
- **Export**: one JSON download of all of the above.

The dashboard is strictly read-only: every state change (reindex, reset,
config) stays in pi commands. It binds to `127.0.0.1` only, serves GET
requests only, and rejects requests whose `Host` header is not loopback, so a
malicious page cannot read your index data via DNS rebinding. It stops when
the session ends.

## Requirements

- **Node 22+** on macOS, Linux or Windows.
- **Embeddings**: Ollama at `localhost:11434`, or nothing (the local ONNX
  model downloads once; ~130 MB for prose projects, ~612 MB for code
  projects under the auto default).
- **Optional Ollama model**: `nomic-embed-text` is pulled automatically on first use.

No Python. No build tools. No API key.

### Embedding model choice (measured, not claimed)

The default is **auto**: on the first index of a project, the file mix
classifies it as code-heavy or prose-heavy (using the indexer's own notion
of code vs prose files), and the matching model below is picked — see issue
#53. An explicit `embedding.model` always wins, and the legacy value `local`
keeps meaning `Xenova/all-MiniLM-L6-v2`.

Upgrading from the old `local` default? The first indexing run after the
upgrade re-embeds the whole project once (auto picks a different model for
most projects); set `embedding.model: local` to stay on MiniLM and skip it.

Evaluated on this package's own 76-query suite (`npm run eval -- --local`, same
code state, CPU only). The suite has since grown to 89 queries with prose
section chunking; the table is the original model A/B, re-run the eval to
reproduce it on the current suite:

| local model | R@5 | R@10 | nDCG@10 | distraction@10 | served tokens | p50/p95 |
|---|---|---|---|---|---|---|
| `Xenova/all-MiniLM-L6-v2` (legacy `local`, ~25 MB) | 0.752 | 0.827 | 0.744 | 0.713 | 702 | 28/33 ms |
| `Xenova/bge-small-en-v1.5` (auto pick for prose, ~130 MB) | — | — | — | — | — | ~MiniLM |
| `michaelfeil/jina-embeddings-v2-base-code` (auto pick for code) | **0.798** | **0.899** | **0.813** | **0.640** | 654 | 55/61 ms |

bge-small-en-v1.5 has no run on this repo's eval yet (dash above): it is
picked for prose on its MTEB-EN standing (62.1 vs MiniLM ~56), same 384 dims,
MIT license, ~MiniLM latency class and transformers.js compatibility. Re-run
`npm run eval -- --local` on a docs-heavy corpus to fill the row in.

Why the split: the code-trained model wins every quality metric on
this codebase (natural-language queries most of all: R@10 0.433 → 0.700) at
~2× CPU latency and a larger first download. bge-small wins on prose/docs at
the same latency class as MiniLM. So auto gives each project the model its
content actually is:

- **Code projects** (code files ≥ 40% of indexed files) get the jina model.
- **Prose projects** get bge-small-en-v1.5.
- The 40% threshold is configurable (`embedding.code_ratio`, 0..1).

"Code" means any source extension the indexer knows, **whether or not the
chunker has a tree-sitter grammar for it**: `.rb`, `.sh`, `.swift`, `.kt`,
`.vue`, `.cs` … all count. Data/config formats
(`.json`, `.yaml`, `.toml`, `.xml`, `.proto`) count toward neither bucket but
stay in the ratio denominator. Only Markdown and unknown/extensionless files
are prose.

bge-small-en-v1.5 retrieves best with a query-side instruction
("Represent this sentence for searching relevant passages: "). The engine
prepends it to queries only — never to indexed text — so no setup is needed.

```yaml
embedding:
  model: auto                  # default: pick by project file mix
  code_model: michaelfeil/jina-embeddings-v2-base-code
  prose_model: Xenova/bge-small-en-v1.5
  code_ratio: 0.4              # code files at/above this share pick the code model
  # model: local              # legacy alias for Xenova/all-MiniLM-L6-v2
  # model: Xenova/gte-small   # any explicit id wins over auto
```

Long inputs are pre-truncated to ~2000 chars per embedding so long-context
models cannot OOM the CPU runtime, and changing the model (identity or
dimension change — same-dim swaps included) forces a full reindex
automatically. The Ollama backend is untouched: when Ollama is reachable and
nothing was forced, auto-detect still picks it.

#### Per-folder partitions (opt-in)

Mixed repos get one model for everything: `embedding.model: auto` picks a
single model from the project's overall file mix. A repo that is mostly an
app but carries a large docs site (or a real `tools/` tree) therefore embeds
both halves with the model that suits the *majority*. Partitions fix that by
letting config say "this subtree is code" (or prose), without touching the
rest of the project.

```yaml
embedding:
  model: auto                  # default partition (unchanged)
  partitions:                  # opt-in; order matters, first match wins
    - glob: "tools/**"
      model: michaelfeil/jina-embeddings-v2-base-code
    - glob: "src/**/*.py"
      model: michaelfeil/jina-embeddings-v2-base-code
```

How it resolves:

- **First match wins.** Each file's project-relative path is tested against
  the globs in order; the first hit decides its model.
- **No match means default.** Files matching no glob keep the default model.
- **Tables are per model, not per glob.** The two globs above share one vector
  table because they name the same model.
- **Glob syntax** is the small, predictable subset `**` (any number of
  folders, including none), `*` (within one name) and `?` (one character). A
  glob containing `/` is anchored at the project root; one without (`*.py`)
  matches at any depth, like gitignore.

What it costs and what it does not:

- **Indexing: each file is embedded exactly once.** There is no second pass.
  A file is (re-)embedded only when its content changed or when the model it
  resolves to changed. Adding or removing a partition therefore re-embeds
  *only the matching files*, never the whole project.
- **Query cost is the sum of the active partitions.** Every search embeds the
  query once per non-empty partition and merges the ranked lists. With the two
  models above that is roughly 28 ms + 55 ms per query on CPU.
- **Empty partitions are free.** A configured partition with nothing indexed
  yet adds no query and no model load.
- **Both models download once per machine**, on first use (or via
  `/context-warmup`, which now lists every loaded partition model).

Storage stays compatible: the default partition keeps the existing
`chunks_vec` table, so a project without partitions migrates nothing. Each
extra model gets its own `chunks_vec_p_<id>` table with its own dimension,
linked to the same chunk rows. Removing a partition from config re-embeds the
files back into the default table on the next run.

The Ollama backend is unchanged: it serves a single model, so partitions are
ignored and the index run says so in its log.

## Configuration

Zero config by default. Values come from up to three files, each one
overriding the previous per key:

1. `~/.pi-context-engine/config.yaml` (global),
2. `.context-engine.yaml` in the project root (the name upstream uses, so it
   can be committed and shared),
3. `.pi/context-engine.yaml` in the project (pi's project-local directory).
   Use this one for machine-specific values such as `embed_threads` or a
   storage path: it stays out of the shared repo file and out of git wherever
   `.pi/` is ignored.

The keys:

```yaml
retrieval:
  top_k: 20
  confidence_threshold: 0.2
  marginal_ratio: 0.75   # stop adding chunks below this fraction of the top score
  expand_context: true   # serve a hit's module parent + adjacent chunk (small-to-big)
  confidence_high: 0.55  # query-quality composite at/above which a search reports `high`
  confidence_low: 0.45   # below this the result gets a `[query confidence: low ...]` line with hints
  auto_elaborate: false  # opt-in: fuse a deterministic query variant as an extra candidate source
  refine_hints: true     # append a `[refine: ...]` line with next-query candidates
  rerank: off            # off | local — opt-in cross-encoder reranking of the top 30 fused hits
  rerank_model: Xenova/ms-marco-MiniLM-L-6-v2
  rerank_topn: 30
guidance:
  enabled: true          # inject the short context_search guidance section into the system prompt
compression:
  level: standard        # minimal | standard | full
  ollama_url: http://localhost:11434
  query_aware: true      # keep query-relevant lines when truncating
embedding:
  model: auto           # auto (default: pick by project file mix) | local (legacy alias for all-MiniLM-L6-v2) | a transformers.js model id
  prose_model: Xenova/bge-small-en-v1.5   # auto pick for prose-heavy projects
  code_model: michaelfeil/jina-embeddings-v2-base-code   # auto pick for code-heavy projects
  code_ratio: 0.4        # code-file share at/above which auto picks the code model (0..1)
  partitions: []         # opt-in per-folder models, e.g. [{ glob: "tools/**", model: <transformers.js id> }] — see Embedding model choice
  ollama_model: nomic-embed-text
indexer:
  redact_secrets: true
  context_headers: true  # prepend `// file: ... | unit: ... | imports: ...` to chunk text
  chunking: legacy        # legacy (default) | ast-density | semantic-prose — ast-density: cAST-style split-merge (experimental);
                          # semantic-prose: legacy code walk + embedding-similarity breakpoints for heading-less prose (P2-C)
  chunk_budget_chars: 1200 # non-whitespace budget per ast-density chunk
  auto_index: true        # incremental background reindex shortly after session start
  max_auto_files: 10000   # automatic full-project file budget; 0 disables the guard
  watch: true             # reindex on file changes while the session runs (debounced, incremental)
  offload: true           # index on a worker thread so the UI never blocks; false = pi's own thread
  embed_threads: 4        # ONNX intra-op threads for the local embedder; 0 = library default (all cores)
memory:
  redact_pii: true
dashboard:
  port: 0                # 0 = pick a free port; set one for a stable dashboard URL
pricing:
  model: opus            # opus | sonnet | haiku | gpt-4o | gemini-2.5-pro | ...
storage:
  path: ~/.pi-context-engine/projects
```

Environment overrides:
- **`PCE_OLLAMA_URL`**: point at a remote Ollama; wins over config.
- **`PCE_EMBED_BACKEND`**: force `local` or `ollama` instead of auto-detect.
- **`PCE_RECALL_DISPLAY_CAP`**: how many recall hits to show (default 7).
- **`PCE_INDEX_WORKER`**: `0` disables the index worker thread; any other
  value is used as the worker entry file (for smoke tests). Without the
  variable the package's compiled `dist/indexer/worker.js` is used, provided
  it matches the sources: `npm run build` writes `dist/build-stamp.json` with
  a content hash of `src/`, which the runtime compares (a `dist/` without a
  stamp must be newer than `src/`).
- **`PCE_EMBED_THREADS`**: ONNX intra-op threads for the local embedder; wins
  over `indexer.embed_threads`. `0` is the library default.

**Reranking caveat**: `retrieval.rerank: local` is opt-in because it downloads
an ~80 MB cross-encoder model on first use (into the same models dir as the
embedder) and adds CPU latency per query. It reorders only the top 30 fused
candidates; if the model cannot load, retrieval falls back to the fused order
instead of failing. Measured on this package's 89-query eval with the real
ONNX embedder (2026-11-23): sharper top of the list (R@5 +0.05, bug-report
R@5 +0.29) but weaker deep recall (cross-file R@10 0.67→0.33, prose
0.46→0.31) at ~6× query latency (p50 112→675 ms) — overall within the eval
tolerance, so the default stays `off`; opt in when the first hit matters
more than covering the full result set.

**Chunking caveat**: `indexer.chunking: ast-density` (cAST-style budgeted
split-merge) is experimental and measured WORSE than the legacy walk on this
package's eval (R@10 0.818 vs 0.936 with the deterministic embedder): tiling
trivia into chunks dilutes fixed-size result sets. It stays behind a flag for
A/B on other workloads; chunks concatenate byte-for-byte back to the source,
so it is safe to try on a branch.

**Semantic-prose chunking** (`indexer.chunking: semantic-prose`, P2-C): for
heading-less unstructured prose only (`.txt`, Markdown without any heading),
paragraph units are embedded once per file and chunk boundaries land at
cosine-distance breakpoints (top quartile of the file's own boundary
distances), with undersize groups merged into the closer neighbour. Files with
headings keep heading sections; code keeps the legacy walk; anything under
the budget stays one chunk. Measured on this package's eval (95 queries, real
embedder): neutral overall (R@5 +0.04, nDCG +0.006, R@10 −0.03) — no default
win on a corpus with a single heading-less file, so it ships opt-in for
notes-heavy workloads where budget packing visibly blurs topics. Cost: one
extra embedding pass per eligible file (cached per unit, so unchanged
paragraphs re-hit the cache). Flipping the flag requires a full reindex
(`/context-index` with reset) because unchanged files keep their manifest
hashes.

**Embedding backends**: two options, picked automatically per project.

- **Ollama** (default when reachable): no extra model files on disk beyond the
  Ollama model itself.
- **Local ONNX** (transformers.js): works with no server. Needs the
  `@huggingface/transformers` optional dependency, which plain `npm` and `pi`
  installs include. If it was stripped (e.g. `--omit=optional`), indexing fails
  with a clear message telling you to reinstall or switch to Ollama, instead of
  a bare module error.

## Security

Indexing is local, but the index is still a copy of your code. Two guards ship on
by default:

- **Secret files are never read**: `.env*`, `*.pem`, `credentials.json`,
  `id_rsa` and similar are skipped at the filesystem walk.
- **Secret values are redacted**: AWS keys, GitHub and Slack tokens, Stripe live
  keys, JWTs and private-key blocks become `[REDACTED:LABEL]` before embedding.
- **PII is scrubbed on memory writes**: emails, IPs, SSNs, phones and
  Luhn-valid cards never reach the memory database.

Path arguments are validated against the project root, so a crafted `path` cannot
read outside it.

The web dashboard adds its own guards: loopback binding, GET-only routing, and
`Host` header validation against DNS rebinding. With no mutating endpoints,
there is nothing for a cross-site request to trigger.

## Supported languages

**AST chunking** (tree-sitter): Python, JavaScript, TypeScript, TSX, PHP, Go,
Rust, Java, C#, AL.

Every language chunks the same way: one class chunk per type or object, one
function chunk per function, method or procedure (named `Object.Procedure`
inside a type), and a module chunk for what surrounds them. Why that matters:
a query about `OnRun` or `Calculate` lands on the procedure itself, with its
object as the parent context, in AL exactly as in TypeScript.

- **AL** (Microsoft Dynamics 365 Business Central, `.al`): tables, pages,
  codeunits, reports, extensions, interfaces and the other object kinds are the
  classes; procedures, triggers and interface procedures are the functions.
  The grammar is vendored (`src/indexer/grammars/`), because it targets a newer
  tree-sitter ABI than the bundled grammars; its provenance and rebuild steps
  are in `src/indexer/grammars/README.md`.
- **Adding a grammar** that exists in `tree-sitter-wasms` is one entry in
  `WASM_BY_LANGUAGE` plus its node types; one that does not is vendored the
  same way as AL.

**Prose chunking** (heading/paragraph sections): Markdown splits at ATX
headings with the heading path carried as chunk context, and gains a
heading-outline parent chunk for small-to-big expansion. Plain text packs at
paragraph boundaries. Small files without internal structure keep a single
whole-file chunk, exactly like before.

**Fallback chunking** (whole-module): structured non-AST files such as JSON,
YAML, SQL, HTML and CSS (40+ more extensions) become one whole-file chunk.
Binary files and files over 2 MB are skipped.

## Differences from upstream CCE

This is a port, not a wrapper. Three deliberate changes:

- **Pi-native integration**: tools and lifecycle hooks replace the MCP server and
  the `curl`-based Claude Code hooks. Session capture rides on pi's own events.
- **No Python runtime**: embeddings run through transformers.js or Ollama, so
  installation is one npm command.
- **Dashboard rebuilt, not ported**: upstream serves its dashboard from a
  FastAPI app with a mutating REST surface. Ours is a read-only `node:http`
  server (zero dependencies) with a fresh single-file page — same tabs, no
  write endpoints.
- **Two upstream bugs fixed**: chunk ids now include column offsets (identical
  spans on one line used to overwrite each other in the index), and the
  placeholder filter no longer suppresses unambiguous vendor keys that happen to
  contain a word like `example`.

Not ported (yet): output-compression rules and editor bootstrapping for
non-pi editors.

## Development

```bash
npm install
npm run check          # typecheck + unit tests
npm run build          # dist/ for the pce bin (prepack runs this on publish)
npm run smoke:env      # tree-sitter + sqlite-vec capability check
npm run smoke:loader   # load the extension through pi's jiti loader (after the build, see below)
npm run smoke:real-world  # index this repo with the local embedder
npx tsx scripts/smoke-dashboard.mts  # boot the dashboard, probe every route, write a static UI preview
```

With a fresh `dist/`, the loader smoke indexes on the compiled worker thread, as
an npm install does. Without one it indexes on pi's own thread, which is a
supported fallback and tests a different path. The `index thread:` line in its
output says which one ran.

## Credits

- [code-context-engine](https://github.com/elara-labs/code-context-engine) by
  elara-labs (Fazle Elahee, Raj): the retrieval design, thresholds and heuristics.
- [sqlite-vec](https://github.com/asg017/sqlite-vec), [tree-sitter](https://tree-sitter.github.io/),
  [transformers.js](https://github.com/huggingface/transformers.js), and [Ollama](https://ollama.com/).
- [tree-sitter-al](https://github.com/SShadowS/tree-sitter-al) by Torben Leth
  (SShadowS): the AL grammar, vendored under MIT (see
  `src/indexer/grammars/README.md`).

## License

MIT. See [LICENSE](LICENSE).
