/**
 * Engine — the stateful core behind every tool. Owns the storage backend,
 * embedder, memory db, session capture and savings accounting. Port of the
 * non-MCP parts of upstream `integration/mcp_server.py` (MIT).
 */
import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";
import { loadConfigForProject, resolveOllamaUrl } from "./config.js";
import { atomicWriteText, epochSeconds, humaniseRelativeTime, projectStorageDir, sha256Hex } from "./utils.js";
import { LocalBackend } from "./storage/local-backend.js";
import { Embedder, selectBackend, resolveEmbedThreads } from "./indexer/embedder.js";
import {
	computeProjectProfile,
	partitionModels,
	partitionTableName,
	resolveLocalModel,
	type ProjectProfile,
	type ResolvedLocalModel,
} from "./indexer/model-resolver.js";
import { Manifest } from "./indexer/manifest.js";
import { HybridRetriever } from "./retrieval/retriever.js";
import { LocalReranker } from "./retrieval/reranker.js";
import { assessQuery, type QueryAssessment } from "./retrieval/confidence.js";
import { QueryParser } from "./retrieval/query-parser.js";
import { Compressor } from "./compression/compressor.js";
import { MemoryDb, memoryDbPath, scrubPii, setPiiRedaction, type Bucket } from "./memory/db.js";
import { SessionCapture } from "./memory/session-capture.js";
import { drainOne, enqueueSessionRollup, enqueueTurn, type CompressionDeps } from "./memory/compressor.js";
import { compress, expand, compressWithCounts, DEFAULT_LEVEL } from "./memory/grammar.js";
import { cosine } from "./memory/extractive.js";
import { AutomaticIndexFileLimitError, collectProjectRelPaths, runIndexing, withPipelineLock, type IndexResult, type IndexRuntime } from "./indexer/pipeline.js";
import { runIndexingOffloaded } from "./indexer/offload.js";
import { acquireIndexLock, readIndexLockState } from "./indexer/index-lock.js";
import { getModelPricing } from "./pricing.js";
import type { Chunk } from "./types.js";

const CHARS_PER_TOKEN = 4;
const JSON_CHARS_PER_TOKEN = 6;
const MAX_QUERY_CHARS = 10_000;
const MAX_TOP_K = 100;
const SESSION_RECALL_WINDOW = 50;
const SESSION_RECALL_MIN_SIM = 0.55;
const FTS_RECALL_LIMIT = 100;
const VEC_RECALL_K = 30;
const RRF_K = 60;
const TLDR_TOP_N = 10;
const RECALL_DISPLAY_CAP_DEFAULT = 7;
const EVENT_PAYLOAD_READ_CAP = 4_000;
/** Most tool-event rows `sessionTimeline` lists under one turn. Same ratio as
 * the dashboard's `MemoryDb.sessionDetail` (20 events per turn): a 200-turn
 * timeline stays under 4,000 rows and one runaway turn cannot flood the
 * layer-2 overview. A turn with more events says how many are not listed. */
export const TIMELINE_EVENTS_PER_TURN = 20;

/** One turn's tool events as `sessionTimeline` lists them. */
interface TimelineTurnEvents {
	listed: { id: number; toolName: string; hasPayload: boolean }[];
	/** Events captured for the turn, listed or not. */
	total: number;
}

/** Files this extension itself creates — never worth returning as "code". */
const PCE_CONFIG_PREFIXES = [".pi/", ".mcp.json", ".context-engine.yaml"];
const PCE_CONFIG_FILES = new Set(["AGENTS.md"]);

export function isPceConfig(filePath: string): boolean {
	if (PCE_CONFIG_FILES.has(filePath)) return true;
	return PCE_CONFIG_PREFIXES.some((p) => filePath.startsWith(p));
}

export function countTokens(text: string): number {
	return Math.max(1, Math.floor(text.length / CHARS_PER_TOKEN));
}

const FTS_STOP_WORDS = new Set([
	"a", "an", "the", "this", "that", "these", "those", "some", "any",
	"no", "all", "both", "each", "every", "other", "another", "such",
	"is", "are", "was", "were", "be", "been", "being", "am",
	"have", "has", "had", "having",
	"do", "does", "did", "doing", "done",
	"will", "would", "shall", "should", "can", "could", "may", "might",
	"must", "ought",
	"i", "we", "you", "he", "she", "it", "they", "me", "us", "him", "her",
	"them", "my", "our", "your", "his", "its", "their", "mine", "ours",
	"yours", "hers", "theirs",
	"of", "in", "on", "at", "to", "for", "with", "by", "from", "as",
	"into", "onto", "upon", "about", "above", "below", "under", "over",
	"between", "among", "through", "during", "before", "after", "since",
	"until", "while", "and", "or", "but", "nor", "so", "if", "than",
	"then", "because", "though", "although", "unless",
	"how", "what", "when", "where", "which", "who", "whom", "whose",
	"why", "here", "there",
	"just", "only", "even", "also", "very", "too", "still", "now",
	"today", "tomorrow", "yesterday",
	"get", "got", "make", "made", "go", "went", "see", "saw", "let",
]);

export function stripStopWords(topic: string): string {
	const tokens = topic.split(/\s+/).filter(Boolean);
	const content = tokens.filter((t) => !FTS_STOP_WORDS.has(t.toLowerCase()));
	return content.length > 0 ? content.join(" ") : topic;
}

function ftMatchQuery(topic: string): string {
	const content = stripStopWords(topic).split(/\s+/).filter(Boolean);
	if (content.length === 0) return "";
	return content.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
}

/** Set equality helper for the post-reindex embedder reset (issue #55). */
function setsEqual(a: Set<string>, b: Set<string>): boolean {
	if (a.size !== b.size) return false;
	for (const x of a) if (!b.has(x)) return false;
	return true;
}

/** Reciprocal rank fusion of ranked string lists, deduping on content key. */
export function rrfMerge(rankedLists: string[][], top: number): string[] {
	const scores = new Map<string, number>();
	const reprForKey = new Map<string, string>();
	for (const items of rankedLists) {
		items.forEach((item, rank) => {
			const key = contentKey(item);
			scores.set(key, (scores.get(key) ?? 0) + 1 / (RRF_K + rank + 1));
			const existing = reprForKey.get(key);
			if (existing === undefined || (item.length > existing.length && item.includes(" · "))) {
				reprForKey.set(key, item);
			}
		});
	}
	return [...scores.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, top)
		.map(([key]) => reprForKey.get(key)!);
}

const TAG_PREFIX_RE = /^\[[^\]]*\]\s*/;
const AFFORDANCE_TAIL_RE = /\s*·\s+(?:just now|\d+[mhdy]o? ago|\d+[mhd] ago)(?:\s*·\s+→\s+session_(?:timeline|event)\([^)]*\))?\s*$/;

/** Stable dedup key: strips tag prefix, affordance tail, and articles. */
export function contentKey(text: string): string {
	let body = text.replace(TAG_PREFIX_RE, "");
	body = body.replace(AFFORDANCE_TAIL_RE, "");
	return compress(body.trim(), "lite");
}

export interface SessionStats {
	queries: number;
	rawTokens: number;
	servedTokens: number;
	fullFileTokens: number;
	/** Times an indexing run was skipped because another session held the index lock. */
	crossProcessSkips?: number;
}

export interface EngineOptions {
	projectDir: string;
	config?: Config;
	/** Test seam: reuse an existing backend/embedder/reranker instead of
	 * auto-detecting. `backend` may be nulled by resetIndex — the pipeline
	 * then constructs a fresh one. Issue #55: `partitionEmbedders` maps a
	 * partition model id to its embedder so partition tests never download. */
	runtime?: IndexRuntime<LocalReranker>;
	/** Read-only CLI usage (issue #32.4): no session snapshot/row, no rollup
	 * on shutdown, so `pce ...` runs never pollute the project's session
	 * history (session lists, recall candidates, dashboard). */
	ephemeral?: boolean;
	/**
	 * Run indexing on the worker thread when the package ships a usable one
	 * (the default; `indexer.offload` in config). The CLI turns it off: a
	 * dedicated process gains nothing from a second thread.
	 */
	offloadIndexing?: boolean;
}

/** Issue #11 (upstream warmup): what /context-warmup resolved + cached. */
export interface WarmupReport {
	backend: string;
	model: string;
	dimension: number;
	/** Issue #53: how the local model was picked — explicit config (incl.
	 * legacy "local") or the project profile verdict. */
	resolvedReason?: "config" | "code" | "prose";
	/** Issue #53: project code-file share behind an auto pick. */
	codeRatio?: number;
	/**
	 * Issue #55: every extra embedding partition loaded by warmup, with the
	 * model, its dimension and how many vectors live in its table. Empty when
	 * no partitions are configured (or the backend serves one model).
	 */
	partitions?: { table: string; model: string; dimension: number; vectors: number }[];
	/** Present only when retrieval.rerank is "local". */
	reranker?: string;
	rerankerReady?: boolean;
	rerankerError?: string;
}

/** R13: cheap keyword extraction for decision tags (no LLM): distinctive
 * lowercased tokens, stopwords stripped, longest first for stability. */
const KEYWORD_STOPWORDS = new Set([
	"the", "and", "for", "with", "that", "this", "from", "into", "use", "using", "was", "are",
	"when", "then", "than", "will", "shall", "should", "would", "could", "have", "has", "been",
	"because", "since", "given", "instead", "only", "also", "just", "like", "over", "under",
]);
function keywordsOf(text: string, max = 5): string[] {
	const tokens = text
		.toLowerCase()
		.replace(/[^a-z0-9_.-]+/g, " ")
		.split(" ")
		.filter((w) => w.length >= 4 && !KEYWORD_STOPWORDS.has(w));
	return [...new Set(tokens)].sort((a, b) => b.length - a.length).slice(0, max);
}

