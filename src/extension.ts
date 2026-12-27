/**
 * pi-context-engine — semantic code context for pi.
 *
 * A native port of code-context-engine (MIT, elara-labs): tree-sitter
 * indexing, hybrid vector + BM25 retrieval, chunk compression and
 * cross-session memory, exposed as pi tools and lifecycle hooks instead of
 * an MCP server.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ContextEngine, isPceConfig } from "./engine.js";
import { BOOTSTRAP_CUSTOM_TYPE, createBootstrapReinjector } from "./bootstrap-reinject.js";
import { applyContextSearchGuidance } from "./guidance.js";
import { createRepeatGuard, summarizeErrors, WATCH_WARNING_REPEAT_MS } from "./notify.js";
import { ProjectWatcher } from "./indexer/watcher.js";
import { AutomaticIndexFileLimitError } from "./indexer/pipeline.js";
import { DashboardServer } from "./dashboard/server.js";
import { estimateSessionCost, summarizeSessionUsage } from "./session-usage.js";
import { resolvePricing } from "./pricing.js";

/** Tools whose payloads are worth capturing for session timelines. */
const CAPTURED_TOOLS = new Set(["bash", "read", "edit", "write", "grep", "find", "ls"]);

/**
 * `/context-decide` argument split: `<decision> [--because <reason>]`.
 * Exported for tests (issue #32.3) — the parsing is the fiddly part of the
 * human-facing entry point; the engine-side provenance write is covered by
 * the engine tests.
 */
export function parseContextDecideArgs(raw: string): { decision: string; reason: string } {
	const input = (raw ?? "").trim();
	const split = /^(.*?)\s*--because\s*([\s\S]*)$/.exec(input);
	if (!split) return { decision: input, reason: "" };
	return { decision: (split[1] ?? "").trim(), reason: (split[2] ?? "").trim() };
}

/**
 * Delay before the session-start auto-index kicks in: long enough that pi's
 * initial render, skill loading and the user's first keystrokes win the event
 * loop, short enough that the index is warm before the agent needs it.
 */
const AUTO_INDEX_DELAY_MS = 2000;

