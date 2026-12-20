# Changelog

All notable changes to `pi-context-engine`. Versions are tag-driven: pushing `vX.Y.Z` triggers CI to publish with OIDC + provenance (see `docs/PUBLISHING.md`). Date format: YYYY-MM-DD.

## 0.16.0 - 2026-12-20

### Changed

- **Four low-use tools are no longer declared to the model.** `expand_chunk`,
  `related_context`, `index_status` and `reindex` are registered with
  `exposure: "codemode"`: callable from codemode scripts
  (`await tools.expand_chunk({ chunk_id })`) and listed by name in the
  `codemode` section, but their schemas (about 283 tokens) no longer take
  prompt tokens on every request.
  - **Why:** in the maintainer's 30-day usage log (153 sessions)
    `expand_chunk` and `related_context` were never called, and `index_status`
    and `reindex` in at most two sessions, while every session paid for all
    four.
  - **Callers:** a direct call no longer works. When `context_search` lists
    hits to expand, it now prints the script call form, and the tool's rules
    say the same. The `/context-index` and `/context-status` commands are
    unchanged.
  - **Requirement:** the `codemode` tool must be active in the session
    (`defaultTools: ["+codemode"]`); without it the model cannot reach the
    four tools. `exposure` exists since pi 0.99.
  - **Scope:** new sessions. A session resumed from a transcript that
    declared the four keeps them declared until it ends. To declare one
    again, add it to `defaultTools`, for example `"+reindex"`.
- **The always-on guidance section shrank from about 1,150 tokens to about
  120.** It keeps the rules a model cannot infer from the tool description.
  The detail (when to search, query examples, confidence and overflow markers,
  iterative search, index lifecycle) moved to the bundled `context-search`
  skill under `skills/`, which pi lists and the model reads only when a
  search needs it. The listing costs about 125 tokens per request.
  - **Config:** `guidance.enabled` keeps its meaning; `false` injects no
    section. The skill is listed by pi like any package skill. Set
    `"skills": []` on this package in settings to drop it as well.
- **Shorter descriptions** for `context_search`, `session_recall`,
  `session_timeline` and `session_event`. Every parameter is unchanged, and
  `context_search` behaves as before.
- **Net effect, measured with pi's estimator** (chars / 3.5; tool schema =
  the `{ name, description, parameters }` object pi declares): declared
  schemas 1,288 to 925, guidance section 1,147 to 122, against 126 for the
  skill listing and 22 for the `codemode` line. About 1,240 tokens less per
  request. `tests/prompt-cost.test.ts` keeps the declared schemas and the
  skill description within budget.

### Fixed