export class ContextEngine {
	readonly projectDir: string;
	readonly projectName: string;
	readonly storageBase: string;
	config: Config;
	private injectedRuntime: IndexRuntime<LocalReranker> | undefined;
	private backendInstance: LocalBackend | null = null;
	private embedderInstance: Embedder | null = null;
	/** Issue #53: memoized local-model resolution (profile + config), shared
	 * by getEmbedder and warmup; reset when a reindex changes the model. */
	private embeddingResolution: ResolvedLocalModel | null = null;
	/**
	 * Issue #55: query-side embedders for the extra partitions, keyed by
	 * vector table. Loaded lazily from the models the manifest actually used
	 * (plus configured partitions); dropped after a reindex that changed the
	 * model set so the next search reloads what the index now holds.
	 */
	private partitionEmbedders: Map<string, Embedder> | null = null;
	/** Model ids behind partitionEmbedders (the table name is a one-way hash). */
	private partitionModelsLoaded: string[] = [];
	private retrieverInstance: HybridRetriever | null = null;
	private rerankerInstance: LocalReranker | null = null;
	private compressorInstance: Compressor | null = null;
	private memoryInstance: MemoryDb | null = null;
	private memoryFailed = false;
	readonly sessionCapture: SessionCapture;
	sessionId: string;
	private stats: SessionStats;
	private statsPath: string;
	private drainTimer: NodeJS.Timeout | null = null;
	draining = false;
	private searchesSinceDecision = 0;
	private hasRecordedDecision = false;
	private vecBackfillStarted = false;
	private autoIndexDone = false;
	private readonly ephemeral: boolean;
	private readonly offloadIndexingEnabled: boolean;
	/** Set once the worker proved unusable in this session; see canOffloadIndexing. */
	private offloadUnavailable: string | null = null;

	constructor(options: EngineOptions) {
		this.projectDir = fs.realpathSync(path.resolve(options.projectDir));
		this.projectName = path.basename(this.projectDir);
		this.config = options.config ?? loadConfigForProject(this.projectDir);
		this.injectedRuntime = options.runtime;
		if (options.runtime) {
			this.backendInstance = options.runtime.backend ?? null;
			this.embedderInstance = options.runtime.embedder;
		}
		this.storageBase = projectStorageDir(this.config.storagePath, this.projectDir);
		fs.mkdirSync(this.storageBase, { recursive: true });
		setPiiRedaction(this.config.memoryRedactPii);
		this.sessionCapture = new SessionCapture(path.join(this.storageBase, "sessions"));
		this.ephemeral = options.ephemeral ?? false;
		this.offloadIndexingEnabled = options.offloadIndexing ?? true;
		// Ephemeral engines have no session to record against; sessionId stays
		// empty and every session-keyed write no-ops (active.get("") → null).
		this.sessionId = this.ephemeral ? "" : this.sessionCapture.startSession(this.projectName);
		this.statsPath = path.join(this.storageBase, "stats.json");
		this.stats = this.loadStats();
	}

	// ── Lazy resources ────────────────────────────────────────────────────

	get backend(): LocalBackend {
		this.backendInstance ??= new LocalBackend(this.storageBase);
		return this.backendInstance;
	}

	private async getEmbedder(): Promise<Embedder> {
		if (!this.embedderInstance) {
			const resolved = await this.resolveEmbeddingModel();
			const impl = await selectBackend({
				model: resolved.model,
				ollamaModel: this.config.ollamaEmbedModel,
				ollamaUrl: resolveOllamaUrl(this.config),
				threads: resolveEmbedThreads(this.config.indexerEmbedThreads),
			});
			this.embedderInstance = new Embedder(impl);
		}
		return this.embedderInstance;
	}

	/**
	 * Resolve the LOCAL embedding model for this project (issue #53): the
	 * manifest profile after the first index, a live walk before it. This is
	 * the SAME resolveLocalModel the indexing pipeline uses, fed the same
	 * persisted profile, so the query and index sides can never disagree.
	 * Pure resolution — no backend init, no model download — so it is safe to
	 * call from tests and the dashboard.
	 */
	async resolveEmbeddingModel(): Promise<ResolvedLocalModel> {
		if (!this.embeddingResolution) {
			const wanted = this.config.embeddingModel.trim();
			const explicit = wanted !== "" && wanted !== "auto";
			let profile: ProjectProfile | null = null;
			// An explicit model ignores the profile — skip the manifest read and
			// the project walk entirely.
			if (!explicit) {
				profile = new Manifest(path.join(this.storageBase, "manifest.json")).embeddingProfile;
				if (!profile) {
					try {
						profile = computeProjectProfile(
							await collectProjectRelPaths(this.projectDir, this.config),
							this.config.embeddingCodeRatio,
						);
					} catch {
						profile = null; // unreadable walk: fall back to the prose default
					}
				}
			}
			this.embeddingResolution = resolveLocalModel({ config: this.config, profile });
		}
		return this.embeddingResolution;
	}

	async getRetriever(): Promise<HybridRetriever> {
		if (!this.retrieverInstance) {
			this.retrieverInstance = new HybridRetriever(this.backend, await this.getEmbedder(), {
				expandContext: this.config.retrievalExpandContext,
				autoElaborate: this.config.retrievalAutoElaborate,
				reranker: this.getReranker(),
				partitionEmbedders: await this.getPartitionEmbedders(),
			});
		}
		return this.retrieverInstance;
	}

	/**
	 * Issue #55: query-side embedders for every extra partition, keyed by
	 * vector table. The model set is the union of what the manifest says the
	 * index was embedded with (file_models) and what config currently names,
	 * filtered to tables that actually exist with at least one vector — so a
	 * partition removed from config is not loaded, and a configured one with
	 * nothing indexed yet costs nothing. The default model is served by the
	 * default embedder and never duplicated here. Injected test runtimes may
	 * pre-seed the map (no model download); otherwise selectBackend loads each
	 * model on demand and memoises it.
	 */
	private async getPartitionEmbedders(): Promise<Map<string, Embedder>> {
		if (this.partitionEmbedders) return this.partitionEmbedders;
		const out = new Map<string, Embedder>();
		this.partitionEmbedders = out;
		const defaultEmbedder = await this.getEmbedder();
		// Ollama path unchanged: one backend, one model, partitions ignored.
		if (defaultEmbedder.backendName !== "local") return out;
		const models = new Set<string>([
			...Object.values(new Manifest(path.join(this.storageBase, "manifest.json")).fileModelsReadonly),
			...partitionModels(this.config.embeddingPartitions),
		]);
		models.delete(defaultEmbedder.modelName);
		for (const model of models) {
			const table = partitionTableName(model);
			if (this.backend.vecPartitionCount(table) === 0) continue;
			const injected = this.injectedRuntime?.partitionEmbedders?.get(model);
			const embedder =
				injected ??
				new Embedder(await selectBackend({ model, threads: resolveEmbedThreads(this.config.indexerEmbedThreads) }));
			out.set(table, embedder);
			this.partitionModelsLoaded.push(model);
		}
		return out;
	}

	/**
	 * The opt-in local reranker, or null when reranking is off. Memoized so
	 * /context-warmup loads the SAME instance the retriever later searches
	 * with — the model stays warm across the command boundary.
	 */
	private getReranker(): LocalReranker | null {
		if (this.config.retrievalRerank !== "local") return null;
		this.rerankerInstance ??= this.injectedRuntime?.reranker ?? new LocalReranker(this.config.retrievalRerankModel);
		return this.rerankerInstance;
	}

	/**
	 * Warm the model caches (issue #11, upstream elara-labs#168): resolve +
	 * download + dimension-probe the embedding backend, and — when the opt-in
	 * local reranker is configured — its cross-encoder too. Unlike a reindex
	 * on an empty or fully up-to-date repo (which never initializes the
	 * embedder and therefore never touches the network), this guarantees the
	 * models are cached, so the first search or index doesn't pay the fetch
	 * inline. Ollama pulls ride the existing ensureModel() path.
	 */
	async warmup(): Promise<WarmupReport> {
		const embedder = await this.getEmbedder();
		const report: WarmupReport = {
			backend: embedder.backendName,
			model: embedder.modelName,
			dimension: embedder.dimension,
		};
		// Issue #53: surface why the local model was picked (config vs project
		// kind) — the report already names the model itself.
		if (this.embeddingResolution) {
			report.resolvedReason = this.embeddingResolution.reason;
			if (this.embeddingResolution.reason !== "config") {
				report.codeRatio = this.embeddingResolution.codeRatio;
			}
		}
		// Issue #55: load every partition the index (or config) needs and list
		// each with its vector count, so warmup pre-caches ALL models a query
		// will embed with — not just the default one.
		const partitions = await this.getPartitionEmbedders();
		if (partitions.size > 0) {
			const counts = this.backend.vecPartitionCounts();
			report.partitions = [...partitions].map(([table, emb]) => ({
				table,
				model: emb.modelName,
				dimension: emb.dimension,
				vectors: counts[table] ?? 0,
			}));
		}
		const reranker = this.getReranker();
		if (reranker) {
			report.reranker = reranker.model;
			report.rerankerReady = await reranker.warm();
			if (!report.rerankerReady) report.rerankerError = reranker.loadError ?? "unknown error";
		}
		return report;
	}

	async getCompressor(): Promise<Compressor> {
		if (!this.compressorInstance) {
			this.compressorInstance = new Compressor(
				resolveOllamaUrl(this.config),
				this.config.compressionModel,
				this.backend,
			);
		}
		return this.compressorInstance;
	}