export default function contextEngineExtension(pi: ExtensionAPI) {
	const MAX_AUTO_FILES_HINT =
		"raise indexer.max_auto_files (~/.pi-context-engine/config.yaml, or .context-engine.yaml / .pi/context-engine.yaml in the project)";

	/** One-line pause notice for /context-status and the index_status tool: the
	 * most likely question there is "why is my index not updating?" */
	const pauseNotice = (): string | null =>
		automaticIndexBlock
			? `Automatic indexing paused: workspace exceeds ${automaticIndexBlock.limit.toLocaleString()} indexable files — the index may be stale. ` +
				`Run /context-index, or ${MAX_AUTO_FILES_HINT}.`
			: null;

	/** Bracket note appended to every context_search result while the pause is
	 * active and a (possibly outdated) index is served. Without it the agent
	 * cannot tell fresh results from stale ones. */
	const staleIndexNote = (): string | null =>
		automaticIndexBlock
			? `[note: automatic indexing is paused — workspace exceeds ${automaticIndexBlock.limit.toLocaleString()} indexable files; these results may be stale. ` +
				`Run /context-index, or ${MAX_AUTO_FILES_HINT} to refresh]`
			: null;

	let engine: ContextEngine | null = null;
	let currentCwd = process.cwd();
	let promptNumber = 0;
	let lazyIndexStarted = false;
	let bootstrapSent = false;
	/** Session-scoped ui notify channel for the bootstrap reinjector's
	 *  once-per-window build-failure report (set in session_start, like
	 *  watcherNotify below; undefined when the host has no ui). */
	let uiNotify: ((msg: string, level: "info" | "warning") => void) | undefined;
	/** Footer status channel for long indexing runs (set in session_start like
	 *  uiNotify; undefined when the host has no ui). */
	let uiStatus: ((key: string, text: string | undefined) => void) | undefined;
	const INDEX_STATUS_KEY = "context-index";
	/** Show (or clear) the indexing line in pi's footer; a no-op without a UI. */
	const indexStatus = (text: string | undefined): void => uiStatus?.(INDEX_STATUS_KEY, text);

	/** Compaction recovery (see bootstrap-reinject.ts for the why): re-inject
	 *  the session bootstrap after a compaction removed it. Regenerates the
	 *  text fresh, so decisions recorded mid-session still show up. A
	 *  persistently failing build is surfaced once per armed window. */
	const bootstrapReinjector = createBootstrapReinjector(
		(cwd) => {
			const eng = engine && currentCwd === cwd ? engine : getEngine(cwd);
			return eng.bootstrapText();
		},
		{
			onBuildFailure: (err) => {
				const detail = (err instanceof Error ? err.message : String(err)).slice(0, 120);
				uiNotify?.(
					`Context bootstrap re-injection failed (${detail}) — retrying on the next request; run /context-status if this persists.`,
					"warning",
				);
			},
		},
	);
	let autoIndexTimer: NodeJS.Timeout | null = null;
	/**
	 * The background run in flight and the engine it belongs to. A run
	 * OUTLIVES its session: `session_shutdown` does not wait for it, and
	 * `session_start` replaces the engine without a shutdown in between. So
	 * "is something indexing?" is asked about the LIVE engine (`isIndexing`),
	 * never by reading this record. A plain boolean let the previous session's
	 * trailing run refuse the next session's `/context-index --reset` (issue
	 * #60). The token names one run: a later run on the same engine takes the
	 * record over, and whichever run settles first must not clear its successor.
	 */
	let inFlight: { engine: ContextEngine; token: symbol } | null = null;
	/** Begin a background run for `eng`; the returned token is what `endIndexRun` settles. */
	const beginIndexRun = (eng: ContextEngine): symbol => {
		const token = Symbol("index-run");
		inFlight = { engine: eng, token };
		return token;
	};
	/** Settle the run named by `token`. A run that was superseded leaves the record to its successor. */
	const endIndexRun = (token: symbol): void => {
		if (inFlight?.token === token) inFlight = null;
	};
	/** True while a background run of the LIVE engine `eng` is in flight. */
	const isIndexing = (eng: ContextEngine): boolean => inFlight?.engine === eng;
	let automaticIndexBlock: AutomaticIndexFileLimitError | null = null;

	/**
	 * File watcher (config `indexer.watch`, default true): a debounced change
	 * signal over the project tree. Unlike the session-start auto-index this
	 * is re-kickable — one kick per settled change burst, for the whole
	 * session. Owned by this closure, like `autoIndexTimer`: engine instances
	 * are replaced per `session_start` without a shutdown event.
	 */
	let watcher: ProjectWatcher | null = null;
	let watcherKickPending = false;
	let watcherNotify: ((msg: string, level: "info" | "warning") => void) | undefined;
	/** Swallows an unchanged watcher warning for WATCH_WARNING_REPEAT_MS. While a
	 *  cause persists every tick re-runs the same failure (same files, same worker
	 *  lookup); one toast per cause is what the user can act on. */
	const watcherWarning = createRepeatGuard(WATCH_WARNING_REPEAT_MS);

	/**
	 * Read-only web dashboard (config `dashboard.port`, 0 = free port). Owned
	 * by this closure like the watcher: it must outlive individual command
	 * invocations, reference the LIVE engine on every request (engine
	 * instances are replaced per session), and stop on session_shutdown.
	 */
	let dashboard: DashboardServer | null = null;

	/**
	 * Watcher-triggered incremental reindex. Unlike `kickBackgroundIndex` this
	 * calls `reindex({ automatic: true })` directly — the watcher must re-fire
	 * all session, not consume a one-shot. The automatic flag enforces the same
	 * workspace file budget as session-start indexing. Shares the in-flight
	 * record with the other kicks so runs never stack; a change that arrives
	 * mid-run coalesces into exactly one
	 * trailing kick, so edits made *while indexing* still land. Successful
	 * runs stay silent (the user's own edit caused them); failures — both
	 * rejections AND per-file errors resolved in `result.errors` — notify.
	 */
	const kickWatcherIndex = (eng: ContextEngine, notify?: (msg: string, level: "info" | "warning") => void) => {
		if (engine !== eng || automaticIndexBlock) return; // session moved on, or the workspace exceeds the auto budget
		if (isIndexing(eng)) {
			watcherKickPending = true;
			return;
		}
		const run = beginIndexRun(eng);
		// The fallback and error warnings below fire once per RUN, and a watcher run
		// repeats as long as its cause does. Show an unchanged warning once.
		const warnOnce = (text: string): void => {
			if (notify && watcherWarning(text)) notify(text, "warning");
		};
		void eng
			.reindex({
				automatic: true,
				// The worker thread proved unusable in this session: every later run
				// indexes on pi's own thread, which the user should know about once.
				onFallback: (reason) => warnOnce(`Context index: ${reason}`),
			})
			.then((result) => {
				// Per-file chunking/read failures RESOLVE in result.errors — mirroring
				// kickBackgroundIndex, surface them or affected files go stale silently.
				// The digest carries the first reason: a bare count ("hit 505 error(s)")
				// told the user how much went wrong and not what.
				if (engine !== eng || !notify) return; // session moved on
				if (result.errors.length > 0) {
					warnOnce(`Context index: watcher reindex hit ${summarizeErrors(result.errors)}`);
				}
			})
			.catch((err: unknown) => {
				if (engine !== eng) return;
				if (err instanceof AutomaticIndexFileLimitError) {
					pauseAutomaticIndexing(eng, err, notify);
				} else {
					const detail = (err instanceof Error ? err.message : String(err)).slice(0, 240);
					warnOnce(`Context index: watcher reindex failed (${detail})`);
				}
			})
			.finally(() => {
				endIndexRun(run);
				drainWatcherKick();
			});
	};

	/** Deliver a watcher change that arrived while a background run was in flight. */
	const drainWatcherKick = () => {
		if (!watcherKickPending) return;
		watcherKickPending = false;
		if (engine && watcher) kickWatcherIndex(engine, watcherNotify);
	};

	const stopWatcher = () => {
		watcher?.stop();
		watcher = null;
		watcherKickPending = false;
	};

	/** A stable size refusal pauses every automatic path until the next session. */
	const pauseAutomaticIndexing = (
		eng: ContextEngine,
		err: AutomaticIndexFileLimitError,
		notify?: (msg: string, level: "info" | "warning") => void,
	) => {
		if (engine !== eng) return;
		automaticIndexBlock = err;
		lazyIndexStarted = true; // a lazy search must not immediately retry the same refusal
		stopWatcher();
		notify?.(
			`Context index: automatic indexing${eng.config.indexerWatch ? " and watcher" : ""} paused. ` +
				`Workspace exceeds ${err.limit.toLocaleString()} indexable files. ` +
				`Run /context-index to index anyway, or ${MAX_AUTO_FILES_HINT}.`,
			"warning",
		);
	};

	/**
	 * (Re)point the file watcher at the live engine's project dir. Idempotent
	 * per dir (called from every `getEngine`), so a mid-session project switch
	 * re-arms the watcher exactly like the auto-index timer re-points its kick.
	 */
	const attachWatcher = (eng: ContextEngine) => {
		if (watcher && watcher.dir === eng.projectDir) return;
		stopWatcher();
		if (!eng.config.indexerWatch) return;
		// An in-project storage dir (storage.path inside the checkout) is written
		// on EVERY reindex run (manifest.save()), so its events must not be
		// accepted — otherwise each kick schedules the next one forever.
		const storageRel = path.relative(eng.projectDir, eng.storageBase);
		const storageInsideProject = storageRel !== "" && !storageRel.startsWith("..") && !path.isAbsolute(storageRel);
		const w = new ProjectWatcher(eng.projectDir, {
			// Same sets the walker enforces: any-depth + root-only semantics,
			// user additions to indexer.ignore included, case-sensitive.
			ignoreSegments: eng.config.indexerIgnore,
			ignorePaths: storageInsideProject ? [eng.storageBase] : [],
			onChange: () => {
				if (engine) kickWatcherIndex(engine, watcherNotify);
			},
			onError: (err) => {
				// E.g. Linux inotify exhaustion: degrade to session-start/lazy
				// indexing and say so once. Never crash the session.
				stopWatcher();
				watcherNotify?.(`Context index: file watcher disabled (${err.message.slice(0, 100)}) — back to session-start indexing only`, "warning");
			},
		});
		if (w.start()) watcher = w;
	};

	/**
	 * Kick the one-shot background index (session-start auto-index and the
	 * first-search lazy path share this). Never stacks: `lazyIndexStarted`
	 * guards re-entry, the in-flight record lets context_search say "still
	 * building" instead of re-kicking, and `engine.autoIndexOnce()` is
	 * itself one-shot per engine instance.
	 */
	const kickBackgroundIndex = (eng: ContextEngine, notify?: (msg: string, level: "info" | "warning") => void) => {
		if (engine !== eng || automaticIndexBlock) return;
		lazyIndexStarted = true;
		const run = beginIndexRun(eng);
		// Cold-start visibility: the first build on an empty index is the only
		// background run that can take minutes (every file gets chunked and
		// embedded), and it used to stay invisible until the completion line.
		// Announce the start so a long pause reads as "indexing", not as a hung
		// session. Warm incremental runs are NOT announced: they finish in a few
		// hundred ms and a toast on every session start would be noise.
		const announcedStart = eng.chunkCount() === 0 && notify !== undefined;
		if (announcedStart) {
			notify?.(`Context index: building the first index for ${eng.projectName}…`, "info");
			indexStatus(`Building the index for ${eng.projectName}…`);
		}
		void eng
			.autoIndexOnce({
				// Progress goes to the footer, not to toasts: one line per batch that
				// replaces the previous one.
				onProgress: announcedStart ? (msg) => indexStatus(msg) : undefined,
				onFallback: (reason) => notify?.(`Context index: ${reason}`, "warning"),
			})
			.then((result) => {
				if (!result || !notify || engine !== eng) return; // session moved on
				if (result.skippedByOtherSession) {
					// Another session on this project holds the index lock; its
					// incremental run covers the same files, so skipping is correct.
					// autoIndexOnce un-consumed its one-shot, so a later kick retries.
					notify(`Context index: another session is indexing ${eng.projectName} — skipping this run`, "info");
				} else if (result.errors.length > 0) {
					notify(`Context index: background index hit ${summarizeErrors(result.errors)}`, "warning");
				} else if (result.indexed > 0) {
					notify(`Context index updated: ${result.indexed} file(s), ${result.chunks} chunk(s)`, "info");
				} else if (announcedStart) {
					// The start toast promised feedback — close the loop even when
					// there is nothing to index (empty project), instead of leaving
					// "building…" hanging without a result.
					notify(`Context index: no files to index for ${eng.projectName}`, "info");
				}
			})
			.catch((err: unknown) => {
				// Backend init, model download and embedding failures REJECT the
				// reindex (result.errors only covers per-file errors), so without
				// this branch a failed startup index would die silently and leave
				// the lazy path burned on an empty index. Free the lazy path so a
				// later search retries (autoIndexOnce un-consumes its one-shot),
				// and surface the failure when we have a notify channel.
				if (engine !== eng) return;
				if (err instanceof AutomaticIndexFileLimitError) {
					pauseAutomaticIndexing(eng, err, notify);
					return;
				}
				lazyIndexStarted = false;
				if (notify) {
					const detail = (err instanceof Error ? err.message : String(err)).slice(0, 240);
					notify(`Context index: background indexing failed — run /context-index for details (${detail})`, "warning");
				}
			})
			.finally(() => {
				endIndexRun(run);
				// Only a run that showed a status clears it: a quiet background run must
				// not wipe the line of a manual /context-index still in flight.
				if (announcedStart) indexStatus(undefined);
				drainWatcherKick(); // a watcher change may have landed mid-run
			});
	};

	const getEngine = (cwd?: string): ContextEngine => {
		const dir = cwd ?? currentCwd;
		if (engine && engine.projectDir === fs.realpathSync(path.resolve(dir))) return engine;
		if (engine) {
			// Best-effort: a cross-project switch must not leak sqlite handles.
			void engine.shutdown().catch(() => undefined);
		}
		automaticIndexBlock = null;
		lazyIndexStarted = false;
		// Always track the live engine so `session_shutdown` closes it even when
		// a tool ran before `session_start` (tests, mid-reload edge cases).
		engine = new ContextEngine({ projectDir: dir });
		attachWatcher(engine);
		return engine;
	};

	/** Human-readable byte count for the reset report (explicit user action —
	 * the automatic guard never measures bytes by design). */
	const formatBytes = (n: number): string => {
		if (n < 1024) return `${n} B`;
		const units = ["KiB", "MiB", "GiB"];
		let v = n / 1024;
		let u = 0;
		while (v >= 1024 && u < units.length - 1) {
			v /= 1024;
			u++;
		}
		return `${v.toFixed(v >= 10 ? 0 : 1)} ${units[u]}`;
	};

	const text = (body: string, details?: unknown) => ({
		content: [{ type: "text" as const, text: body }],
		details: details ?? {},
	});

	/* ── Tools ───────────────────────────────────────────────────────────── */

	pi.registerTool({
		name: "context_search",
		label: "Context Search",
		description:
			"PREFERRED tool for ANY question about this project's code, structure or behavior: " +
			"use INSTEAD OF read, grep or find when exploring or locating code. " +
			"Returns the most relevant chunks with confidence scores (hybrid vector + BM25 index). " +
			"Reserve read for a known path you intend to edit.",
		promptSnippet: "Search the indexed codebase semantically (use instead of grep/read for exploration)",
		promptGuidelines: [
			"Use context_search before grep/read whenever you are exploring unfamiliar code or answering 'where/how' questions.",
			"expand_chunk and related_context run in codemode scripts: await tools.expand_chunk({ chunk_id }).",
		],
		parameters: Type.Object({
			query: Type.String({ description: "Natural language or identifier query" }),
			top_k: Type.Optional(Type.Integer({ description: "Max results (1-100, default 10)", minimum: 1, maximum: 100 })),
			max_tokens: Type.Optional(Type.Integer({ description: "Inline token budget (500-50000, default 8000)" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const eng = getEngine(ctx.cwd);
			const query = (params.query ?? "").trim();
			if (!query) return text("Query cannot be empty.");
			if (query.length > 10_000) return text("Query too long (max 10000 characters).");

			// Empty index: a background build may already be running (session-start
			// auto-index or an earlier search). Never stack a second run; tell the
			// caller to retry instead of blocking for a multi-minute first index.
			// `indexer.auto_index: false` disables this lazy kick too — one switch
			// for all automatic indexing.
			if (eng.chunkCount() === 0) {
				if (automaticIndexBlock) {
					return text(
						`Automatic indexing is paused for ${eng.projectName}: the workspace exceeds ` +
							`${automaticIndexBlock.limit.toLocaleString()} indexable files. ` +
							`Run /context-index to index manually, or ${MAX_AUTO_FILES_HINT}.`,
					);
				}
				if (isIndexing(eng)) {
					return text(
						`Index for ${eng.projectName} is still building in the background — retry this search in a few seconds.`,
					);
				}
				if (!eng.config.indexerAutoIndex) {
					return text(
						`Index for ${eng.projectName} is empty and indexer.auto_index is off — run /context-index (or call reindex from a codemode script) to build it.`,
					);
				}
				if (!lazyIndexStarted) {
					kickBackgroundIndex(eng);
					return text(
						`Index for ${eng.projectName} is empty — indexing started in the background. ` +
							"Retry this search in a few seconds, or run /context-index for a synchronous index.",
					);
				}
			}

			const result = await eng.search(query, { topK: params.top_k, maxTokens: params.max_tokens });
			let body = result.body;
			const nudge = eng.buildNudge();
			if (nudge) body += nudge;
			const stale = staleIndexNote();
			if (stale) body += `\n${stale}`;
			if (result.droppedLowValue > 0) {
				body +=
					"\n[note: lower-confidence results omitted — lower retrieval.marginal_ratio or retrieval.confidence_threshold to include them]";
			}
			return text(body, { inline: result.inline.length, overflow: result.overflow.length });
		},
	});

	// Codemode-only tools: registered and callable from scripts
	// (`await tools.expand_chunk({ chunk_id })`), not declared to the model, so
	// their schemas cost no prompt tokens. Each was called in at most two
	// sessions in 30 days while every session paid for it. The slash commands
	// (/context-index, /context-status) stay for the human.
	pi.registerTool({
		name: "expand_chunk",
		label: "Expand Chunk",
		description: "Get the full original source for a compressed search result.",
		exposure: "codemode",
		parameters: Type.Object({
			chunk_id: Type.String({ description: "Chunk id from a context_search result" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const chunkId = (params.chunk_id ?? "").trim();
			if (!chunkId) return text("chunk_id is required.");
			return text(await getEngine(ctx.cwd).expandChunk(chunkId));
		},
	});

	pi.registerTool({
		name: "related_context",
		label: "Related Context",
		description: "Find code related to a chunk via graph edges (imports, defines, modifies).",
		exposure: "codemode",
		parameters: Type.Object({
			chunk_id: Type.String({ description: "Chunk id from a context_search result" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const chunkId = (params.chunk_id ?? "").trim();
			if (!chunkId) return text("chunk_id is required.");
			return text(getEngine(ctx.cwd).relatedContext(chunkId));
		},
	});

	pi.registerTool({
		name: "session_recall",
		label: "Session Recall",
		description:
			"Recall past decisions, code-area notes and turn summaries by topic, across project history. " +
			"Decision hits carry provenance: `by=owner` = human-confirmed via /context-decide (owner intent); " +
			"`by=agent` = model-authored, a lead to re-check and never owner authority.",
		parameters: Type.Object({
			topic: Type.String({ description: "Topic to recall, e.g. 'auth strategy'" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			return text(await getEngine(ctx.cwd).sessionRecall(params.topic ?? ""));
		},
	});

	pi.registerTool({
		name: "session_timeline",
		label: "Session Timeline",
		description:
			"Turn summaries of a session, oldest first, each listing its captured tool calls as session_event(id=…) entry points. " +
			"Layer 2 of recall: drill into a session_recall hit.",
		parameters: Type.Object({
			session_id: Type.String({ description: "From a session_recall hit" }),
			limit: Type.Optional(Type.Integer({ description: "Max turns (default 20)", minimum: 1, maximum: 200 })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const sessionId = (params.session_id ?? "").trim();
			if (!sessionId) return text("session_id is required.");
			return text(getEngine(ctx.cwd).sessionTimeline(sessionId, params.limit ?? 20));
		},
	});

	pi.registerTool({
		name: "session_event",
		label: "Session Event",
		description:
			"Raw captured input/output of one tool event listed under a turn. Layer 3 of recall: " +
			"drill into an event id from session_timeline.",
		parameters: Type.Object({
			event_id: Type.Integer({ description: "From a session_timeline turn" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const eventId = Number(params.event_id);
			if (!Number.isFinite(eventId)) return text("event_id must be an integer.");
			return text(getEngine(ctx.cwd).sessionEvent(eventId));
		},
	});

	pi.registerTool({
		name: "record_decision",
		label: "Record Decision",
		description:
			"Record a decision (with its reason) so future sessions can recall it. " +
			"Use when you choose a library, resolve an ambiguity, or establish a convention. " +
			"Records you write are labeled `by=agent` (model-authored) in session_recall; " +
			"the human records owner-authority decisions with /context-decide (`by=owner`).",
		promptGuidelines: [
			"Call record_decision when you make a choice that a future session would otherwise have to re-derive.",
		],
		parameters: Type.Object({
			decision: Type.String({ description: "What was decided" }),
			reason: Type.String({ description: "Why — the constraint or tradeoff" }),
			related_to: Type.Optional(
				Type.Array(Type.Integer(), {
					description: "Ids of earlier decisions this one annotates — ids appear in record_decision replies ([#N]) and session_recall lines ([decision #N …])",
				}),
			),
			tags: Type.Optional(Type.Array(Type.String(), { description: "Short labels for later filtering" })),
			files: Type.Optional(Type.Array(Type.String(), { description: "Affected file paths (relative)" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const decision = (params.decision ?? "").trim();
			const reason = (params.reason ?? "").trim();
			if (!decision) return text("decision is required.");
			const stored = await getEngine(ctx.cwd).recordDecision(decision, reason, {
				relatedTo: params.related_to,
				tags: params.tags,
				files: params.files,
			});
			return text(`✓ Decision recorded: ${stored}`);
		},
	});

	pi.registerTool({
		name: "record_code_area",
		label: "Record Code Area",
		description: "Record a file you worked in, with a short description, for future session_recall.",
		parameters: Type.Object({
			file_path: Type.String({ description: "Path relative to the project root" }),
			description: Type.String({ description: "What this area does / what you changed" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const filePath = (params.file_path ?? "").trim();
			if (!filePath) return text("file_path is required.");
			await getEngine(ctx.cwd).recordCodeArea(filePath, (params.description ?? "").trim());
			return text(`✓ Code area noted: ${filePath} — ${params.description ?? ""}`);
		},
	});

	pi.registerTool({
		name: "index_status",
		label: "Index Status",
		description: "Check index health, chunk count, and token savings for this project.",
		exposure: "codemode",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const status = await getEngine(ctx.cwd).statusText();
			const pause = pauseNotice();
			return text(pause ? `${pause}\n${status}` : status);
		},
	});

	pi.registerTool({
		name: "reindex",
		label: "Reindex",
		description: "Re-index the project (incremental by default) or a single path.",
		exposure: "codemode",
		parameters: Type.Object({
			path: Type.Optional(Type.String({ description: "Restrict to one file or subtree" })),
			full: Type.Optional(Type.Boolean({ description: "Ignore the manifest and re-index everything" })),
		}),
		async execute(_toolCallId, params, _signal, onUpdate, ctx) {
			const eng = getEngine(ctx.cwd);
			const notes: string[] = [];
			onUpdate?.({
				content: [{ type: "text" as const, text: "Indexing…" }],
				details: {},
			});
			const result = await eng.reindex({
				full: params.full,
				targetPath: params.path ?? null,
				onProgress: (msg) => onUpdate?.({ content: [{ type: "text" as const, text: msg }], details: {} }),
				onFallback: (reason) => {
					notes.push(`indexed on pi's own thread — ${reason}`);
				},
			});
			const lines = [
				"✓ Re-index complete",
				`  Indexed: ${result.indexed} file(s), ${result.chunks} chunk(s)`,
			];
			for (const note of notes) lines.push(`  Note: ${note}`);
			if (result.deleted > 0) lines.push(`  Pruned stale: ${result.deleted}`);
			if (result.skipped > 0) lines.push(`  Skipped: ${result.skipped}`);
			if (result.errors.length > 0) {
				lines.push(`  Errors: ${result.errors.length}`);
				for (const err of result.errors.slice(0, 5)) lines.push(`    - ${err}`);
			}
			return text(lines.join("\n"));
		},
	});

	/* ── Commands ────────────────────────────────────────────────────────── */

	pi.registerCommand("context-index", {
		description: "Build or refresh the semantic code index: /context-index [--full] [--reset]",
		handler: async (args, ctx) => {
			const eng = getEngine(ctx.cwd);
			// --reset: delete the index through the engine (handles closed first, so
			// it works while THIS session runs — manual deletion hits locked-file
			// errors). Memory, sessions and savings survive. No auto-rebuild: the
			// next search or /context-index decides, so an oversized workspace is
			// not ambushed with a multi-minute build it just escaped.
			if (args.includes("--reset")) {
				// An explicit reset always cancels the delayed startup kick, refusal or
				// not: the timer belongs to THIS session, and leaving it armed behind a
				// refusal let it rebuild the index the user had just asked to delete
				// (issue #60).
				if (autoIndexTimer) {
					clearTimeout(autoIndexTimer);
					autoIndexTimer = null;
				}
				// A run of THIS engine still writing the index: deleting under it is
				// refused, and the user asks again once it settled. A run left over
				// from a previous session writes a different project's index and
				// must not block this one.
				if (isIndexing(eng)) {
					ctx.ui.notify(
						"Context index: indexing is in progress — run /context-index --reset again once it finishes.",
						"warning",
					);
					return;
				}
				const report = await eng.resetIndex();
				// Free the lazy kick so the next search can rebuild (guarded by the
				// same file budget as every automatic run).
				lazyIndexStarted = false;
				if (report.errors.length > 0) {
					ctx.ui.notify(
						`⚠ Index reset incomplete: ${report.errors.length} target(s) locked (${report.errors[0]}). Close other sessions on this project and run /context-index --reset again.`,
						"warning",
					);
				} else {
					ctx.ui.notify(
						`✓ Index deleted: ${report.deletedFiles} file(s), ${formatBytes(report.freedBytes)} freed — memory, sessions and savings kept. ` +
							"Run /context-index to build a fresh index.",
						"info",
					);
				}
				return;
			}
			const full = args.includes("--full");
			ctx.ui.notify(full ? "Re-indexing everything…" : "Indexing (incremental)…", "info");
			// Live progress in the footer. A large repo takes minutes, and one
			// toast followed by silence reads as a frozen session.
			indexStatus("Scanning project files…");
			let result: Awaited<ReturnType<typeof eng.reindex>>;
			try {
				result = await eng.reindex({
					full,
					onProgress: (msg) => indexStatus(msg),
					onFallback: (reason) => ctx.ui.notify(`Context index: ${reason}`, "warning"),
				});
			} finally {
				indexStatus(undefined);
			}
			if (result.skippedByOtherSession) {
				// Cross-process index lock busy (waited 10s): the other session's
				// incremental run covers the same files — report instead of stacking
				// a duplicate run behind it.
				ctx.ui.notify(
					`Skipped — another pi session is indexing ${eng.projectName}. Its run covers the same files; run /context-index again shortly if you still need this one.`,
					"warning",
				);
				return;
			}
			ctx.ui.notify(
				`Indexed ${result.indexed} file(s), ${result.chunks} chunk(s)` +
					(result.errors.length > 0 ? ` · ${result.errors.length} error(s)` : ""),
				result.errors.length > 0 ? "warning" : "info",
			);
		},
	});

	pi.registerCommand("context-status", {
		description: "Show index health and token savings for this project",
		handler: async (_args, ctx) => {
			const status = await getEngine(ctx.cwd).statusText();
			const pause = pauseNotice();
			ctx.ui.notify(pause ? `${pause}\n${status}` : status, "info");
		},
	});

	pi.registerCommand("context-savings", {
		description: "Show the per-bucket token savings ledger",
		handler: async (_args, ctx) => {
			const eng = getEngine(ctx.cwd);
			const buckets = eng.aggregateSavings();
			if (!buckets) {
				ctx.ui.notify("No memory database yet — run a search first.", "warning");
				return;
			}
			const rows = Object.entries(buckets)
				.filter(([, v]) => v.calls > 0)
				.map(([bucket, v]) => `${bucket.padEnd(22)} ${String(v.calls).padStart(5)} calls  ${(v.baseline - v.served).toLocaleString()} tokens saved`);
			const stats = eng.getStats();
			const saved = Math.max(0, stats.rawTokens - stats.servedTokens);
			const header = `${eng.projectName} · ${stats.queries} queries · ${saved.toLocaleString()} tokens saved`;
			ctx.ui.notify([header, "", ...(rows.length > 0 ? rows : ["(no bucket events yet)"])].join("\n"), "info");
		},
	});

	pi.registerCommand("context-usage", {
		description: "Show token usage, cost, and context window for the current session",
		handler: async (_args, ctx) => {
			const eng = getEngine(ctx.cwd);
			// Same accounting pi's /session and footer use: usage entries, nested-call
			// tool results, compaction summaries — everything actually billed, not
			// just what is still in context.
			const summary = summarizeSessionUsage(ctx.sessionManager.getEntries());
			const lines: string[] = [`Session usage · ${eng.projectName}`];
			const hit = summary.latestCacheHitRate === null ? "" : ` · cache hit ${summary.latestCacheHitRate.toFixed(1)}%`;
			lines.push(
				`Tokens  ↑${summary.input.toLocaleString()} in · ↓${summary.output.toLocaleString()} out · ` +
					`R ${summary.cacheRead.toLocaleString()} / W ${summary.cacheWrite.toLocaleString()} · ` +
					`${summary.totalTokens.toLocaleString()} total${hit}`,
			);
			if (summary.cost > 0) {
				lines.push(`Cost    $${summary.cost.toFixed(3)} (catalog)`);
			} else if (summary.totalTokens > 0) {
				// Some providers report no catalog cost — fall back to an estimate at
				// the configured rates, clearly labeled as such.
				try {
					const { label, pricing } = await resolvePricing(eng.config, false);
					lines.push(
						`Cost    est. $${estimateSessionCost(summary, pricing).toFixed(3)} @ ${label} rates (provider reports no cost)`,
					);
				} catch {
					lines.push("Cost    n/a (no catalog cost and no pricing available)");
				}
			} else {
				lines.push("Cost    $0 (no usage recorded yet)");
			}
			const cu = ctx.getContextUsage();
			if (cu && cu.contextWindow > 0) {
				const pct = cu.percent === null ? "?" : cu.percent.toFixed(1);
				const toks = cu.tokens === null ? "?" : cu.tokens.toLocaleString();
				lines.push(`Context ${pct}% of ${cu.contextWindow.toLocaleString()} (${toks} tokens)`);
			}
			const modelRows = Object.entries(summary.byModel).map(([key, value]) => `${key} $${value.cost.toFixed(3)}`);
			if (modelRows.length > 0) lines.push(`Models  ${modelRows.slice(0, 5).join(" · ")}`);
			lines.push(
				`Turns   ${summary.userMessages} user · ${summary.assistantMessages} assistant · ${summary.toolCalls} tool calls`,
			);
			// Savings ledger (our own accounting) — best-effort, never blocks the report.
			try {
				const stats = eng.getStats();
				const saved = Math.max(0, stats.fullFileTokens - stats.servedTokens);
				if (saved > 0) {
					lines.push(`Saved   ${saved.toLocaleString()} tokens this project (${stats.queries} queries)${await eng.costSaved(saved)}`);
				}
			} catch {
				// index not built yet — skip the savings line
			}
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.registerCommand("context-warmup", {
		description: "Pre-download the embedding (and opt-in reranker) model so the first search doesn't fetch inline",
		handler: async (_args, ctx) => {
			ctx.ui.notify("Warming up embedding model…", "info");
			const report = await getEngine(ctx.cwd).warmup();
			const parts = [`${report.backend} ${report.model} (${report.dimension} dims)`];
			// Issue #53: why the local model was picked (config vs project kind).
			if (report.resolvedReason === "config") {
				parts.push("model from config");
			} else if (report.resolvedReason) {
				parts.push(
					`auto: ${report.resolvedReason} project (code ${Math.round((report.codeRatio ?? 0) * 100)}% of files)`,
				);
			}
			// Issue #55: every extra embedding partition loaded by warmup.
			if (report.partitions && report.partitions.length > 0) {
				parts.push(
					report.partitions
						.map((p) => `partition ${p.model} (${p.dimension} dims, ${p.vectors.toLocaleString()} vectors)`)
						.join(" · "),
				);
			}
			if (report.reranker) {
				parts.push(report.rerankerReady ? `reranker ${report.reranker} ready` : `reranker ${report.reranker} FAILED: ${report.rerankerError}`);
			}
			ctx.ui.notify(
				`✓ Warmup complete: ${parts.join(" · ")}`,
				report.reranker && !report.rerankerReady ? "warning" : "info",
			);
		},
	});

	pi.registerCommand("context-decide", {
		description:
			"Record an owner decision: /context-decide <decision> [--because <reason>] — asks for interactive confirmation, stored as by=owner (human intent), unlike the model's record_decision (by=agent)",
		handler: async (args, ctx) => {
			const { decision, reason } = parseContextDecideArgs(args ?? "");
			if (!decision) {
				ctx.ui.notify(
					"Usage: /context-decide <decision> [--because <reason>] — the reason is what future sessions need to judge whether the decision still holds.",
					"warning",
				);
				return;
			}
			// Issue #32.3 provenance: commands run on the human input path, but
			// that is a convention, not an enforced boundary (the SDK can list
			// commands for invocation). The interactive confirmation closes the
			// gap: whoever triggered the command, a human at the TUI must approve
			// before `authored_by = owner` is written.
			const confirmed = await ctx.ui.confirm(
				"Owner decision",
				`Record as by=owner (trusted as human intent in session_recall)?\n${decision}${reason ? `\nbecause: ${reason}` : ""}`,
			);
			if (!confirmed) {
				ctx.ui.notify("Owner decision not recorded (cancelled).", "info");
				return;
			}
			const stored = await getEngine(ctx.cwd).recordDecision(decision, reason, { authoredBy: "owner" });
			ctx.ui.notify(`✓ Owner decision recorded: ${stored}`, "info");
		},
	});

	pi.registerCommand("context-dashboard", {
		description: "Open the read-only web dashboard (index health, files, sessions, memory, savings) in your browser",
		handler: async (_args, ctx) => {
			const openBrowser = (url: string): void => {
				const cmd = process.platform === "win32" ? "cmd.exe" : process.platform === "darwin" ? "open" : "xdg-open";
				const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
				try {
					spawn(cmd, args, { detached: true, stdio: "ignore" }).unref();
				} catch {
					// best-effort: the URL is printed either way
				}
			};
			let url = dashboard?.url ?? null;
			if (!dashboard || !url) {
				const eng = getEngine(ctx.cwd);
				dashboard = new DashboardServer();
				try {
					url = await dashboard.start({
						engine: () => engine,
						indexing: () => engine !== null && isIndexing(engine),
						port: eng.config.dashboardPort,
					});
				} catch (err) {
					dashboard = null;
					ctx.ui.notify(
						`⚠ Dashboard failed to start: ${err instanceof Error ? err.message : String(err)}. ` +
							`If dashboard.port is set, another process may be using it.`,
						"warning",
					);
					return;
				}
			}
			openBrowser(url);
			ctx.ui.notify(
				`✓ Dashboard: ${url} (read-only, localhost only — stops when this session ends)`,
				"info",
			);
		},
	});

	/* ── Lifecycle hooks (replace upstream's curl-based hooks) ───────────── */

	pi.on("session_start", async (_event, ctx) => {
		currentCwd = ctx.cwd;
		automaticIndexBlock = null;
		engine = new ContextEngine({ projectDir: ctx.cwd });
		engine.startBackgroundWork();
		lazyIndexStarted = false;
		bootstrapSent = false;
		bootstrapReinjector.reset();
		watcherNotify = ctx.hasUI ? (msg, level) => ctx.ui.notify(msg, level) : undefined;
		// A new session starts with a clean slate: the same warning is news again.
		watcherWarning.reset();
		uiNotify = watcherNotify;
		uiStatus = ctx.hasUI && typeof ctx.ui.setStatus === "function" ? (key, text) => ctx.ui.setStatus(key, text) : undefined;
		// (Re)arm the file watcher for this session: fresh notify channel, and
		// config may have changed since the last session. No-op when
		// `indexer.watch` is off.
		stopWatcher();
		attachWatcher(engine);
		if (autoIndexTimer) {
			clearTimeout(autoIndexTimer);
			autoIndexTimer = null;
		}
		// Auto-index (config `indexer.auto_index`): kick an incremental reindex
		// shortly after the session is ready, so the agent never discovers an
		// empty or stale index mid-task. Incremental runs are cheap when nothing
		// changed (walk + hash only); the pipeline lock serializes this with a
		// manual /context-index or a lazy search-triggered run. Errors surface as
		// a notification, never as a session failure.
		if (engine.config.indexerAutoIndex) {
			const eng = engine;
			autoIndexTimer = setTimeout(() => {
				autoIndexTimer = null;
				if (lazyIndexStarted) return; // a search already kicked a background index
				if (engine !== eng) {
					// getEngine switched projects mid-delay (a tool ran with a
					// different cwd): index the LIVE engine instead of the retired
					// one, so the new project still gets its warmup instead of
					// waiting for an unlucky lazy kick.
					if (engine) {
						kickBackgroundIndex(engine, (msg, level) => {
							if (ctx.hasUI) ctx.ui.notify(msg, level);
						});
					}
					return;
				}
				kickBackgroundIndex(eng, (msg, level) => {
					if (ctx.hasUI) ctx.ui.notify(msg, level);
				});
			}, AUTO_INDEX_DELAY_MS);
			autoIndexTimer.unref?.();
		}
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType !== "user") return;
		const eng = getEngine(ctx.cwd);
		promptNumber = eng.recordPrompt(event.prompt ?? "");
		eng.enqueueTurnCompression(promptNumber);

		// Query-formulation guidance for context_search: gated on the tool being
		// active and on `guidance.enabled` (config), so prompt-lean setups pay
		// nothing. Section, not a forced prompt override: pi diffs it like any
		// other section and the transcript stays stable.
		applyContextSearchGuidance(event.systemPromptOptions, eng.config.guidanceEnabled);

		// First prompt of the session: inject a compact "where you left off"
		// block as a non-displayed custom message (upstream's SessionStart hook).
		if (!bootstrapSent) {
			bootstrapSent = true;
			try {
				const bootstrap = await eng.bootstrapText();
				// The persisted copy makes per-request re-assertion unnecessary
				// from this point on: disarm DETERMINISTICALLY here rather than
				// relying on the next `context` event to observe the copy (which
				// depends on host ordering). A failed build above keeps us armed
				// — no persisted copy landed, so the retry window stays open.
				bootstrapReinjector.reset();
				return {
					message: {
						customType: BOOTSTRAP_CUSTOM_TYPE,
						content: bootstrap,
						display: false,
					},
				};
			} catch {
				return;
			}
		}
		return;
	});

	// Compaction dropped the persisted bootstrap message. Reset the
	// once-per-session gate so the next user prompt injects a fresh copy via
	// before_agent_start, and arm the per-request re-assertion for the mid-run
	// retry path: overflow/threshold recovery resumes the turn through
	// agent_start, where before_agent_start never fires (all compaction
	// reasons are handled the same way — the block is gone either way).
	pi.on("session_compact", async (_event, _ctx) => {
		bootstrapSent = false;
		bootstrapReinjector.arm();
	});

	// Per-request re-assertion while armed (see bootstrap-reinject.ts). With
	// no pending re-injection this is an O(1) no-op; while armed the block is
	// rebuilt per request, so a decision recorded after the compaction is
	// included. Once before_agent_start lands a persisted copy (next user
	// prompt), the persisted-check disarms the reinjector.
	pi.on("context", async (event, ctx) => {
		if (!bootstrapReinjector.armed) return;
		return bootstrapReinjector.handle(ctx.cwd, event.messages);
	});

	pi.on("tool_result", async (event, ctx) => {
		if (!CAPTURED_TOOLS.has(event.toolName)) return;
		if (isPceConfig(String(event.input?.["file_path"] ?? event.input?.["path"] ?? ""))) return;
		const eng = getEngine(ctx.cwd);
		const output = event.content
			.filter((c): c is { type: "text"; text: string } => c.type === "text")
			.map((c) => c.text)
			.join("\n");
		eng.recordToolEvent(event.toolName, JSON.stringify(event.input ?? {}), output.slice(0, 1500), promptNumber);
	});

	pi.on("session_shutdown", async () => {
		if (autoIndexTimer) {
			clearTimeout(autoIndexTimer);
			autoIndexTimer = null;
		}
		stopWatcher();
		watcherNotify = undefined;
		uiNotify = undefined;
		uiStatus = undefined;
		automaticIndexBlock = null;
		if (dashboard) {
			const d = dashboard;
			dashboard = null;
			await d.stop().catch(() => undefined);
		}
		await engine?.shutdown().catch(() => undefined);
		engine = null;
	});
}