- **On Windows, every index run queued a redundant trailing reindex, and
  `/context-index --reset` could be refused by another session's finished
  run or undone by the startup timer (issue #60).** Three fixes:
  - **Watcher:** listing a directory updates its NTFS last-access time, so
    `fs.watch` reported a `change` for every folder an index run walks.
    Directory `change` events are metadata only and are now dropped;
    directory renames and unknown paths still kick a reindex.
  - **Reset ownership:** the in-flight record belongs to the engine of its
    run. A run can outlive its session, and one flag for all sessions let
    the previous session's run refuse the next session's
    `/context-index --reset`.
  - **Reset order:** the reset now cancels the delayed startup index before
    any refusal. The refusal used to return first, so the timer rebuilt the
    index two seconds after its deletion was requested.
- **`session_recall` turn hits advertised an id `session_event` could not
  answer, so layer 3 was unreachable.** A turn hit ended in
  `→ session_event(id=N)` with the `turn_summaries` row id, but
  `session_event` reads `tool_events`: the call returned an unrelated tool
  call or "No event with id". `session_timeline` printed no event ids either,
  so there was no working path from a hit to a captured payload.
  - **Turn hits now point at layer 2**:
    `→ session_timeline(session_id="…", limit=N)`, where `N` is the turn's
    own number, so the default 20-turn window is never too short.
  - **`session_timeline` lists each turn's captured tool calls under it** as
    `· <tool> session_event(id=<tool_events.id>)`. Every id it prints is
    answered by `session_event`. Calls without a captured payload are marked
    `(no payload)`, because the call would only say so.
  - **Bounded:** at most 20 event rows per turn, oldest first, the same ratio
    the dashboard assumes. A turn with more calls says how many are not
    listed. Payloads are still never printed at this layer, and the
    progressive-disclosure ledger entry is unchanged.

## 0.15.0 - 2026-12-03

### Added

- **Opt-in per-folder embedding partitions (issue #55).** `embedding.partitions`
  is a list of `{ glob, model }` entries; each file is embedded with the model of
  the first glob its project-relative path matches, or the default model when
  none does. Mixed repos (app code plus a large docs site) no longer have to
  settle for one model for everything.
  - **Targeted re-embeds:** a file is re-embedded only when its content or its
    resolved model changes, so adding or removing a partition touches just the
    matching files. The global model-identity gate still guards the default
    partition only.
  - **Storage:** the default partition keeps `chunks_vec` (zero migration for
    existing users); every other model gets `chunks_vec_p_<id>`, its own
    dimension, and the same chunk rows. Tables are per model, not per glob.
  - **Search:** the query is embedded once per non-empty partition and the ranked
    lists are fused like the BM25 list. Empty partitions cost nothing.
  - **Engine:** partition embedders load lazily from the models the manifest
    records; `/context-warmup` and the dashboard list every loaded model with
    its vector count.
  - **Ollama** is unchanged: a single-model backend ignores partitions and logs it.
  - No new dependency: globs use a small built-in `**`/`*`/`?` matcher.
- **AL (Microsoft Dynamics 365 Business Central) is AST-chunked (issue #56,
  part B).** `.al` files now chunk like TypeScript: one class chunk per object
  (table, page, codeunit, report, extension, interface, permissionset, …) and
  one function chunk per procedure or trigger, named `Object.Procedure`, so a
  query about `OnRun` or `Calculate` lands on the procedure with its object as
  the parent context. `using` directives and `implements` clauses feed the
  import list. The grammar is
  [tree-sitter-al](https://github.com/SShadowS/tree-sitter-al) v5.4.0 (MIT),
  built from a pinned commit in the `build-al-wasm` workflow and vendored
  under `src/indexer/grammars/` (its README has the provenance and the
  rebuild steps).

### Changed

- **web-tree-sitter ^0.22.6 → ^0.25.10.** The AL grammar is ABI 15, which the
  0.22 runtime cannot load. Chunk output for the nine existing languages is
  unchanged: for one sample per grammar in both chunking modes, every chunk
  id, span, unit, import and raw specifier is byte-identical before and after
  the upgrade (`scripts/al-grammar/dump-chunks.mts`). The chunker loader
  follows the new API (named `Parser`/`Language` exports, top-level
  `Language.load()`, a `parse()` that may return null, null-safe children);
  the self-heal for a poisoned require cache, the tree release discipline and
  the runtime-fault detection are kept.
- **Grammars resolve vendored-first.** `resolveGrammarPath()` loads
  `src/indexer/grammars/<stem>.wasm` when we ship one, else
  `tree-sitter-wasms`. The vendored directory is looked up from the package
  root, so one copy serves `src/` under jiti and `dist/` in the CLI and index
  worker, with no build copy step.
- **Only named syntax nodes are classified as functions or classes.** AL has
  an anonymous `procedure` keyword leaf whose type name equals the rule;
  anonymous nodes are keyword and punctuation text and never a definition.

### Upgrade note

- **Index format v5 re-chunks `.al` files in place.** The manifest skips
  unchanged files by content hash, so `.al` files indexed before the grammar
  existed would have kept their fallback chunks forever. On the first run
  after upgrading, those files (and only those) are purged and re-indexed
  with AST chunks; other languages are not re-embedded, and a project without
  `.al` files only gets its version stamp. Formats older than v4 still trigger
  the full store rebuild they always did. A targeted run that hits the
  migration becomes a whole-project walk so every purged file comes back in
  the same run.

### Fixed

- **The auto embedding-model profile under-counted code for every language the
  chunker has no tree-sitter grammar for (issue #56).** `classifyRelPath` keyed
  "code" on `isAstLanguage`, which only covers the ~10 shipped grammars, so
  `.al`, `.rb`, `.sh`, `.swift`, `.kt`, `.vue`, `.svelte`, `.sql`, `.cs` … counted
  as neither code nor prose. Now any extension `LANGUAGE_MAP` knows that is not
  a data/config format (`.json`, `.yaml`, `.toml`, `.xml`, `.proto`) is code.
  `.al` is also added to `LANGUAGE_MAP` (language label `al`). Projects whose
  verdict flips re-embed on the next run via the normal model-identity gate.

## 0.14.0 - 2026-12-02

### Added

- **Project-aware local embedding model (`embedding.model: auto`, new default,
  issue #53).** On the first index of a project, the file mix (classified with
  the indexer's own `isAstLanguage`/`isProseLanguage` notion) picks the model:
  the code-trained `michaelfeil/jina-embeddings-v2-base-code` when code files
  are ≥ 40% of indexed files, otherwise the prose-tuned
  `Xenova/bge-small-en-v1.5`. New keys: `embedding.code_model`,
  `embedding.prose_model`, `embedding.code_ratio` (0..1, default 0.4).
  Explicit `embedding.model` always wins; the legacy value `local` keeps
  meaning `Xenova/all-MiniLM-L6-v2`. The Ollama path is unchanged: a
  reachable Ollama still wins auto-detect.
- **The project profile (code/prose counts, ratio, verdict) persists in
  `manifest.json`** and is recomputed on every full walk, so a project that
  changes kind flips the model on its next run. The model is resolved by ONE
  function (`resolveLocalModel`) used by BOTH the query side
  (`engine.getEmbedder`) and the index side (pipeline `ensureEmbedder`), fed
  the same persisted profile — they cannot disagree.
- **`bge-small-en-v1.5` query instruction** ("Represent this sentence for
  searching relevant passages: ", per the model card) is prepended to QUERIES
  only, never to indexed text. MiniLM and jina need none.
- **Dashboard and `/context-warmup` show the resolved model and why**
  (config vs project kind). The dashboard reads it from the manifest — no
  embedder init on refresh.

### Fixed

- **A same-dimension model swap no longer leaves a mixed-model index.**
  `pipeline.ts` forced a full reindex only when the embedding DIMENSION
  changed, but `all-MiniLM-L6-v2`, `gte-small` and `bge-small-en-v1.5` are all
  384-dim: switching between them left the previous model's vectors in
  `vectors.db` for unchanged files (content hash matches → file skipped)
  while `EmbeddingCache`, salted by `backend:model`, correctly missed —
  silently degraded retrieval. The manifest now records `embedding_model`
  (plus per-file `file_models`, groundwork for per-model vector partitions),
  and a model change takes the same migration path as a dim change: full
  reindex. Legacy manifests without a model are read as the per-backend
  default, so they only migrate when the model actually differs.
- **A model change detected during a targeted (subtree) run wipes the
  siblings' rows** instead of leaving their old-model vectors searchable
  until the next full run — empty beats mixed.

### Upgrade note

- **Every existing index re-embeds once after this upgrade.** All indexes
  built before it were embedded with `Xenova/all-MiniLM-L6-v2` under the
  old default `local`. The new default `auto` resolves to
  `bge-small-en-v1.5` for prose projects, so the model-identity gate fires
  on the FIRST indexing run after upgrading: one full reindex of each
  project, plus a one-time model download (~130 MB for prose projects,
  ~612 MB for code projects that switch to the jina model).
- **To opt out**: set `embedding.model: local` in
  `~/.pi-context-engine/config.yaml` to stay on MiniLM and skip the
  migration entirely.

## 0.13.3 - 2026-12-02

### Fixed

- **Deleting more than 500 files in one call no longer fails the run.** Two
  latent bugs in the bulk delete path, one per store:
  - The vector store (and the FTS fallback path) prepared their delete
    statements once with a placeholder for every path, then ran them once per
    batch of 500; with more than one batch SQLite rejected every batch but the
    last (`Too few parameter values were provided`). They are now prepared
    per batch.
  - The graph store deleted the edges of all nodes of a 500-file batch in one
    statement. Bundled files own thousands of nodes each, far above SQLite's
    32,766-variable ceiling (`too many SQL variables`). Those deletes are now
    batched like the node deletes.

  Why it surfaced now: nothing deleted that many files at once until 0.13.2
  ignored `.vscode-test/`, and the first run on a VS Code extension project
  then failed at the prune step (4,827 files), on every later run too.
  Affected indexes recover on their next run.

## 0.13.2 - 2026-12-02

### Fixed

- **Indexing no longer runs out of tree-sitter memory mid-run and silently
  drops the rest of the project.** The chunker parsed every JS/TS file twice
  and never released the parse trees. web-tree-sitter 0.22 keeps each tree on
  its own WASM heap (2 GB ceiling) and frees it only on `tree.delete()`. One
  1.5 MB bundle leaked about 75 MB per parse, so a run over a few hundred
  bundled files hit the ceiling; tree-sitter then aborted and every later
  parse failed. On a VS Code extension project that meant the toast
  `watcher reindex hit 505 error(s)` on every edit, and all 37 files of
  `src/` stayed out of the index while 4,827 downloaded VS Code files were in
  it. All three parse paths now release their tree; that project indexes with
  0 errors.
- **A tree-sitter runtime abort costs one clear error, not one per file.**
  Should the runtime abort again, the run reports `Tree-sitter aborted while
  chunking <file> (<reason>). N later file(s) were skipped instead of failing
  one by one; they are retried on the next run.` Why: after an abort every
  later parse fails the same way, and hundreds of identical errors buried
  the one line that named the cause.
- **An npm install no longer looks like a stale build.** The worker freshness
  check compared mtimes, but npm stamps each file with its extraction time in
  tarball order (`dist/` before `src/`), so the compiled worker was always a
  few hundred ms "older" than the sources. Installed 0.13.x therefore fell
  back to indexing on the pi thread, bringing back the UI stalls 0.13.0
  removed, and showed a `run npm run build` warning that a user could not
  act on. `npm run build` now writes `dist/build-stamp.json` with a content
  hash of the sources; the runtime compares content, ignoring line endings.
  A `dist/` without a stamp keeps the mtime rule.
- **Watcher warnings name the cause and stop repeating.** The toast now
  carries the first error (`watcher reindex hit 505 error(s); first: Chunking
  failed for …`), and an unchanged watcher warning (errors, failure, or
  worker fallback) is shown once per 10 minutes instead of on every tick.
  Why: while a cause persists each watcher run repeats it, and five identical
  toasts in a row said nothing about what to fix.

### Changed

- **`.vscode-test` is ignored by default.** `@vscode/test-electron` downloads
  a complete VS Code build per version into it: thousands of bundled files
  that are not the project's code (98 % of one extension's index).

## 0.13.1 - 2026-12-01

### Added

- **Project-local config under `.pi/`.** `.pi/context-engine.yaml` in a
  project is read after the global file and the root `.context-engine.yaml`,
  overriding both per key. Why: `.pi/` is pi's project-local directory and
  git-ignored wherever pi keeps its session state, so a machine-specific value
  (`indexer.embed_threads`, a storage path, an Ollama URL) belongs there
  rather than in the root file a whole team shares. A broken file fails by
  name instead of being ignored.

## 0.13.0 - 2026-12-01

### Added

- **Indexing runs on a worker thread, so the pi UI never blocks on it.**
  `/context-index`, the session-start auto-index, the lazy first-search kick
  and the watcher all run the whole pipeline (walk, chunking, embedding,
  sqlite ingest, graph passes, PageRank) on `dist/indexer/worker.js`, with
  progress and the result relayed back. Why: the local ONNX embedder blocks
  its thread for an entire sub-batch and sqlite ingest is one transaction per
  batch, so cooperative `setImmediate` yields could bound each stall but never
  freed the loop. Measured with the real embedder on 300 files / 2,700 chunks:
  in-process worst event-loop lag 199 ms with 73 % of the 20 ms sampler ticks
  starved; on the worker 13 ms (timer granularity), zero stalls. The trigger
  was a 10,939-file repo whose `/context-index` froze the TUI for hours. The
  worker is
  used when the package ships a compiled `dist/` that is not older than
  `src/`; otherwise, or when the thread cannot start, indexing runs on the
  pi thread as before and the session gets one warning (the `reindex` tool
  reports it as a note). New `indexer.offload` (default `true`) and
  `PCE_INDEX_WORKER=0` force the in-process path. Ending a session no longer
  waits for a running build: the worker does not keep the process alive, and
  the lock file's stale pid lets the next session take over.
- **Live progress in the footer.** `/context-index` and the first background
  build now replace one static toast with a status line per batch (`Embedding
  240 chunks — batch 69/219, 3,450/10,939 files`, `Scanning batch …`,
  `Deriving call edges…`), cleared when the run ends or fails. Why: a large
  repo takes minutes, and silence after "Indexing…" reads as a frozen
  session even when it is not. `reindex({ onLog })` additionally reports how
  long each phase took.
- **`indexer.embed_threads` and `PCE_EMBED_THREADS`**: cap the local
  embedder's ONNX intra-op thread count. The default is 4 on machines with
  8+ logical CPUs (2 or 1 below); `0` keeps the library default of every
  physical core. Why: measured on a 16-core desktop, one 16-text sub-batch
  cost 5.8 CPU-seconds at 16 threads versus 1.4 at 4, for 38 % more wall
  time. A background index should not take the whole machine.

### Fixed

- **Re-indexing a large project no longer grows quadratically with its size.**
  `FTSStore` deleted by `id` (once per ingested chunk) and by `file_path`
  (once per batch), and FTS5 cannot index those columns, so every delete
  scanned the whole table: 70 ms each at 50k rows, ~10 s per batch at 35k
  chunks. A 10,000-file run with an instant embedder took 16 minutes, 95 %
  of it with the event loop blocked and single stalls up to 22 s. Deletes now
  go through a small `fts_ids` side table keyed by rowid (1–2 ms per delete
  at 50k rows). Existing indexes are migrated in place on their first write,
  one table scan, with no rebuild; the newest row wins over an older
  duplicate. The manifest records the layout (`fts_layout`), so a session
  still on the previous release writing the same index makes the next run
  re-derive the map instead of leaving unreachable rows behind. If the
  migration fails the store keeps the old, slow statements rather than
  failing the run. `tests/fts-rowid.test.ts` pins the layout, the migration,
  the mixed-version repair and a 20k-row timing guard.
- **Vector ingest was quadratic as well.** `VectorStore` addressed the
  sqlite-vec table with `rowid IN (SELECT …)`, and vec0 answers an
  IN-subquery with a full scan of every stored vector, not rowid seeks.
  Ingest ran one such delete per chunk: 14 ms per 175-chunk batch on an
  empty index, 2,000 ms at 35k vectors (187 s of a 190 s store benchmark).
  Deletes now go by rowid equality and by an inlined rowid list; the same
  benchmark takes 1.6 s and stays flat. `tests/store-scaling.test.ts` pins
  the replace semantics and the flat cost.
- **An unchanged repo no longer re-reads every prose file on every run.** The
  document-reference pass follows each file's text on disk, which is right
  (an edit that was never re-indexed still heals) but cost 6–13 s per save
  at 10k files. A file is now skipped only when its edges were derived from
  exactly the content the manifest holds (new `refs` map in the manifest),
  it was not re-indexed in this run, and no file appeared or disappeared.
  Any of those changes re-derives it. `tests/doc-edges-incremental.test.ts`
  covers each branch, including the never-re-indexed edit and a target that
  appears later.
- **End-of-run graph passes load only the files they need.** Both passes used
  to read every file's chunks (with content) just to learn whether the file
  is code or prose; one indexed scan (`fileLanguages()`) answers that now.
  Reference edges are replaced in one transaction instead of one autocommit
  DELETE per file.

  Net effect on a 10,000-file / 35,200-chunk repo with an instant embedder,
  in-process (`scripts/bench-event-loop-large.mts`): the first full run went
  from 947 s (95 % of it with the event loop blocked, stalls up to 22 s) to
  32 s; an incremental run over the unchanged repo from ~19 s plus an
  unmeasured multi-second tail to 10.6 s with a worst stall of 0.8 s. What
  remains is the directory walk and hashing every file, both yielding.

### Changed

- The `pce` CLI indexes on its own process's main thread (a dedicated
  process gains nothing from a second thread).
- Test suite runs with `PCE_INDEX_WORKER=0`; `tests/offload.test.ts` opts in
  and builds `dist/` on demand so the shipped worker path is exercised
  end to end (against an Ollama stub, no model download).

## 0.12.0 - 2026-11-24

### Added

- **R14 rarity-weighted FTS fusion** (#45): a query whose own tokens are
  corpus-near-unique (a prose term like `fernwaerme` matching one fixture
  file) used to lose RRF fusion — flat reciprocal-rank votes let ~30
  vector-noise hits from hub code files bury the BM25 rank-1 (served at rank
  16/20; common-token variants missed the top-10 entirely). The retriever now
  measures the query's token rarity against real document frequencies
  (new `FTSStore.docCount()` / `termDocCount()`, normalised Lucene-smooth
  IDF) and adds up to +3.0 extra weight to the BM25 list **head**, decaying
  with the candidate's FTS rank. Skipped below 50 indexed rows (df stats lie
  in tiny corpora), so existing small-index behaviour is untouched. Two
  design points are load-bearing, both caught in the repro: the boost must
  decay with FTS rank (a flat whole-list boost amplified common-token matches
  deeper in the list and demoted well-ranked hits on mixed queries), and the
  ramp must reach 3.0×rarity (weaker ramps left `error code 4100 lost prime`
  at rank 7). Issue repro after the fix: `fernwaerme` 16→1,
  `Fernwaerme field notes` MISS→1, `error code 4100 lost prime` MISS→1,
  `profile F7E null modem` stays 1.

### Changed

- **Retrieval eval baseline re-recorded after R14** (95 queries). Fake
  backend: fileRecall@5 0.719→0.789, fileRecall@10 0.814→0.854, nDCG@10
  0.705→0.779, distraction@10 0.735→0.708, identifier R@5 unchanged 0.922.
  Real ONNX backend: R@5 0.707→0.818, R@10 0.789→0.879, nDCG@10 0.712→0.818,
  prose slice R@10 0.421→0.789. Known accepted cost: identifier R@10 −0.023
  on the fake backend (q30 hit→miss) versus +4 prose hits; identifier results
  are unharmed on the real embedder. New `tests/fts-rarity.test.ts` (7 tests)
  covers the df primitives, the rarity maths and a deterministic 71-chunk
  burial corpus; red before the fix, green after.

## 0.11.0 - 2026-11-23

### Added

- **`indexer.chunking: semantic-prose`** (P2-C): opt-in semantic chunking for
  heading-less unstructured prose (`.txt`, Markdown with no ATX heading).
  Paragraph units get one extra embedding pass per eligible file (unit-level
  cached, stale-dimension validated) and chunk boundaries land at
  cosine-distance breakpoints (top quartile of the file's own boundary
  distances); undersize groups merge into the closer neighbour. Files with
  headings, code, and sub-budget files are untouched, and every failure mode
  (embedder down, <3 units, length mismatch) falls back deterministically to
  the existing prose chunker. Measured neutral on this package's eval
  (95 queries, real embedder: R@5 +0.04, nDCG@10 +0.006, R@10 −0.03), so the
  default stays `legacy` — the flag targets notes-heavy workloads where
  budget packing visibly blurs topics. Flipping the flag requires a full
  reindex (unchanged-file hashes skip re-chunking).

### Changed

- **R10 reranker default `off` now carries measured evidence**: the default
  cross-encoder (`Xenova/ms-marco-MiniLM-L-6-v2`) loads fine — the original
  blockers were only the code-specialized candidates — and the real-embedder
  A/B (89 queries) is mixed within the eval tolerance: sharper top of the
  list (R@5 +0.05, bug-report R@5 +0.29, served tokens −48%) but weaker deep
  recall (cross-file R@10 0.67→0.33, prose 0.46→0.31) at ~6× query latency
  (p50 112→675 ms). README documents the numbers.
- **Retrieval eval suite extended to 95 queries** (heading-less prose fixture
  + 6 prose queries); baseline re-recorded on the default config.

## 0.10.4 - 2026-11-23

### Fixed

- **Permanent per-session `Parser.init is not a function` failures** (#29):
  `require("web-tree-sitter")` can silently return `{}` when the UMD gate at
  the end of `tree-sitter.js` never fires (jiti ESM-path evaluation), and the
  parser init cached the **rejected** promise — turning a transient cause
  into a permanent per-session failure with a re-toast on every watcher tick.
  The chunker now unwraps ESM-interop shapes, retries once after dropping the
  poisoned require-cache entry, never caches rejections (watcher reindex
  self-heals for any transient cause), and fails loud with a diagnostic
  fingerprint, shown in a longer toast slice when the cause persists.
- **Automatic indexing never stole an orphaned index lock** (#41):
  automatic (watcher / session-start) runs acquire the cross-process lock
  with a zero wait budget, and that single-shot path returned `busy` on its
  first failed create — **before** the staleness takeover (`stealIfStale`)
  was ever reached. A lock orphaned by a crashed session (dead pid, or past
  the 15-minute stale age) was therefore only ever stolen by a *manual*
  `/context-index`; background runs skipped forever while the skip counter
  climbed (`Index lock: held by pid … (2868m)`, 114 skips). Every acquire —
  including zero-budget ones — now performs a staleness pass **before**
  reporting busy, so automatic runs take over orphaned locks and self-heal,
  while still skipping instantly when the holder is alive.

## 0.10.3 - 2026-11-21

### Fixed

- **Watchdog dimension-mismatch loop**: a project whose `chunks_vec` table
  existed but was EMPTY (all rows deleted) kept its old embedding dimension,
  and the code only learned a table's dimension from its ROWS. After an
  embedder switch (e.g. Ollama `nomic-embed-text` 768-dim picked up because
  Ollama came up, vs the 384-dim local fallback), every watcher reindex died
  with `Dimension mismatch for inserted vector ... Expected 384 dimensions
  but received 768` and repeated forever — nothing ever healed the table.
  The declared dimension now comes from the table DDL (works for empty
  tables), and `ensureVecTable` re-verifies the DDL after create, so a
  stale-dimension table is dropped and rebuilt on the next ingest.
- **Mixed-dim stores**: the full-reindex migration gate now also compares
  the store's declared dimension against the embedder (not just the
  manifest's). Without this, a store rebuilt at another dim behind the
  manifest's back would wipe chunk metadata while file hashes still matched,
  silently stranding those files out of the index.
- **Embedding-cache dimension poisoning**: cache hits are now validated
  against the live embedder's dimension; a stale-dim hit is re-embedded and
  replaced instead of being ingested (which could throw the same dimension
  mismatch mid-batch or silently keep the index in the old vector space).
  Stale entries no longer count as cache hits during the transition run.

## 0.10.2 - 2026-11-15

### Added

- **Pipelined indexing batches**: batch N+1's prep (file reads, tree-sitter
  parsing) now runs inside batch N's embed wait, and batch N's sqlite ingest
  slots between the two embeds (one embed in flight at a time). Cold-start
  index time is embed-bound, so this shortens wall time meaningfully and
  shrinks the cross-process lock hold for everyone else. Manifest
  checkpointing still happens only after a batch's ingest, so interrupted
  runs resume exactly as before.
- **Lock observability**: `/context-status` (and `status_text`) now shows the
  cross-process index lock state — `held by pid N (age)` or `free` — plus a
  counter of how many indexing runs were skipped because another session
  held the lock. Why: multi-session setups could only diagnose a stuck
  holder by opening `index.lock` by hand.

### Changed

- **Async lock wait**: while a manual `/context-index` waits up to 10 s for
  another session's indexing run, pi's event loop now stays responsive
  (the poll used to block it with a synchronous sleep).
- **WAL hygiene**: every sqlite handle now sets `journal_size_limit` (32 MB)
  and each finished indexing run issues passive checkpoints on the vector,
  FTS and graph stores. Why: multi-MB embedding batches could balloon the
  `-wal` files between auto-checkpoints.

## 0.10.1 - 2026-11-15

### Fixed

- **Multiple sessions on one project no longer fail with "database is
  locked".** Three coordinated changes:
  - **All write transactions now start `BEGIN IMMEDIATE`** (previously
    deferred). A deferred read-then-write transaction fails instantly when
    another connection grabbed the write lock in between, because SQLite
    deliberately bypasses `busy_timeout` for lock upgrades (upgrading could
    deadlock). Immediate transactions queue at BEGIN and the busy timeout
    covers the wait.
  - **`busy_timeout` raised 5 s → 15 s** (env `PCE_BUSY_TIMEOUT_MS`), so a
    concurrent indexing burst from another session rides out instead of
    erroring.
  - **New cross-process index lock** (`index.lock` in the storage dir,
    `indexer/index-lock.ts`): only one session indexes at a time, which also
    stops the duplicated embedding work every session used to do on start.
    Other sessions' automatic runs skip instantly with a status line and
    retry on their next kick; manual `/context-index` waits up to 10 s
    (`PCE_INDEX_LOCK_WAIT_MS`) and then reports the skip; `/context-index
    --reset` reports the holder PID instead of failing per-file on locked
    targets. Stale locks (holder process gone, or lock older than 15 min)
    are stolen automatically, so a crashed session cannot wedge the project.
- **Manifest/session writes survive Windows file-lock blips.** The atomic
  write (tempfile + rename) used to fail the whole reindex with
  `EPERM: operation not permitted, rename …` when an antivirus scanner,
  search indexer or backup tool briefly held the temp or destination file
  open without share-delete. The rename now retries EPERM/EACCES/EBUSY
  with exponential backoff (~1.6 s budget, 8 attempts) before giving up,
  so a scanner blip no longer kills an indexing run.

## 0.10.0 - 2026-11-12

### Added

- **`/context-usage` command**: tokens, cost, and context window for the
  current session in one notification. The aggregation mirrors pi's own
  `/session` accounting (assistant messages, nested-call tool results,
  usage entries like cache warming, compaction summaries), so totals reflect
  what was actually billed, not just what is still in context.
  - **Cost**: pi's catalog cost when the provider reports one; otherwise an
    estimate at the configured `pricing.*` rates, clearly labeled `est.`.
  - Also shows context-window percentage, per-model cost split, and the
    project's savings ledger line. No footer replacement: the built-in pi
    footer keeps doing its job.
- **Dashboard "All pi sessions" table**: the Sessions tab now lists every
  pi session across all projects (the same source as pi's `/resume`
  picker) with per-session message count, tokens, and catalog cost parsed
  from each session file.
  - Why: cross-project spend was invisible: pi only shows cost for the
    current session. This answers "where did my tokens go this week?"
    without opening each project.
  - **Performance**: cost/token parsing runs only for the visible page
    (100 rows, "show more" pagination, concurrency 8) and is cached per
    file mtime+size; the session list itself is cached for 30 s, since
    pi's `listAll` reads every file header (~2.4 s for 821 sessions
    measured). Cold tab open stays a one-time cost, warm opens are
    instant.
  - Still strictly read-only: the scanner uses `SessionManager.listAll()`
    and file reads only.

## 0.9.0 - 2026-11-08

### Added

- **`pce` CLI**: standalone commands over the same engine and store as the
  extension: `pce search <query> [--top-k N] [--max-tokens N]`,
  `pce status`, `pce recall <topic>`, `pce index [--full]`, plus
  `--project <dir>`. Exit codes: `0` ok, `1` operational, `2` usage error.
  - Why: debug retrieval without starting a pi session, scripted sanity
    checks in CI, and a no-host path for power users (the CLI leg of the
    [protect-context](https://github.com/XJTLUmedia/Protect-Context) study).
  - **Ephemeral runs**: no session row, no session file, no rollup — CLI
    invocations never pollute session history, and `pce search` never
    triggers background indexing (an empty index tells you to run
    `pce index`).
  - **Packaging**: `bin: pce` → `dist/cli.js`, built by tsc at pack time
    (`prepack`, which also chmods the bin). CI asserts the tarball contains
    `dist/cli.js` and runs `node dist/cli.js --version` before publishing.
- **Decision provenance (`by=agent` / `by=owner`)**: decisions carry a new
  `authored_by` column and every `session_recall` decision hit is labeled.
  The model-callable `record_decision` writes `by=agent` (unverified); the
  new `/context-decide <decision> [--because <reason>]` command writes
  `by=owner` behind an interactive confirmation. The dashboard shows the
  authorship badge.
  - Why: a model-authored decision must never read as owner intent after
    compaction. Labels let a future session distinguish "the model decided
    once" from "the human decided this" — the trust-provenance pattern from
    protect-context.
  - **Migration**: existing rows backfill as `agent` (every write path until
    now was model-callable); nothing becomes owner authority retroactively.
  - **Minor-version note**: `session_recall` output gained a `by=` segment
    in decision lines (`[decision #12 src=manual by=agent|sid:…]`) —
    consumers that parse recall output should expect it.
- **Injection digest gate** (`src/injection-gate.ts`): keyed content-digest
  primitive so a future per-turn injection never re-injects identical text
  (protect-context's `brief_mode: "changed"` pattern). No current
  injection qualifies yet — this ships as the day-one gate for the next one.

### Fixed

- **Symlinked `pce` bins no longer exit silently**: the bin main-guard
  compared `import.meta.url` against the raw `argv[1]`, which never matches
  through the symlinks npm/pnpm create on POSIX — `pce` would print nothing
  and exit 0. It now compares real paths, with symlink regression tests.
- **`--top-k` / `--max-tokens` followed by another flag** reports
  `(missing value)` instead of misreading the next flag as a bad number.
- **README exit codes** match behavior: `pce recall` with no match is a
  normal answer (exit `0`) and prints its guidance.

## 0.8.1 - 2026-11-08

### Changed

- **CHANGELOG.md now ships in the npm tarball** — `files` previously excluded it, so pi ≥ 1.5.0's "Extension Updates" feature (which reads `CHANGELOG.md` from the installed package after an update) stayed silently off. Why: the changelog was there all along, just never installed where pi could read it. With this release pi records its version baseline; from the next release onward, release notes appear in the pi launcher under "Extension Updates".

## 0.8.0 - 2026-11-07

### Added

- **Prose section chunking**: markdown and plain text are chunked at headings instead of by tree-sitter, with the heading path carried as chunk context and paragraphs packed to the chunk budget.
  - Why: docs and prose have no functions to parse; heading-path context keeps retrieved sections self-describing.
- **Symbol-level PageRank for `related_context`**: graph traversal now orders results by symbol centrality, so hub symbols (shared types, core helpers) come before peripheral callers.
  - Why: a fixed page of graph neighbors buried the symbols most other symbols depend on.
- **Session bootstrap re-injection after compaction**: compaction removes the "where you left off" block like any other message, and the mid-run retry path (threshold/overflow recovery) never re-fires `before_agent_start`. On `session_compact` the extension resets the once-per-session gate and arms a per-request `context` hook that re-asserts a freshly regenerated bootstrap until a persisted copy is back in the conversation. Outside that armed window the hook is an O(1) no-op.
  - Why: compaction is exactly when orientation matters most, and previously exactly when it was lost; the text is regenerated, so decisions recorded mid-session still appear.
  - Pattern borrowed from [protect-context](https://github.com/XJTLUmedia/Protect-Context) (MIT).
  - 12 unit tests plus a wiring smoke test driving the real extension lifecycle through a fake `ExtensionAPI`. 312 total.