	/** Memory db, or null when it can't be opened (recall degrades to JSON sessions). */
	getMemory(): MemoryDb | null {
		if (this.memoryInstance) return this.memoryInstance;
		if (this.memoryFailed) return null;
		try {
			this.memoryInstance = new MemoryDb(memoryDbPath(this.storageBase));
			this.ensureSessionRow();
			return this.memoryInstance;
		} catch {
			this.memoryFailed = true;
			return null;
		}
	}

	private ensureSessionRow(): void {
		// Ephemeral engines (pce CLI) have no session: skipping keeps a `""`
		// row out of the sessions table the moment recall/savings open memory.
		if (this.ephemeral || !this.memoryInstance) return;
		const epoch = epochSeconds();
		this.memoryInstance.db
			.prepare(
				"INSERT OR IGNORE INTO sessions (id, project, started_at_epoch, started_at, status) VALUES (?, ?, ?, ?, 'active')",
			)
			.run(this.sessionId, this.projectName, epoch, new Date(epoch * 1000).toISOString());
	}

	// ── Stats / savings ───────────────────────────────────────────────────

	private loadStats(): SessionStats {
		try {
			if (fs.existsSync(this.statsPath)) {
				const data = JSON.parse(fs.readFileSync(this.statsPath, "utf-8")) as Partial<SessionStats>;
				return {
					queries: data.queries ?? 0,
					rawTokens: data.rawTokens ?? 0,
					servedTokens: data.servedTokens ?? 0,
					fullFileTokens: data.fullFileTokens ?? 0,
					crossProcessSkips: data.crossProcessSkips ?? 0,
				};
			}
		} catch {
			// fall through to defaults
		}
		return { queries: 0, rawTokens: 0, servedTokens: 0, fullFileTokens: 0, crossProcessSkips: 0 };
	}

	private saveStats(): void {
		try {
			atomicWriteText(this.statsPath, JSON.stringify(this.stats));
		} catch {
			// stats are best-effort
		}
	}

	getStats(): SessionStats {
		return { ...this.stats };
	}

	recordBucket(bucket: Bucket, baseline: number, served: number, meta?: Record<string, unknown>): void {
		const memory = this.getMemory();
		memory?.recordSavings(bucket, baseline, served, meta);
	}

	/** Split a retrieval into the retrieval + chunk_compression buckets. */
	recordQuery(rawTokens: number, servedTokens: number, fullFileTokens: number): void {
		this.stats.queries += 1;
		this.stats.rawTokens += rawTokens;
		this.stats.servedTokens += servedTokens;
		this.stats.fullFileTokens += fullFileTokens;
		if (fullFileTokens > 0) this.recordBucket("retrieval", fullFileTokens, rawTokens);
		if (rawTokens > 0) this.recordBucket("chunk_compression", rawTokens, servedTokens);
		this.saveStats();
	}

	aggregateSavings(): Record<Bucket, { baseline: number; served: number; calls: number }> | null {
		return this.getMemory()?.aggregateSavings() ?? null;
	}

	// ── Index status / reindex ────────────────────────────────────────────

	chunkCount(): number {
		return this.backend.countChunks();
	}

	/**
	 * Delete this project's index (manifest, vector/FTS/graph stores, embedding
	 * cache) while keeping memory, sessions and the savings ledger — those are
	 * user history, not index state. Handles are closed BEFORE deletion:
	 * Windows refuses to delete files with open sqlite handles, which is why
	 * manually deleting the storage dir fails while a session is running.
	 * Queues behind in-flight and queued pipeline runs, and holds the same lock
	 * during deletion so a later reindex cannot race the reset.
	 * Errors are reported per target (e.g. another session holding a handle)
	 * instead of failing the whole reset.
	 */
	async resetIndex(): Promise<{ deletedFiles: number; freedBytes: number; errors: string[] }> {
		return withPipelineLock(this.storageBase, async () => {
			// Cross-process gate: deleting db files out from under another
			// session's indexing run just fails per-file with locked-target
			// errors. Detect the holder up front and report precisely instead.
			const acquired = await acquireIndexLock(this.storageBase, 0);
			if ("busy" in acquired) {
				const holder = acquired.busy.holderPid != null ? ` (pid ${acquired.busy.holderPid})` : "";
				return {
					deletedFiles: 0,
					freedBytes: 0,
					errors: [
						`index lock held by another session${holder} — wait for its indexing to finish, then run /context-index --reset again`,
					],
				};
			}
			try {
				return await this.resetIndexLocked();
			} finally {
				acquired.lock.release();
			}
		});
	}

	private async resetIndexLocked(): Promise<{ deletedFiles: number; freedBytes: number; errors: string[] }> {
		try {
			this.backendInstance?.close();
		} catch {
			// already closed
		}
		this.backendInstance = null;
		this.retrieverInstance = null;
		// Mutate the runtime object rather than replacing it: reindex calls that
		// were queued behind this reset captured the same object and must see the
		// closed backend dropped before they execute. Embedder and reranker
		// survive: they hold no files.
		if (this.injectedRuntime) this.injectedRuntime.backend = null;
		// A reset index may be rebuilt by the next automatic kick.
		this.autoIndexDone = false;
		let deletedFiles = 0;
		let freedBytes = 0;
		const errors: string[] = [];
		const countAndDelete = (target: string): void => {
			let stat: fs.Stats;
			try {
				stat = fs.statSync(target);
			} catch {
				return; // not there — nothing to free
			}
			let files = 0;
			let bytes = 0;
			const measure = (p: string, s: fs.Stats): void => {
				if (s.isDirectory()) {
					for (const entry of fs.readdirSync(p)) {
						const child = path.join(p, entry);
						try {
							measure(child, fs.statSync(child));
						} catch {
							// raced away between readdir and stat
						}
					}
					return;
				}
				files++;
				bytes += s.size;
			};
			try {
				measure(target, stat);
				fs.rmSync(target, { recursive: true, force: true });
				// Only report bytes actually released; a locked target must not
				// inflate the success report when rmSync fails.
				deletedFiles += files;
				freedBytes += bytes;
			} catch (err) {
				// Locked file (another session?) — report instead of failing the reset.
				errors.push(`${path.relative(this.storageBase, target) || path.basename(target)}: ${(err instanceof Error ? err.message : String(err)).slice(0, 80)}`);
			}
		};
		const graphDb = path.join(this.storageBase, "graph.db");
		const embeddingCache = path.join(this.storageBase, "embedding_cache.db");
		for (const target of [
			path.join(this.storageBase, "manifest.json"),
			path.join(this.storageBase, "vectors"),
			path.join(this.storageBase, "fts"),
			graphDb,
			`${graphDb}-shm`,
			`${graphDb}-wal`,
			embeddingCache,
			`${embeddingCache}-shm`,
			`${embeddingCache}-wal`,
		]) {
			countAndDelete(target);
		}
		return { deletedFiles, freedBytes, errors };
	}

	/**
	 * Whether a run may use the worker thread: enabled, not switched off in
	 * config, no injected runtime (tests drive the pipeline directly), and the
	 * worker has not already failed in this session.
	 */
	private canOffloadIndexing(): boolean {
		return (
			this.offloadIndexingEnabled &&
			this.config.indexerOffload &&
			!this.injectedRuntime &&
			this.offloadUnavailable === null
		);
	}

	async reindex(options: {
		full?: boolean;
		targetPath?: string | null;
		automatic?: boolean;
		onProgress?: (msg: string) => void;
		/** The worker thread proved unusable; this and later runs index in-process. */
		onFallback?: (reason: string) => void;
		/** Diagnostic timing lines (one per phase); off by default. */
		onLog?: (msg: string) => void;
	} = {}): Promise<{
		indexed: number;
		chunks: number;
		deleted: number;
		skipped: number;
		errors: string[];
		skippedByOtherSession?: boolean;
		/** True when the run executed on the index worker thread. */
		offloaded?: boolean;
	}> {
		const runOptions = {
			full: options.full,
			targetPath: options.targetPath ?? null,
			maxAutoFiles:
				options.automatic && !options.targetPath && this.config.indexerMaxAutoFiles > 0
					? this.config.indexerMaxAutoFiles
					: undefined,
			automatic: options.automatic,
			callbacks: { phase: options.onProgress, log: options.onLog },
		};
		// Production runs (no injected runtime) index on the worker thread, so
		// chunking, embedding and sqlite ingest never block pi's UI. Tests and
		// a package without a usable build take the calling thread.
		let offloaded = false;
		let result: IndexResult;
		if (this.canOffloadIndexing()) {
			const outcome = await runIndexingOffloaded(this.config, this.projectDir, runOptions, {
				onFallback: (reason) => {
					// Sticky for this engine: retrying a dead worker on every watcher
					// kick would re-notify the same failure on every save.
					this.offloadUnavailable = reason;
					options.onFallback?.(reason);
				},
			});
			result = outcome.result;
			offloaded = outcome.mode === "worker";
		} else {
			result = await runIndexing(this.config, this.projectDir, { ...runOptions, runtime: this.injectedRuntime });
		}
		if (result.crossProcessSkipped) {
			// Count and persist the skip so statusText can show how often another
			// session's run won the lock (observability for multi-session setups).
			this.stats.crossProcessSkips = (this.stats.crossProcessSkips ?? 0) + 1;
			this.saveStats();
			// Nothing ran; do not touch backend/retriever state (recomputePriors
			// would even lazily open sqlite handles just to recompute nothing).
			return {
				indexed: 0,
				chunks: 0,
				deleted: 0,
				skipped: 0,
				errors: [],
				skippedByOtherSession: true,
				offloaded,
			};
		}
		// R7: graph edges changed → refresh the PageRank prior and force the
		// retriever to pick it up on the next query.
		this.retrieverInstance = null;
		// Issue #53: an auto model change (project profile flipped, config
		// override) re-embedded the index with a different model; drop the
		// memoized query embedder so the next search embeds in the NEW space
		// instead of silently degrading against the old one. Injected test
		// runtimes are never reset (they are the seam tests rely on).
		// Issue #55: the same applies to the partition embedders — a run that
		// added or removed a partition changed the model set, so reload it.
		if (!this.injectedRuntime && this.embedderInstance) {
			const manifestNow = new Manifest(path.join(this.storageBase, "manifest.json"));
			const defaultChanged =
				manifestNow.embeddingModel !== null && manifestNow.embeddingModel !== this.embedderInstance.modelName;
			const modelsNow = new Set(Object.values(manifestNow.fileModelsReadonly));
			const partitionSetChanged =
				this.partitionEmbedders !== null && !setsEqual(new Set(this.partitionModelsLoaded), modelsNow);
			if (defaultChanged || partitionSetChanged) {
				this.embedderInstance = null;
				this.embeddingResolution = null;
				this.partitionEmbedders = null;
				this.partitionModelsLoaded = [];
			}
		}
		if (offloaded) {
			// The worker recomputed both priors and checkpointed through its own
			// connections; this thread only drops what it cached. Never opens a
			// lazily created store just to clear a cache that is already empty.
			this.backendInstance?.invalidatePriors();
		} else {
			this.backend.recomputePriors();
			// Bound the -wal files after a write-heavy run. Passive checkpoints never
			// block readers; journal_size_limit (openDatabase) caps what survives.
			try {
				this.backend.checkpointWals();
			} catch {
				// best-effort
			}
		}
		return {
			indexed: result.indexedFiles.length,
			chunks: result.totalChunks,
			deleted: result.deletedFiles.length,
			skipped: result.skippedFiles.length,
			errors: result.errors,
			offloaded,
		};
	}

	/**
	 * One-shot background incremental index, kicked at session start by the
	 * extension (config `indexer.auto_index`, default true). Returns null when
	 * disabled or when this engine already ran (or skipped) its auto-index, so
	 * callers never stack a second background run. A REJECTED run (backend
	 * init, model download, embedding crash) un-consumes the one-shot so the
	 * next kick retries — the index is still empty, after all. The pipeline
	 * lock in runIndexing serializes this with a manual /context-index or a
	 * lazy search-triggered run, so races are safe — just wasteful, which the
	 * one-shot guard prevents. Transient rejections un-consume the one-shot;
	 * a workspace-size refusal stays consumed because retrying cannot help.
	 */
	async autoIndexOnce(options: { onProgress?: (msg: string) => void; onFallback?: (reason: string) => void } = {}): Promise<{
		indexed: number;
		chunks: number;
		deleted: number;
		skipped: number;
		errors: string[];
		skippedByOtherSession?: boolean;
	} | null> {
		if (!this.config.indexerAutoIndex || this.autoIndexDone) return null;
		this.autoIndexDone = true;
		try {
			const result = await this.reindex({ automatic: true, onProgress: options.onProgress, onFallback: options.onFallback });
			// A cross-process skip is NOT a completed run: another session was
			// indexing, so this engine may still have files to pick up later.
			// Un-consume the one-shot so a later search or watcher kick retries.
			if (result.skippedByOtherSession) this.autoIndexDone = false;
			return result;
		} catch (err) {
			// A workspace-size refusal is a stable policy decision, not a
			// transient embedding failure. Do not retry it on every lazy search.
			if (!(err instanceof AutomaticIndexFileLimitError)) this.autoIndexDone = false;
			throw err;
		}
	}

	// ── Memory writes ─────────────────────────────────────────────────────

	async recordDecision(
		decisionInput: string,
		reasonInput: string,
		opts: { relatedTo?: number[]; tags?: string[]; files?: string[]; authoredBy?: "agent" | "owner" } = {},
	): Promise<string> {
		const decision = scrubPii(decisionInput.trim());
		const reason = scrubPii(reasonInput.trim());
		// Issue #32.3 provenance: `owner` is set only by the /context-decide
		// entry point, whose handler gates the write behind an interactive
		// confirmation. The model-callable record_decision tool never passes it.
		// Best-effort boundary, not a cryptographic one — see extension.ts.
		const authoredBy = opts.authoredBy === "owner" ? "owner" : "agent";
		// R13: structured attributes - scrubbed before any write, like the text.
		const tags = (opts.tags ?? []).map((x) => scrubPii(x.trim())).filter(Boolean).slice(0, 8);
		const files = (opts.files ?? []).map((x) => scrubPii(x.trim())).filter(Boolean).slice(0, 8);
		this.sessionCapture.recordDecision(this.sessionId, decision, reason, authoredBy);
		this.sessionCapture.persist(this.sessionId);
		this.searchesSinceDecision = 0;
		this.hasRecordedDecision = true;

		const memory = this.getMemory();
		if (memory) {
			const epoch = epochSeconds();
			const stored = compressWithCounts(decision, DEFAULT_LEVEL);
			const storedReason = compressWithCounts(reason, DEFAULT_LEVEL);
			this.recordBucket("grammar", stored.rawTokens + storedReason.rawTokens, stored.compressedTokens + storedReason.compressedTokens);
			const result = memory.db
				.prepare(
					"INSERT INTO decisions (session_id, decision, reason, source, authored_by, created_at_epoch, created_at, tags, files) VALUES (?, ?, ?, 'manual', ?, ?, ?, ?, ?)",
				)
				.run(
					this.sessionId,
					stored.text,
					storedReason.text,
					authoredBy,
					epoch,
					new Date(epoch * 1000).toISOString(),
					JSON.stringify([...tags, ...keywordsOf(decision)].slice(0, 8)),
					JSON.stringify(files),
				);
			const newId = Number(result.lastInsertRowid);
			const embedder = await this.getEmbedder();
			await memory.recordDecisionVec(embedder, newId, stored.text, storedReason.text);
			// R13 auto-linking: connect similar past decisions with related_to edges.
			const linked = await memory.autoLinkDecision(embedder, newId, stored.text + " - " + storedReason.text, { cap: 3 });
			// R13 memory evolution: an explicit relatedTo annotates an earlier
			// decision (original text stays immutable; the note lives on the edge).
			for (const target of opts.relatedTo ?? []) {
				memory.linkDecisions(newId, Number(target), "annotates", reason || null);
			}
			if (linked.length > 0) {
				const heads = linked.map((id) => memory.decisionHeadline(id)).filter(Boolean).join("; ");
				if (heads) return decision + " (linked: " + heads + ") [#" + newId + "]";
			}
			return decision + " [#" + newId + "]";
		}
		return decision;
	}

	async recordCodeArea(filePath: string, descriptionInput: string): Promise<void> {
		const description = scrubPii(descriptionInput.trim());
		this.sessionCapture.recordCodeArea(this.sessionId, filePath, description);
		this.sessionCapture.persist(this.sessionId);
		const memory = this.getMemory();
		if (memory) {
			memory.db
				.prepare(
					"INSERT INTO code_areas (session_id, file_path, description, source, created_at_epoch) VALUES (?, ?, ?, 'manual', ?)",
				)
				.run(this.sessionId, filePath, description, epochSeconds());
		}
	}

	// ── Session capture from pi events ────────────────────────────────────

	recordPrompt(promptText: string): number {
		const memory = this.getMemory();
		if (!memory) return 0;
		const row = memory.db
			.prepare("SELECT COALESCE(MAX(prompt_number), 0) AS n FROM prompts WHERE session_id = ?")
			.get(this.sessionId) as { n: number };
		const promptNumber = (row?.n ?? 0) + 1;
		const epoch = epochSeconds();
		try {
			memory.db
				.prepare(
					"INSERT OR REPLACE INTO prompts (session_id, prompt_number, prompt_text, created_at_epoch, created_at) VALUES (?, ?, ?, ?, ?)",
				)
				.run(this.sessionId, promptNumber, scrubPii(promptText).slice(0, 4000), epoch, new Date(epoch * 1000).toISOString());
			memory.db.prepare("UPDATE sessions SET prompt_count = ? WHERE id = ?").run(promptNumber, this.sessionId);
		} catch {
			// capture is best-effort
		}
		return promptNumber;
	}

	recordToolEvent(toolName: string, rawInput: string, rawOutput: string | null, promptNumber: number): void {
		const memory = this.getMemory();
		if (!memory) return;
		try {
			const epoch = epochSeconds();
			const payload = memory.db
				.prepare("INSERT INTO tool_event_payloads (raw_input, raw_output, size_bytes) VALUES (?, ?, ?)")
				.run(rawInput.slice(0, 4000), rawOutput, rawInput.length + (rawOutput?.length ?? 0));
			memory.db
				.prepare(
					"INSERT INTO tool_events (session_id, prompt_number, tool_name, payload_id, summary, created_at_epoch, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					this.sessionId,
					promptNumber,
					toolName,
					Number(payload.lastInsertRowid),
					`${toolName} (${Math.round((rawInput.length + (rawOutput?.length ?? 0)) / 1024)}KB)`,
					epoch,
					new Date(epoch * 1000).toISOString(),
				);
		} catch {
			// capture is best-effort
		}
	}

	enqueueTurnCompression(promptNumber: number): void {
		const memory = this.getMemory();
		if (!memory) return;
		enqueueTurn(memory, this.sessionId, promptNumber);
	}

	/** Drain the compression queue once (called on a timer while the session is live). */
	async drainCompressionQueue(maxItems = 5): Promise<void> {
		if (this.draining) return;
		const memory = this.getMemory();
		if (!memory) return;
		this.draining = true;
		try {
			const deps: CompressionDeps = { memory, embedder: await this.getEmbedder() };
			for (let i = 0; i < maxItems; i++) {
				const did = await drainOne(deps);
				if (!did) break;
			}
		} catch {
			// never let background compression break a turn
		} finally {
			this.draining = false;
		}
	}

	startBackgroundWork(): void {
		if (this.drainTimer) return;
		this.drainTimer = setInterval(() => {
			void this.drainCompressionQueue();
		}, 5000);
		this.drainTimer.unref?.();
		void this.backfillMemoryVec().catch(() => undefined);
	}

	/**
	 * One-shot semantic-memory backfill (upstream #137 lesson). After an
	 * embedder change the vec tables are recreated empty; without this, old
	 * decisions silently lose semantic recall (FTS still works, so the loss is
	 * easy to miss). Guarded by a cheap missing-row count so the steady state
	 * never initialises an embedder for this. Recall also self-heals via
	 * `MemoryDb.healVecTables`, covering wipes that happen after this runs.
	 */
	private async backfillMemoryVec(): Promise<void> {
		if (this.vecBackfillStarted) return;
		this.vecBackfillStarted = true;
		const memory = this.getMemory();
		if (!memory || !memory.vecAvailable || !memory.hasVecTables()) return;
		const pending = memory.vecBackfillPending();
		if (pending.decisions + pending.turnSummaries === 0) return;
		await memory.backfillVecTables(await this.getEmbedder());
	}

	async shutdown(): Promise<void> {
		if (this.drainTimer) {
			clearInterval(this.drainTimer);
			this.drainTimer = null;
		}
		// Every step below is best-effort: shutdown runs from a lifecycle hook
		// where a throw would surface as a pi error, and it must still release
		// the sqlite handles (Windows keeps files locked otherwise).
		try {
			if (!this.ephemeral) {
				const memory = this.getMemory();
				if (memory) {
					enqueueSessionRollup(memory, this.sessionId);
					await this.drainCompressionQueue(200);
					memory.db
						.prepare("UPDATE sessions SET status = 'completed', ended_at_epoch = ?, ended_at = ? WHERE id = ?")
						.run(epochSeconds(), new Date().toISOString(), this.sessionId);
				}
			}
		} catch {
			// compression/flush failures must not block cleanup
		}
		try {
			if (!this.ephemeral) this.sessionCapture.endSession(this.sessionId);
		} catch {
			// ignore
		}
		try {
			this.memoryInstance?.close();
		} catch {
			// ignore
		}
		this.memoryInstance = null;
		try {
			this.backendInstance?.close();
		} catch {
			// ignore
		}
		this.backendInstance = null;
	}

	// ── Search ────────────────────────────────────────────────────────────

	async search(query: string, opts: { topK?: number; maxTokens?: number } = {}): Promise<{
		body: string;
		inline: Chunk[];
		overflow: Chunk[];
		droppedLowValue: number;
		/** R8: query-level confidence assessment for this call. */
		queryAssessment: QueryAssessment;
	}> {
		const retriever = await this.getRetriever();
		const compressor = await this.getCompressor();
		const topK = Math.max(1, Math.min(opts.topK ?? 10, MAX_TOP_K));
		const maxTokens = Math.max(500, Math.min(opts.maxTokens ?? 8000, 50_000));

		const stats: {
		candidates?: number;
		selected?: number;
		droppedLowValue?: number;
		querySignals?: import("./retrieval/retriever.js").QuerySignals;
		nearMissFiles?: string[];
	} = {};
		let chunks = await retriever.retrieve(query, {
			topK: topK * 2,
			confidenceThreshold: this.config.retrievalConfidenceThreshold,
			marginalRatio: this.config.retrievalMarginalRatio,
			maxTokens: null,
			statsOut: stats,
		});
		// R3: the compressor keeps lines that answer THIS query when it has to
		// truncate. Query-agnostic setups (or `compression.query_aware: false`)
		// keep the old head-truncation behaviour.
		chunks = await compressor.compress(
			chunks,
			this.config.compressionLevel,
			this.config.compressionQueryAware ? query : undefined,
		);
		chunks = chunks.filter((c) => !isPceConfig(c.filePath));

		const inline: Chunk[] = [];
		const overflow: Chunk[] = [];
		let budget = maxTokens;
		for (const chunk of chunks) {
			const tokens = countTokens(chunk.compressedContent || chunk.content);
			if (tokens <= budget) {
				inline.push(chunk);
				budget -= tokens;
			} else {
				overflow.push(chunk);
			}
		}

		// Accounting, capped per file so overlapping chunks can't over-count.
		const perFileRaw = new Map<string, number>();
		const perFileServed = new Map<string, number>();
		const seenFiles = new Set<string>();
		for (const chunk of inline) {
			const served = chunk.compressedContent || chunk.content;
			perFileRaw.set(chunk.filePath, (perFileRaw.get(chunk.filePath) ?? 0) + countTokens(chunk.content));
			perFileServed.set(chunk.filePath, (perFileServed.get(chunk.filePath) ?? 0) + countTokens(served));
			seenFiles.add(chunk.filePath);
		}
		for (const chunk of overflow) {
			perFileRaw.set(chunk.filePath, (perFileRaw.get(chunk.filePath) ?? 0) + countTokens(chunk.content));
			perFileServed.set(chunk.filePath, (perFileServed.get(chunk.filePath) ?? 0) + 30);
			seenFiles.add(chunk.filePath);
		}

		let fullFileTokens = 0;
		const caps = new Map<string, number>();
		for (const fp of seenFiles) {
			if (fp.startsWith("git:")) continue;
			try {
				const size = fs.statSync(path.join(this.projectDir, fp)).size;
				const tokens = Math.max(1, Math.floor(size / CHARS_PER_TOKEN));
				caps.set(fp, tokens);
				fullFileTokens += tokens;
			} catch {
				// file may be gone
			}
		}

		let rawTokens = 0;
		let servedTokens = 0;
		for (const fp of seenFiles) {
			const cap = caps.get(fp);
			const raw = perFileRaw.get(fp) ?? 0;
			const served = perFileServed.get(fp) ?? 0;
			rawTokens += cap !== undefined ? Math.min(raw, cap) : raw;
			servedTokens += cap !== undefined ? Math.min(served, cap) : served;
		}

		this.sessionCapture.touchFiles(this.sessionId, seenFiles);
		this.sessionCapture.persist(this.sessionId);
		this.searchesSinceDecision += 1;

		const body = formatResults(inline, overflow);
		// R8: query-confidence line — silent when high, actionable hints when the
		// evidence says the query was weak (predicted query performance tracks
		// answer quality; telling the agent beats silently serving junk).
		const assessment = assessQuery(
			stats.querySignals ?? { topScore: 0, margin: 0, agreement: 0, candidates: 0 },
			new QueryParser().parse(query),
			{ high: this.config.retrievalConfidenceHigh, low: this.config.retrievalConfidenceLow },
		);
		const bodyWithConfidence =
			assessment.level === "high" || (inline.length === 0 && overflow.length === 0)
				? body
				: `${body}\n[query confidence: ${assessment.level}${assessment.hints.length > 0 ? ` — ${assessment.hints.join("; ")}` : ""}]`;
		// R9: one `refine:` line — the next query candidates the retriever can
		// already see (sibling symbol, just-missed file, an alternate term), so
		// the search tool becomes a guided loop instead of a one-shot.
		const refine = this.buildRefineLine(query, inline, stats.nearMissFiles ?? []);
		const finalBody = refine ? `${bodyWithConfidence}\n${refine}` : bodyWithConfidence;
		this.recordQuery(rawTokens, servedTokens, fullFileTokens);
		return {
			body: finalBody,
			inline,
			overflow,
			droppedLowValue: stats.droppedLowValue ?? 0,
			queryAssessment: assessment,
		};
	}

	/** Chunker fallback node names that are never useful refine hints. */
	private static readonly REFINE_JUNK_NAMES = new Set([
		"function",
		"class",
		"module",
		"const",
		"export",
		"import",
		"interface",
		"return",
		"async",
	]);

	/**
	 * R9: deterministic refine suggestions from what the retriever already
	 * knows: a sibling symbol from the top hit's file (graph defines), a file
	 * that ranked 11-15 but was not served, and a term frequent across the
	 * top hits but absent from the query. Capped at 3 items and 160 chars
	 * (≤40 tokens) per call.
	 */
	private buildRefineLine(query: string, hits: Chunk[], nearMissFiles: string[]): string | null {
		if (!this.config.retrievalRefineHints) return null;
		const items: string[] = [];
		const top = hits[0];
		if (top) {
			try {
				const units = new Set(
					hits
						.filter((h) => h.filePath === top.filePath)
						.map((h) => {
							const u = h.metadata["unit"];
							return typeof u === "string" && u.includes(".") ? u.slice(u.lastIndexOf(".") + 1) : typeof u === "string" ? u : "";
						}),
				);
				const sibling = this.backend
					.getNodesByFile(top.filePath)
					.filter((n) => n.nodeType === "function" || n.nodeType === "class")
					.map((n) => n.name)
					.filter((n) => !ContextEngine.REFINE_JUNK_NAMES.has(n) && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(n))
					.find((n) => !units.has(n));
				if (sibling) items.push(`"${sibling}"`);
			} catch {
				// graph lookup is best-effort
			}
		}
		const servedFiles = new Set(hits.map((h) => h.filePath));
		for (const f of nearMissFiles.slice(0, 1)) {
			if (!servedFiles.has(f)) items.push(`file:${f}`);
		}
		const termFreq = new Map<string, number>();
		for (const chunk of hits.slice(0, 3)) {
			const text = chunk.compressedContent || chunk.content;
			const local = new Set<string>();
			for (const m of text.matchAll(/[A-Za-z_$][A-Za-z0-9_$]{4,}/g)) {
				const w = m[0];
				if (!query.includes(w)) local.add(w);
			}
			for (const w of local) termFreq.set(w, (termFreq.get(w) ?? 0) + 1);
		}
		const alt = [...termFreq.entries()]
			.filter(([w, n]) => n >= 2 && !ContextEngine.REFINE_JUNK_NAMES.has(w))
			.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.map(([w]) => `"${w}"`)
		.find((w) => !items.includes(w));
		if (alt) items.push(alt);
		if (items.length === 0) return null;
		const line = `[refine: ${items.slice(0, 3).join(" · ")}]`;
		return line.length <= 160 ? line : null;
	}

	/** Memory nudge appended to search results when the agent never records. */
	buildNudge(): string {
		const threshold = this.hasRecordedDecision ? 8 : 4;
		const parts: string[] = [];
		if (this.searchesSinceDecision >= threshold) {
			const count = this.sessionCapture.getSnapshot(this.sessionId)?.decisions.length ?? 0;
			parts.push(
				`[pi-context-engine] ${this.searchesSinceDecision} context searches this session, ${count} decision(s) recorded.\n` +
					`If you chose a library, resolved an ambiguity, or established a convention, call record_decision(decision="...", reason="...").\n` +
					`Skip if this session is just exploration/reading.`,
			);
		}
		const snapshot = this.sessionCapture.getSnapshot(this.sessionId);
		if (snapshot) {
			const touched = new Set(Object.keys(snapshot.touchedFiles));
			const recorded = new Set(snapshot.codeAreas.map((c) => c.filePath));
			const unrecorded = [...touched].filter((f) => !recorded.has(f)).sort();
			if (unrecorded.length >= 3) {
				const shown = unrecorded.slice(0, 5);
				const suffix = unrecorded.length > shown.length ? ` (+${unrecorded.length - shown.length} more)` : "";
				parts.push(
					`[pi-context-engine] ${unrecorded.length} files explored but not recorded: ${shown.join(", ")}${suffix}\n` +
						`If you modified or traced a non-obvious flow, call record_code_area(file_path="...", description="...").\n` +
						`Skip for files you only glanced at.`,
				);
			}
		}
		return parts.length > 0 ? "\n\n---\n" + parts.join("\n\n") : "";
	}

	// ── Recall ────────────────────────────────────────────────────────────

	async sessionRecall(topicInput: string): Promise<string> {
		const topic = topicInput.trim();
		if (!topic) return "topic is required.";
		const matches = await this.searchSessions(topic);
		if (matches.length === 0) {
			return (
				`No recorded decisions or code-area notes matching '${topic}'. ` +
				"Use record_decision or record_code_area to capture notes during the session."
			);
		}
		const body = await this.formatRecall(topic, matches);
		const baseline = matches.reduce((acc, m) => acc + countTokens(m), 0);
		if (baseline > 0) {
			this.recordBucket("memory_recall", baseline, countTokens(body), {
				matches: matches.length,
				topic_len: topic.length,
			});
		}
		return body;
	}

	private async formatRecall(topic: string, matches: string[]): Promise<string> {
		const cap = Number(process.env.PCE_RECALL_DISPLAY_CAP ?? RECALL_DISPLAY_CAP_DEFAULT) || RECALL_DISPLAY_CAP_DEFAULT;
		const head = matches.slice(0, Math.max(1, cap));
		let tldrLines: string[] = [];
		if (head.length >= 3) {
			try {
				const cleaned = head.slice(0, TLDR_TOP_N).map((m) => contentKey(m)).filter(Boolean);
				if (cleaned.length > 0) {
					const embedder = await this.getEmbedder();
					const vecs: number[][] = [];
					for (const c of cleaned) vecs.push(await embedder.embedQuery(c));
					const dim = vecs[0]!.length;
					const centroid = new Array<number>(dim).fill(0);
					for (const vec of vecs) for (let i = 0; i < dim; i++) centroid[i]! += vec[i]!;
					for (let i = 0; i < dim; i++) centroid[i]! /= vecs.length;
					tldrLines = cleaned
						.map((text, i) => ({ text, score: cosine(vecs[i]!, centroid) }))
						.sort((a, b) => b.score - a.score)
						.slice(0, 3)
						.map((x) => x.text);
				}
			} catch {
				tldrLines = [];
			}
		}
		const bodyLines = head.map((m) => `- ${m}`);
		if (tldrLines.length > 0) {
			const n = matches.length;
			const header =
				`TL;DR (${n} match${n === 1 ? "" : "es"} for '${topic}'):\n` +
				tldrLines.map((line) => `  • ${line}`).join("\n");
			return header + "\n\nSource matches:\n" + bodyLines.join("\n");
		}
		return bodyLines.join("\n");
	}

	private async searchSessions(topic: string): Promise<string[]> {
		const needle = topic.toLowerCase();
		const jsonCandidates = this.collectJsonCandidates();
		const jsonRanked = await this.rankJsonCandidates(topic, jsonCandidates);
		const memoryLists = await this.collectMemoryDbCandidates(topic);
		const ranked = rrfMerge([jsonRanked, ...memoryLists], 50);
		if (ranked.length > 0) return ranked;
		// Total fallback: tolerant substring match so callers always get something.
		const all = [...jsonCandidates, ...memoryLists.flat()];
		return all.filter((t) => t.toLowerCase().includes(needle));
	}

	private collectJsonCandidates(): string[] {
		const sessions = [];
		const current = this.sessionCapture.getSnapshot(this.sessionId);
		if (current) sessions.push(current);
		sessions.push(...this.sessionCapture.loadRecentSessions(SESSION_RECALL_WINDOW));

		const out: string[] = [];
		const seen = new Set<string>();
		for (const session of sessions) {
			for (const d of session.decisions ?? []) {
				// Issue #32.3: tag provenance in recall output so a model-authored
				// record never reads as owner intent. Absence = agent (conservative).
				const text = `[decision by=${d.authoredBy ?? "agent"}] ${d.decision} — ${d.reason}`;
				if (!seen.has(text)) {
					seen.add(text);
					out.push(text);
				}
			}
			for (const a of session.codeAreas ?? []) {
				const text = `[code_area] ${a.filePath} — ${a.description}`;
				if (!seen.has(text)) {
					seen.add(text);
					out.push(text);
				}
			}
		}
		for (const d of this.sessionCapture.loadConsolidatedDecisions()) {
			const text = `[decision by=${d.authoredBy ?? "agent"}] ${d.decision} — ${d.reason}`;
			if (!seen.has(text)) {
				seen.add(text);
				out.push(text);
			}
		}
		return out;
	}

	private async rankJsonCandidates(topic: string, candidates: string[]): Promise<string[]> {
		if (candidates.length === 0) return [];
		const topicForEmbed = stripStopWords(topic) || topic;
		let topicVec: number[];
		try {
			topicVec = await (await this.getEmbedder()).embedQuery(topicForEmbed);
		} catch {
			return candidates;
		}
		const scored: { sim: number; text: string }[] = [];
		const embedder = await this.getEmbedder();
		for (const text of candidates) {
			try {
				const vec = await embedder.embedQuery(contentKey(text));
				const sim = cosine(topicVec, vec);
				if (sim >= SESSION_RECALL_MIN_SIM) scored.push({ sim, text });
			} catch {
				continue;
			}
		}
		scored.sort((a, b) => b.sim - a.sim);
		return scored.map((s) => s.text);
	}

	private async collectMemoryDbCandidates(topic: string): Promise<string[][]> {
		const memory = this.getMemory();
		if (!memory) return [];
		const embedder = await this.getEmbedder();
		const ftsQuery = ftMatchQuery(topic);
		const likeNeedle = `%${topic.trim()}%`;

		let ftsDecisions: string[] = [];
		let ftsTurns: string[] = [];
		let vecDecisions: string[] = [];
		let vecTurns: string[] = [];
		const codeAreaHits: string[] = [];

		try {
			if (ftsQuery) {
				const decisionIds = (
					memory.db
						.prepare(
							`SELECT d.id FROM decisions d JOIN decisions_fts f ON f.rowid = d.id
							 WHERE decisions_fts MATCH ? ORDER BY rank LIMIT ?`,
						)
						.all(ftsQuery, FTS_RECALL_LIMIT) as { id: number }[]
				).map((r) => r.id);
				ftsDecisions = this.formatDecisionsInIdOrder(decisionIds);

				const turnIds = (
					memory.db
						.prepare(
							`SELECT t.id FROM turn_summaries t JOIN turn_summaries_fts f ON f.rowid = t.id
							 WHERE turn_summaries_fts MATCH ? ORDER BY rank LIMIT ?`,
						)
						.all(ftsQuery, FTS_RECALL_LIMIT) as { id: number }[]
				).map((r) => r.id);
				ftsTurns = this.formatTurnsInIdOrder(turnIds);
			}

			const vecTopic = stripStopWords(topic) || topic;
			const vecDecisionIds = await memory.searchDecisionsVec(embedder, vecTopic, VEC_RECALL_K);
			if (vecDecisionIds.length > 0) vecDecisions = this.formatDecisionsInIdOrder(vecDecisionIds);
			const vecTurnIds = await memory.searchTurnSummariesVec(embedder, vecTopic, VEC_RECALL_K);
			if (vecTurnIds.length > 0) vecTurns = this.formatTurnsInIdOrder(vecTurnIds);

			const rows = memory.db
				.prepare(
					`SELECT file_path, description, source, session_id FROM code_areas
					 WHERE file_path LIKE ? OR description LIKE ?
					 ORDER BY created_at_epoch DESC LIMIT ?`,
				)
				.all(likeNeedle, likeNeedle, FTS_RECALL_LIMIT) as {
				file_path: string;
				description: string;
				source: string;
				session_id: string | null;
			}[];
			for (const row of rows) {
				codeAreaHits.push(
					`[code_area src=${row.source}|sid:${row.session_id ?? "-"}] ${row.file_path} — ${row.description}`,
				);
			}
		} catch {
			// partial lists are acceptable
		}
		return [ftsDecisions, ftsTurns, vecDecisions, vecTurns, codeAreaHits];
	}

	private formatDecisionsInIdOrder(ids: number[]): string[] {
		const memory = this.getMemory();
		if (!memory || ids.length === 0) return [];
		const placeholders = ids.map(() => "?").join(",");
		const rows = new Map(
			(
				memory.db
					.prepare(
						`SELECT id, decision, reason, source, authored_by, session_id, created_at_epoch FROM decisions WHERE id IN (${placeholders})`,
					)
					.all(...ids) as {
					id: number;
					decision: string;
					reason: string;
					source: string;
					authored_by: string | null;
					session_id: string | null;
					created_at_epoch: number;
				}[]
			).map((r) => [r.id, r]),
		);
		const out: string[] = [];
		for (const id of ids) {
			const r = rows.get(id);
			if (!r) continue;
			const recency = humaniseRelativeTime(r.created_at_epoch);
			let tail = recency ? ` · ${recency}` : "";
			// R13: surface linked decisions so the agent can walk the graph.
			const links = memory.getDecisionLinks(r.id);
			if (links.relatedTo.length > 0) {
				tail += ` · related: ${links.relatedTo.join(", ")}`;
			}
			if (links.relatedFrom.length > 0) {
				tail += ` · relatedFrom: ${links.relatedFrom.join(", ")}`;
			}
			for (const ann of links.annotatedBy.slice(0, 2)) {
				tail += ` · annotation #${ann.id}${ann.note ? ": " + ann.note.slice(0, 80) : ""}`;
			}
			if (r.session_id) tail += ` · → session_timeline("${r.session_id}")`;
			// Issue #32.3: `by=agent` = model-authored (unverified), `by=owner` =
			// human-recorded via /context-decide. Always labeled, never implied.
			out.push(
				`[decision #${r.id} src=${r.source} by=${r.authored_by ?? "agent"}|sid:${r.session_id ?? "-"}] ${expand(r.decision)} — ${expand(r.reason)}${tail}`,
			);
		}
		return out;
	}

	private formatTurnsInIdOrder(ids: number[]): string[] {
		const memory = this.getMemory();
		if (!memory || ids.length === 0) return [];
		const placeholders = ids.map(() => "?").join(",");
		const rows = new Map(
			(
				memory.db
					.prepare(
						`SELECT id, session_id, prompt_number, summary, created_at_epoch FROM turn_summaries WHERE id IN (${placeholders})`,
					)
					.all(...ids) as {
					id: number;
					session_id: string;
					prompt_number: number;
					summary: string;
					created_at_epoch: number;
				}[]
			).map((r) => [r.id, r]),
		);
		const out: string[] = [];
		for (const id of ids) {
			const r = rows.get(id);
			if (!r) continue;
			const recency = humaniseRelativeTime(r.created_at_epoch);
			let tail = recency ? ` · ${recency}` : "";
			// Layer 2, never layer 3: this row id belongs to turn_summaries, which
			// sessionEvent cannot answer. The timeline lists the turn's real
			// tool_events ids. `limit` counts listed turns, not turn numbers. It
			// still reaches the turn because sessionTimeline lists every turn
			// summary of the session, oldest first and unfiltered, which puts
			// the turn at row position <= its prompt_number. A filter in that
			// listing would break this affordance.
			tail += ` · → session_timeline(session_id="${r.session_id}", limit=${r.prompt_number})`;
			out.push(`[turn sid:${r.session_id}|n:${r.prompt_number}] ${expand(r.summary)}${tail}`);
		}
		return out;
	}

	sessionTimeline(sessionId: string, limit = 20): string {
		const memory = this.getMemory();
		if (!memory) return "Memory store not available.";
		const rows = memory.db
			.prepare(
				"SELECT prompt_number, summary, tier FROM turn_summaries WHERE session_id = ? ORDER BY prompt_number ASC LIMIT ?",
			)
			.all(sessionId, Math.max(1, Math.min(limit, 200))) as {
			prompt_number: number;
			summary: string;
			tier: string;
		}[];
		if (rows.length === 0) return `No turn summaries for session ${sessionId} yet.`;

		const meta = memory.db
			.prepare(
				"SELECT project, started_at, ended_at, status, prompt_count, rollup_summary FROM sessions WHERE id = ?",
			)
			.get(sessionId) as
			| {
					project: string;
					started_at: string;
					ended_at: string | null;
					status: string;
					rollup_summary: string | null;
			  }
			| undefined;

		const header: string[] = [];
		if (meta) {
			header.push(`session: ${sessionId} · ${meta.project} · ${meta.status}`);
			header.push(`started: ${meta.started_at}  ended: ${meta.ended_at ?? "—"}`);
			if (meta.rollup_summary) header.push(`rollup: ${expand(meta.rollup_summary)}`);
		}
		const eventsByTurn = this.timelineToolEvents(memory, sessionId, rows.map((r) => r.prompt_number));
		const body = rows
			.flatMap((r) => {
				const lines = [`  turn ${String(r.prompt_number).padStart(3)} [${r.tier}] ${expand(r.summary ?? "")}`];
				const turn = eventsByTurn.get(r.prompt_number);
				// Layer-3 entry points: every id printed here is a tool_events.id that
				// sessionEvent answers. A row without payload says so, because the
				// call would only return that message.
				for (const event of turn?.listed ?? []) {
					lines.push(
						`      · ${event.toolName} session_event(id=${event.id})${event.hasPayload ? "" : " (no payload)"}`,
					);
				}
				const omitted = (turn?.total ?? 0) - (turn?.listed.length ?? 0);
				if (omitted > 0) {
					lines.push(`      … ${omitted} more event${omitted === 1 ? "" : "s"} in this turn not listed`);
				}
				return lines;
			})
			.join("\n");
		const text = header.length > 0 ? header.join("\n") + "\n\n" + body : body;

		// progressive_disclosure: counterfactual is a full payload dump.
		try {
			const row = memory.db
				.prepare(
					`SELECT COALESCE(SUM(p.size_bytes), 0) AS total FROM tool_events te
					 LEFT JOIN tool_event_payloads p ON p.id = te.payload_id WHERE te.session_id = ?`,
				)
				.get(sessionId) as { total: number };
			const payloadBytes = Number(row?.total ?? 0);
			if (payloadBytes > 0) {
				this.recordBucket("progressive_disclosure", Math.floor(payloadBytes / JSON_CHARS_PER_TOKEN), countTokens(text), {
					layer: "timeline",
					session_id: sessionId,
				});
			}
		} catch {
			// accounting is best-effort
		}
		return text;
	}

	/**
	 * The tool events under the given turns, for the timeline's layer-3 entry
	 * points. Bounded twice: only the listed turns are read (at most 200
	 * prompt numbers, so the IN-list stays far below SQLite's variable
	 * ceiling), and each turn contributes at most `TIMELINE_EVENTS_PER_TURN`
	 * rows, oldest first. `total` is the turn's full count, so the caller can
	 * say how many rows it left out; every event of the listed turns is read
	 * for it, the cap bounds what is returned, not what is scanned. The bound
	 * uses window functions (SQLite >= 3.25); better-sqlite3 bundles its own
	 * SQLite, so only a dependency bump can drop them, and
	 * `scripts/smoke-env.mjs` asserts the capability in CI.
	 */
	private timelineToolEvents(
		memory: MemoryDb,
		sessionId: string,
		promptNumbers: readonly number[],
	): Map<number, TimelineTurnEvents> {
		const byTurn = new Map<number, TimelineTurnEvents>();
		if (promptNumbers.length === 0) return byTurn;
		const placeholders = promptNumbers.map(() => "?").join(",");
		const rows = memory.db
			.prepare(
				`SELECT id, tool_name, prompt_number, has_payload, total FROM (
					SELECT te.id, te.tool_name, te.prompt_number,
						(te.payload_id IS NOT NULL) AS has_payload,
						COUNT(*) OVER (PARTITION BY te.prompt_number) AS total,
						ROW_NUMBER() OVER (PARTITION BY te.prompt_number ORDER BY te.id) AS rn
					FROM tool_events te
					WHERE te.session_id = ? AND te.prompt_number IN (${placeholders})
				) WHERE rn <= ? ORDER BY prompt_number ASC, id ASC`,
			)
			.all(sessionId, ...promptNumbers, TIMELINE_EVENTS_PER_TURN) as {
			id: number;
			tool_name: string;
			prompt_number: number;
			has_payload: number;
			total: number;
		}[];
		for (const row of rows) {
			let turn = byTurn.get(row.prompt_number);
			if (!turn) {
				turn = { listed: [], total: Number(row.total) };
				byTurn.set(row.prompt_number, turn);
			}
			turn.listed.push({ id: Number(row.id), toolName: row.tool_name, hasPayload: Number(row.has_payload) === 1 });
		}
		return byTurn;
	}

	sessionEvent(eventId: number): string {
		const memory = this.getMemory();
		if (!memory) return "Memory store not available.";
		const row = memory.db
			.prepare(
				`SELECT te.tool_name, te.session_id, te.prompt_number, te.created_at, te.payload_id, p.raw_input, p.raw_output
				 FROM tool_events te LEFT JOIN tool_event_payloads p ON p.id = te.payload_id WHERE te.id = ?`,
			)
			.get(eventId) as
			| {
					tool_name: string;
					session_id: string;
					prompt_number: number;
					created_at: string;
					payload_id: number | null;
					raw_input: string | null;
					raw_output: string | null;
			  }
			| undefined;
		if (!row) return `No event with id=${eventId}.`;
		if (row.payload_id === null) {
			return `Event ${eventId} (${row.tool_name}) has no captured payload — only its descriptor was recorded.`;
		}
		if (!row.raw_input && row.raw_output === null) {
			return `Event ${eventId} (${row.tool_name}) was retained as a summary only — its raw payload aged out of the retention window.`;
		}
		const truncate = (text: string | null): string => {
			if (text === null) return "<no value>";
			if (text.length <= EVENT_PAYLOAD_READ_CAP) return text;
			return text.slice(0, EVENT_PAYLOAD_READ_CAP) + `\n…[truncated, ${text.length - EVENT_PAYLOAD_READ_CAP} more chars]`;
		};
		const body =
			`event ${eventId} · ${row.tool_name} · session ${row.session_id} · turn ${row.prompt_number} · ${row.created_at}\n\n` +
			`input:\n${truncate(row.raw_input)}\n\noutput:\n${truncate(row.raw_output)}`;

		try {
			const sibling = memory.db
				.prepare(
					`SELECT COALESCE(SUM(p.size_bytes), 0) AS total FROM tool_events te
					 LEFT JOIN tool_event_payloads p ON p.id = te.payload_id WHERE te.session_id = ?`,
				)
				.get(row.session_id) as { total: number };
			const sessionBytes = Number(sibling?.total ?? 0);
			if (sessionBytes > 0) {
				this.recordBucket("progressive_disclosure", Math.floor(sessionBytes / JSON_CHARS_PER_TOKEN), countTokens(body), {
					layer: "event",
					event_id: eventId,
				});
			}
		} catch {
			// best-effort
		}
		return body;
	}

	async expandChunk(chunkId: string): Promise<string> {
		const chunk = this.backend.getChunkById(chunkId);
		if (!chunk) return "Chunk not found.";
		this.sessionCapture.touchFiles(this.sessionId, [chunk.filePath]);
		this.sessionCapture.persist(this.sessionId);
		return `[${chunk.filePath}:${chunk.startLine}-${chunk.endLine}]\n${chunk.content}`;
	}

	relatedContext(chunkId: string): string {
		// R7: with real calls edges, a chunk's outgoing calls are genuine
		// neighbours. Node ids that are not calls sources (e.g. file nodes,
		// whose DEFINES edges point at their chunks) keep working via the
		// unfiltered lookup, then file-level imports as the last resort.
		// Before R7 all of this was dead: imports edges pointed at nodes that
		// never existed.
		const render = (ns: { nodeType: string; name: string; filePath: string }[]): string =>
			ns.map((n) => `- ${n.nodeType}: ${n.name} (${n.filePath})`).join("\n");
		// WP2: neighbours arrive in arbitrary SQL order. Symbol centrality
		// ranks them so the agent reads hub callees (called by many) first;
		// ties break on name then path so the output stays deterministic.
		const symbolRanks = this.backend.symbolPageRanks();
		const byCentrality = <T extends { id: string; name: string; filePath: string }>(ns: T[]): T[] =>
			[...ns]
				.map((n) => ({ n, s: symbolRanks.get(n.id) ?? 0 }))
				.sort(
					(a, b) =>
						b.s - a.s ||
						(a.n.name < b.n.name ? -1 : a.n.name > b.n.name ? 1 : 0) ||
						(a.n.filePath < b.n.filePath ? -1 : a.n.filePath > b.n.filePath ? 1 : 0),
				)
				.map((x) => x.n);
		const callTargets = byCentrality(this.backend.graphNeighbors(chunkId, "calls"));
		if (callTargets.length > 0) return render(callTargets);
		const any = byCentrality(this.backend.graphNeighbors(chunkId));
		if (any.length > 0) return render(any);
		const chunk = this.backend.getChunkById(chunkId);
		if (chunk) {
			const related = this.backend.getRelatedFilePaths([chunk.filePath]);
			if (related.length > 0) {
				// File-level fallback orders by the R7 file prior, same idea.
				const fileRanks = this.backend.pageRanks();
				related.sort(
					(a, b) => (fileRanks.get(b) ?? 0) - (fileRanks.get(a) ?? 0) || (a < b ? -1 : a > b ? 1 : 0),
				);
				return related.map((fp) => `- file: ${fp}`).join("\n");
			}
		}
		return "No related context found for this chunk.";
	}

	/** Cost note like ", $4.37 saved" for the status line. */
	async costSaved(tokensSaved: number): Promise<string> {
		if (tokensSaved <= 0) return "";
		try {
			const pricing = await getModelPricing(false);
			const model = this.config.pricingModel.toLowerCase();
			const rate = pricing[model] ?? pricing["opus"] ?? { input: 15, output: 75 };
			const cost = (tokensSaved * rate.input) / 1_000_000;
			if (cost >= 0.01) return `, $${cost.toFixed(2)} saved`;
		} catch {
			// no pricing available
		}
		return "";
	}

	/** One-line-per-fact status for the index_status tool and /context-status. */
	async statusText(): Promise<string> {
		const chunks = this.chunkCount();
		const stats = this.getStats();
		const saved = Math.max(0, stats.rawTokens - stats.servedTokens);
		const parts = [
			`Index: ${chunks.toLocaleString()} chunk(s) · ${this.storageBase}`,
			`Queries this project: ${stats.queries}`,
		];
		if (stats.queries > 0 && stats.fullFileTokens > 0) {
			const fullSaved = Math.max(0, stats.fullFileTokens - stats.servedTokens);
			const pct = stats.fullFileTokens > 0 ? Math.floor((fullSaved / stats.fullFileTokens) * 100) : 0;
			parts.push(
				`Token savings: ${stats.fullFileTokens.toLocaleString()} full-file baseline → ${stats.servedTokens.toLocaleString()} served (${pct}% saved${await this.costSaved(fullSaved)})`,
			);
		} else if (stats.queries > 0) {
			const pct = stats.rawTokens > 0 ? Math.floor((saved / stats.rawTokens) * 100) : 0;
			parts.push(
				`Token savings: ${stats.rawTokens.toLocaleString()} raw → ${stats.servedTokens.toLocaleString()} served (${saved.toLocaleString()} saved, ${pct}%${await this.costSaved(saved)})`,
			);
		} else {
			parts.push("Token savings: waiting for the first context_search call.");
		}
		// Cross-process lock visibility: this is where a multi-session setup shows
		// whether indexing is currently serialized (and by whom) without opening
		// the lockfile by hand.
		const lockState = readIndexLockState(this.storageBase);
		if (lockState) {
			const age = lockState.ageMs < 60_000 ? `${Math.round(lockState.ageMs / 1000)}s` : `${Math.round(lockState.ageMs / 60_000)}m`;
			parts.push(`Index lock: held by pid ${lockState.holderPid} (${age})`);
		} else {
			parts.push("Index lock: free");
		}
		if ((stats.crossProcessSkips ?? 0) > 0) {
			parts.push(`Index runs skipped for the other session's lock: ${stats.crossProcessSkips}`);
		}
		return parts.join("\n");
	}

	// ── Bootstrap for session start ───────────────────────────────────────

	async bootstrapText(): Promise<string> {
		const lines: string[] = [`# Project context: ${this.projectName}`, ""];
		const decisions = this.sessionCapture.getRecentDecisions(8);
		if (decisions.length > 0) {
			lines.push("## Prior decisions");
			for (const d of decisions) lines.push(`- ${d.replace(/^\[decision\]\s*/, "")}`);
			lines.push("");
		}
		const recent = this.sessionCapture.loadRecentSessions(1)[0];
		if (recent) {
			const touched = Object.entries(recent.touchedFiles ?? {})
				.sort((a, b) => b[1] - a[1])
				.slice(0, 5);
			if (touched.length > 0) {
				lines.push("## Recently touched files (prior session)");
				for (const [fp, n] of touched) lines.push(`- ${fp} (${n})`);
				lines.push("");
			}
		}
		const chunks = this.chunkCount();
		lines.push("## Index");
		lines.push(
			chunks > 0
				? `${chunks.toLocaleString()} chunks indexed and searchable via context_search.`
				: this.config.indexerAutoIndex
					? "Index is empty — a background index starts automatically at session start (indexer.auto_index); retry context_search shortly."
					: "Index is empty — run /context-index (or call reindex from a codemode script) to build it.",
		);
		return lines.join("\n");
	}

	/** SHA of the indexed state, for cheap change detection in the footer. */
	projectKey(): string {
		return sha256Hex(this.projectDir).slice(0, 8);
	}
}

export function formatResults(inline: Chunk[], overflow: Chunk[]): string {
	const parts: string[] = [];
	for (const chunk of inline) {
		const served = chunk.compressedContent || chunk.content;
		parts.push(
			`[${chunk.filePath}:${chunk.startLine}] (confidence: ${chunk.confidenceScore.toFixed(2)})\n${served}`,
		);
	}
	if (overflow.length > 0) {
		const lines = [`\n---\n${overflow.length} more result(s) available (not shown to save tokens):`];
		for (const chunk of overflow) {
			// expand_chunk is codemode-only (not declared), so print the script call
			// form: a direct `expand_chunk(...)` call would not reach the tool.
			lines.push(
				`  tools.expand_chunk({ chunk_id: "${chunk.id}" })  → ${chunk.filePath}:${chunk.startLine} (confidence: ${chunk.confidenceScore.toFixed(2)})`,
			);
		}
		parts.push(lines.join("\n"));
	}
	return parts.length > 0 ? parts.join("\n\n---\n\n") : "No results found.";
}
