/**
 * Indexing pipeline — port of upstream `indexer/pipeline.py` (MIT).
 * Streaming: embed + ingest per file-batch instead of accumulating the whole
 * project, so peak memory is one batch rather than one repo.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Config } from "../config.js";
import { projectStorageDir, sha256Hex, yieldToEventLoop } from "../utils.js";
import { Chunker, isAstLanguage, isParserRuntimeFault, warmupLanguages } from "./chunker.js";
import { chunkProse, extractDocLinkTargets, isProseLanguage, proseHasStructure } from "./prose-chunker.js";
import { chunkSemanticProse } from "./semantic-chunker.js";
import { applyContextHeaderToChunk, stripContextHeader } from "./context-header.js";
import { Embedder, selectBackend, resolveEmbedThreads, DEFAULT_LOCAL_MODEL, DEFAULT_OLLAMA_MODEL } from "./embedder.js";
import {
	computeProjectProfile,
	partitionTableName,
	resolveLocalModel,
	resolveModelForFile,
	type ProjectProfile,
} from "./model-resolver.js";
import { CHUNK_MODEL_META } from "../storage/vector-store.js";
import { LANGUAGE_MAP, languageForExtension } from "./languages.js";
import { EmbeddingCache } from "./embedding-cache.js";
import { Manifest, CURRENT_SCHEMA_VERSION } from "./manifest.js";
import { loadIgnorePatterns, matchesAny } from "./ignorefile.js";
import { isSecretFile, redactSecrets } from "./secrets.js";
import { acquireIndexLock } from "./index-lock.js";
import { LocalBackend } from "../storage/local-backend.js";
import { FTS_ROWID_LAYOUT } from "../storage/fts-store.js";
import type { Chunk, ChunkType, GraphEdge, GraphNode, NodeType } from "../types.js";
import { resolveOllamaUrl, ROOT_ONLY_IGNORE } from "../config.js";

const execFileAsync = promisify(execFile);

const CHUNK_TO_NODE_TYPE: Record<ChunkType, NodeType> = {
	function: "function",
	class: "class",
	module: "module",
	doc: "doc",
	comment: "doc",
	commit: "commit",
	session: "session",
	decision: "decision",
};

const SKIP_EXTENSIONS = new Set([
	// Images
	".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp", ".tiff", ".svg",
	// Compiled / bytecode
	".pyc", ".pyo", ".class", ".o", ".so", ".dylib", ".dll", ".exe", ".wasm",
	// Archives
	".zip", ".tar", ".gz", ".bz2", ".xz", ".7z", ".rar", ".jar", ".war",
	// Data / binary
	".db", ".sqlite", ".sqlite3", ".bin", ".dat", ".pkl", ".pickle", ".parquet", ".arrow", ".lance",
	// Media
	".mp3", ".mp4", ".wav", ".avi", ".mov", ".flv", ".ogg", ".webm",
	// Fonts
	".ttf", ".otf", ".woff", ".woff2", ".eot",
	// Documents (non-text)
	".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
	// Package locks (huge, not useful for context)
	".lock",
	// Source maps
	".map",
]);

/** Skip any single file larger than this — protects from OOM on log dumps. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const BATCH = 50;
const MANIFEST_CHECKPOINT_MS = 5000;
const WALK_YIELD_FILES = 250;
const WALK_YIELD_MS = 50;

export class PathOutsideProjectError extends Error {}

/** Automatic full-project runs refuse workspaces above their configured file budget. */
export class AutomaticIndexFileLimitError extends Error {
	constructor(
		readonly limit: number,
		/** Exact manifest size, or limit + 1 when the capped walk stopped early. */
		readonly observedFiles: number,
	) {
		super(`Automatic indexing exceeds the ${limit}-file limit (found at least ${observedFiles})`);
		this.name = "AutomaticIndexFileLimitError";
	}
}

export interface IndexResult {
	indexedFiles: string[];
	skippedFiles: string[];
	deletedFiles: string[];
	totalChunks: number;
	errors: string[];
	cacheHits: number;
	cacheMisses: number;
	/**
	 * True when the run was skipped because another pi session on this project
	 * holds the cross-process index lock (src/indexer/index-lock.ts). All result
	 * fields are then empty: nothing was read or written.
	 */
	crossProcessSkipped?: boolean;
}

/** Empty result shape, used verbatim when a run skips on the cross-process lock. */
const EMPTY_INDEX_RESULT: IndexResult = {
	indexedFiles: [],
	skippedFiles: [],
	deletedFiles: [],
	totalChunks: 0,
	errors: [],
	cacheHits: 0,
	cacheMisses: 0,
};

/** How long a manual /context-index waits for another session's run before skipping. */
function manualLockWaitMs(): number {
	return Math.max(0, Number(process.env.PCE_INDEX_LOCK_WAIT_MS ?? 10_000) || 10_000);
}

/** One batch, prepped (read, chunked, graph arrays built) but not yet embedded/ingested. */
interface PreparedBatch {
	batchChunks: Chunk[];
	batchNodes: GraphNode[];
	batchEdges: GraphEdge[];
	batchFilesToReplace: string[];
	batchManifestUpdates: [string, string][];
	batchIndexed: string[];
	/** Issue #55: model each file in this batch was embedded with (for manifest.file_models). */
	batchFileModels: Map<string, string>;
	toChunk: { filePath: string; relPath: string; content: string; contentHash: string; language: string }[];
}

export interface IndexCallbacks {
	log?: (msg: string) => void;
	progress?: (current: number, total: number) => void;
	phase?: (msg: string) => void;
}

function resolveWithin(projectDir: string, target: string): string {
	const resolved = path.resolve(projectDir, target);
	const rel = path.relative(path.resolve(projectDir), resolved);
	if (rel.startsWith("..") || path.isAbsolute(rel)) {
		throw new PathOutsideProjectError(`target path escapes project directory: ${target}`);
	}
	return resolved;
}

/** A directory target is excluded when it or any ancestor matches a dir rule (upstream #165b). */
function cceignoreMatchesDir(relPosix: string, patterns: string[]): boolean {
	const parts = relPosix.split("/");
	for (let i = 1; i <= parts.length; i++) {
		if (matchesAny(parts.slice(0, i).join("/"), true, patterns)) return true;
	}
	return false;
}

/**
 * Target-path policy gate, mirroring what the full walker enforces while
 * descending: every path segment must pass `indexer.ignore`, files must pass
 * the secret-filename check, and `.cceignore` is matched against the
 * project-relative path (dir rules for directories, file + ancestor rules for
 * files). The project root (`rel === ""`) is exempt — rules apply to entries
 * below the root, not to the root itself (a checkout named `build` must still
 * reindex via `path: "."`).
 */
function targetExcluded(
	relPosix: string,
	opts: { isDir: boolean; ignoreSet: Set<string>; rootIgnoreSet: Set<string>; redactSecrets: boolean; patterns: string[] },
): boolean {
	if (relPosix === "") return false;
	const segments = relPosix.split("/");
	for (const seg of segments) {
		if (opts.ignoreSet.has(seg)) return true;
	}
	// Only the first segment is project-root level; root-only names must not
	// reject nested paths like `src/storage/x.ts`.
	if (opts.rootIgnoreSet.has(segments[0]!)) return true;
	// The walker only classifies secret names on file entries; a secret-named
	// directory's contents are still gated per file.
	if (!opts.isDir && opts.redactSecrets && isSecretFile(segments[segments.length - 1]!)) return true;
	if (opts.patterns.length === 0) return false;
	return opts.isDir ? cceignoreMatchesDir(relPosix, opts.patterns) : cceignoreMatchesFile(relPosix, opts.patterns);
}

function safeRead(filePath: string): string | null {
	try {
		if (fs.statSync(filePath).size > MAX_FILE_BYTES) return null;
		return fs.readFileSync(filePath, "utf-8");
	} catch {
		return null;
	}
}

function* iterProjectFiles(
	walkRoot: string,
	/** Project root: `.cceignore` patterns are matched against project-relative paths even when walking from a target. */
	relRoot: string,
	ignoreSet: Set<string>,
	rootIgnoreSet: Set<string>,
	opts: { redactSecrets: boolean; cceignorePatterns: string[] },
): Generator<string> {
	const seen = new Set<string>();
	// Sorted for deterministic output — port of upstream's sorted(directory.iterdir()).
	const walk = function* (directory: string): Generator<string> {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(directory, { withFileTypes: true });
		} catch {
			return;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			// Root-only names (`storage`, `logs`, ...) only match at the project
			// root — nested `src/storage/` is real source and must be indexed.
			const atProjectRoot = directory === relRoot;
			if (ignoreSet.has(entry.name) || (atProjectRoot && rootIgnoreSet.has(entry.name))) continue;
			const full = path.join(directory, entry.name);
			if (entry.isSymbolicLink()) continue;
			let resolved: string;
			try {
				resolved = fs.realpathSync(full);
			} catch {
				continue;
			}
			if (seen.has(resolved)) continue;
			seen.add(resolved);
			const rel = path.relative(relRoot, full).replace(/\\/g, "/");
			if (opts.cceignorePatterns.length > 0 && matchesAny(rel, entry.isDirectory(), opts.cceignorePatterns)) {
				continue;
			}
			if (entry.isDirectory()) {
				yield* walk(full);
			} else if (entry.isFile()) {
				if (SKIP_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
				if (opts.redactSecrets && isSecretFile(full)) continue;
				yield full;
			}
		}
	};
	yield* walk(walkRoot);
}

/**
 * Project-relative file list under the same policy runIndexing walks
 * (indexer.ignore, root-only ignore, .cceignore, secret files). Input for
 * the auto embedding model's project profile when no manifest exists yet
 * (engine query side, issue #53) — pure walk, no file reads.
 */
export async function collectProjectRelPaths(projectDir: string, config: Config): Promise<string[]> {
	const ignoreSet = new Set(config.indexerIgnore);
	const rootIgnoreSet = new Set(ROOT_ONLY_IGNORE);
	const files = await collectProjectFiles(
		iterProjectFiles(projectDir, projectDir, ignoreSet, rootIgnoreSet, {
			redactSecrets: config.indexerRedactSecrets,
			cceignorePatterns: loadIgnorePatterns(projectDir),
		}),
	);
	return files.map((f) => path.relative(projectDir, f).replace(/\\/g, "/"));
}

/**
 * Collect a directory walk without starving pi's input/render loop. The file
 * count covers cheap SSD walks; the time bound also covers slow filesystems.
 */
async function collectProjectFiles(files: Iterable<string>, maxAutoFiles?: number): Promise<string[]> {
	const collected: string[] = [];
	let lastYield = Date.now();
	for (const filePath of files) {
		if (maxAutoFiles !== undefined && collected.length >= maxAutoFiles) {
			throw new AutomaticIndexFileLimitError(maxAutoFiles, collected.length + 1);
		}
		collected.push(filePath);
		if (collected.length % WALK_YIELD_FILES === 0 || Date.now() - lastYield >= WALK_YIELD_MS) {
			await yieldToEventLoop();
			lastYield = Date.now();
		}
	}
	return collected;
}

/** `{embeddings, cacheHits, cacheMisses}` for a batch, using the content cache. */
async function embedChunks(
	chunks: Chunk[],
	embedder: Embedder,
	cache: EmbeddingCache,
): Promise<{ hits: number; misses: number }> {
	if (chunks.length === 0) return { hits: 0, misses: 0 };
	const hashes = chunks.map((c) => cache.contentHash(c.content));
	// expectedDim: stale-dim entries must surface as misses here (and in the
	// cache's own hit/miss counters), never as ingestible vectors.
	const cached = cache.getBatch(hashes, { expectedDim: embedder.dimension });
	const missIndices: number[] = [];
	for (let i = 0; i < chunks.length; i++) {
		const hit = cached.get(hashes[i]!);
		// A hit whose dimension no longer matches the embedder is poison, not a
		// hit: the salt keys backend identity, which usually encodes the model —
		// but a backend can change dimension under the same identity (re-pulled
		// Ollama model variant, updated local model, test backends). Ingesting the
		// stale vector would either throw the sqlite-vec dimension mismatch or
		// silently keep the table in the old space. Re-embed and let the put below
		// REPLACE the entry under the same key.
		if (hit && hit.length === embedder.dimension) chunks[i]!.embedding = hit;
		else missIndices.push(i);
	}
	if (missIndices.length > 0) {
		const missChunks = missIndices.map((i) => chunks[i]!);
		const vectors = await embedder.embedTexts(missChunks.map((c) => c.content));
		missChunks.forEach((chunk, i) => {
			chunk.embedding = vectors[i] ?? null;
		});
		const entries: { hash: string; embedding: number[] }[] = [];
		missIndices.forEach((idx, i) => {
			const vec = chunks[idx]!.embedding;
			if (vec && vec.length > 0) entries.push({ hash: hashes[idx]!, embedding: vec });
		});
		if (entries.length > 0) cache.putBatch(entries);
	}
	return { hits: chunks.length - missIndices.length, misses: missIndices.length };
}

/**
 * Issue #55: embed a mixed batch. Chunks are grouped by the model stamped on
 * them (CHUNK_MODEL_META) and each group goes through its own embedder +
 * cache, so one file-batch can span several partitions without ever mixing
 * vector spaces. Groups run sequentially so one ONNX session is busy at a time.
 */
async function embedChunksPartitioned(
	chunks: Chunk[],
	defaultHandle: { embedder: Embedder; cache: EmbeddingCache },
	forModel: (model: string) => Promise<{ embedder: Embedder; cache: EmbeddingCache }>,
): Promise<{ hits: number; misses: number }> {
	const groups = new Map<string, Chunk[]>();
	for (const chunk of chunks) {
		const stamped = chunk.metadata[CHUNK_MODEL_META];
		const model = typeof stamped === "string" && stamped !== "" ? stamped : defaultHandle.embedder.modelName;
		const list = groups.get(model);
		if (list) list.push(chunk);
		else groups.set(model, [chunk]);
	}
	let hits = 0;
	let misses = 0;
	for (const [model, group] of groups) {
		const target = model === defaultHandle.embedder.modelName ? defaultHandle : await forModel(model);
		const stats = await embedChunks(group, target.embedder, target.cache);
		hits += stats.hits;
		misses += stats.misses;
	}
	return { hits, misses };
}

/** Parse recent git history into searchable chunks (upstream git_indexer.py). */
export async function indexCommits(
	projectDir: string,
	sinceSha: string | null,
	maxCommits = 200,
): Promise<{ chunks: Chunk[]; nodes: GraphNode[]; edges: GraphEdge[]; headSha: string | null }> {
	const rangeArg = sinceSha ? `${sinceSha}..HEAD` : `-${maxCommits}`;
	let metaOut: string;
	let filesOut: string;
	try {
		const meta = await execFileAsync(
			"git",
			["-c", "i18n.logOutputEncoding=UTF-8", "log", rangeArg, "--format=%H%n%an%n%ai%n%s%n%b%x00"],
			{ cwd: projectDir, maxBuffer: 32 * 1024 * 1024, encoding: "utf-8" },
		);
		metaOut = meta.stdout;
		const files = await execFileAsync(
			"git",
			["-c", "i18n.logOutputEncoding=UTF-8", "log", rangeArg, "--name-only", "--format=%H"],
			{ cwd: projectDir, maxBuffer: 32 * 1024 * 1024, encoding: "utf-8" },
		);
		filesOut = files.stdout;
	} catch {
		return { chunks: [], nodes: [], edges: [], headSha: null };
	}

	const changedFilesByHash = new Map<string, string[]>();
	let currentHash: string | null = null;
	for (const line of filesOut.split(/\r?\n/)) {
		const stripped = line.trim();
		if (!stripped) continue;
		if (/^[0-9a-f]{40}$/.test(stripped)) {
			currentHash = stripped;
			if (!changedFilesByHash.has(currentHash)) changedFilesByHash.set(currentHash, []);
		} else if (currentHash) {
			changedFilesByHash.get(currentHash)!.push(stripped);
		}
	}

	const chunks: Chunk[] = [];
	const nodes: GraphNode[] = [];
	const edges: GraphEdge[] = [];
	for (const record of metaOut.split("\x00")) {
		const trimmed = record.trim();
		if (!trimmed) continue;
		const lines = trimmed.split(/\r?\n/);
		if (lines.length < 4) continue;
		const commitHash = lines[0]!.trim();
		if (!/^[0-9a-f]{40}$/.test(commitHash)) continue;
		const author = lines[1]!.trim();
		const date = lines[2]!.trim();
		const subject = lines[3]!.trim();
		const body = lines.slice(4).join("\n").trim();
		const content = `${subject}\n\n${body}`.trim();
		const shortHash = commitHash.slice(0, 7);

		const metadata: Record<string, unknown> = { author, date, hash: commitHash, chunk_kind: "commit" };
		const parsedDate = Date.parse(date.replace(" ", "T"));
		if (!Number.isNaN(parsedDate)) metadata["modified_ts"] = parsedDate / 1000;

		chunks.push({
			id: `commit_${shortHash}`,
			content,
			chunkType: "commit",
			filePath: `git:${shortHash}`,
			startLine: 0,
			endLine: 0,
			language: "git",
			metadata,
			embedding: null,
			confidenceScore: 0,
			compressedContent: null,
		});
		nodes.push({
			id: `commit_${shortHash}`,
			nodeType: "commit",
			name: subject,
			filePath: `git:${shortHash}`,
			properties: {},
		});
		for (const fname of changedFilesByHash.get(commitHash) ?? []) {
			edges.push({
				sourceId: `commit_${shortHash}`,
				targetId: `file_${fname}`,
				edgeType: "modifies",
				properties: {},
			});
		}
	}

	let headSha: string | null = null;
	try {
		const head = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: projectDir, encoding: "utf-8" });
		headSha = head.stdout.trim() || null;
	} catch {
		headSha = null;
	}
	return { chunks, nodes, edges, headSha };
}

/**
 * Per-storage-dir indexing lock so concurrent reindex runs (auto-index kick,
 * lazy search kick, file watcher, manual /context-index) can't interleave.
 * In-process only — `acquireIndexLock` (index-lock.ts) is the cross-process
 * complement for multiple pi sessions on the same project.
 */
const pipelineLocks = new Map<string, Promise<unknown>>();

/**
 * Queue work behind every indexing run already registered for this storage
 * dir, and keep later runs queued until the work finishes. Reset uses this
 * instead of a one-shot idle wait: a reindex queued during that wait must not
 * open the stores while deletion is in progress.
 */
export async function withPipelineLock<T>(storageBase: string, work: () => T | Promise<T>): Promise<T> {
	const previous = pipelineLocks.get(storageBase) ?? Promise.resolve();
	const current = previous.then(() => work());
	pipelineLocks.set(
		storageBase,
		current.catch(() => undefined),
	);
	return current;
}

/**
 * Storage dir a run on `projectDirInput` writes to. Shared with the worker
 * offload, which must serialize its runs on the same key as in-process ones.
 */
export function indexStorageBase(config: Config, projectDirInput: string): string {
	return projectStorageDir(config.storagePath, fs.realpathSync(path.resolve(projectDirInput)));
}

export async function runIndexing(
	config: Config,
	projectDirInput: string,
	options: {
		full?: boolean;
		targetPath?: string | null;
		/** Automatic full-project runs only. Stop before migrations when the workspace exceeds this budget. */
		maxAutoFiles?: number;
		/**
		 * Automatic (background) run: on cross-process lock contention, skip
		 * immediately instead of waiting — the other session's run covers the
		 * same files. See runIndexing's body and index-lock.ts.
		 */
		automatic?: boolean;
		callbacks?: IndexCallbacks;
		/** Reuse an already-constructed backend/embedder (the long-lived server path);
		 * a null backend falls through to a fresh LocalBackend (used by resetIndex). */
		runtime?: IndexRuntime;
	} = {},
): Promise<IndexResult> {
	const projectDir = fs.realpathSync(path.resolve(projectDirInput));
	const storageBase = indexStorageBase(config, projectDir);
	fs.mkdirSync(storageBase, { recursive: true });

	return withPipelineLock(storageBase, async () => {
		// Cross-process gate (the pipeline lock above only serializes THIS
		// process): another pi session on the same project may be mid-run.
		// Automatic runs yield instantly — the other session's incremental run
		// covers the same files and manifest state converges, so skipping is
		// correct, not just cheap. Manual runs wait briefly for a peer run that
		// is about to finish, then report the skip instead of duplicating work.
		const acquired = await acquireIndexLock(storageBase, options.automatic ? 0 : manualLockWaitMs());
		if ("busy" in acquired) return { ...EMPTY_INDEX_RESULT, crossProcessSkipped: true };
		try {
			return await runIndexingLocked(config, projectDir, storageBase, options, options.runtime);
		} finally {
			acquired.lock.release();
		}
	});
}

/**
 * Reusable runtime handles a caller may hand the pipeline (engine tests and
 * the long-lived server path). `embedder` is the DEFAULT-partition embedder.
 * Issue #55: `partitionEmbedders` maps a partition model id to its embedder —
 * a test seam so partition runs never download a model; production builds
 * them lazily via selectBackend.
 */
export interface IndexRuntime<TReranker = unknown> {
	backend?: LocalBackend | null;
	embedder: Embedder;
	partitionEmbedders?: Map<string, Embedder>;
	/** Engine-only extra (the retriever's opt-in cross-encoder); unused by the pipeline. */
	reranker?: TReranker;
}

async function runIndexingLocked(
	config: Config,
	projectDir: string,
	storageBase: string,
	options: { full?: boolean; targetPath?: string | null; maxAutoFiles?: number; callbacks?: IndexCallbacks },
	runtime?: IndexRuntime,
): Promise<IndexResult> {
	let { full = false, targetPath = null } = options;
	const { callbacks = {} } = options;
	const { log, progress, phase } = callbacks;
	const runStartedMs = Date.now();

	// The caller only owns the backend it actually passed in; a null backend
	// (resetIndex dropped its closed handle) means the pipeline built its own
	// and must close it — otherwise its sqlite handles leak until exit.
	const ownsBackend = !runtime?.backend;
	const chunker = new Chunker();
	const manifest = new Manifest(path.join(storageBase, "manifest.json"));
	const result: IndexResult = {
		indexedFiles: [],
		skippedFiles: [],
		deletedFiles: [],
		totalChunks: 0,
		errors: [],
		cacheHits: 0,
		cacheMisses: 0,
	};

	const ignoreSet = new Set(config.indexerIgnore);
	const rootIgnoreSet = new Set(ROOT_ONLY_IGNORE);
	const cceignorePatterns = loadIgnorePatterns(projectDir);
	if (cceignorePatterns.length > 0) log?.(`  [.cceignore] ${cceignorePatterns.length} pattern(s) loaded`);
	phase?.("Scanning project files…");

	// PR #7 review fix: migrations below call manifest.clearEntries(), which
	// also erases the file list pruneFilesNotIn() needs to detect files that
	// vanished BEFORE this run. Snapshot the paths first so the prune step
	// can still delete their indexed chunks instead of orphaning them.
	const preMigrationPaths = Object.keys(manifest.fileEntries);
	// Checkpoints (below) persist the in-memory manifest mid-run. A run that
	// wiped or invalidated existing entries must NOT do that: the on-disk
	// manifest is what a resumed run derives its migration context from
	// (pre-migration paths, old schema version, git pointer). Checkpointing
	// after clearEntries() would persist the emptied state, so an interrupted
	// migration would resume as a plain incremental run and orphan FTS/graph
	// rows of vanished files or skip the git-history rebuild (Augment review,
	// PR #21). Migration runs save once at the end, exactly as before
	// checkpoints existed — losing resume progress there is fine; correctness
	// is not.
	let migrationRun = false;

	// The automatic file budget rides on the walk we already need. No second
	// directory scan or per-file stat pass is required. Reuse the completed
	// walk below, and stop at limit + 1 before any store migration can wipe an
	// existing index. A large manifest is an even cheaper early refusal.
	let precheckedFileList: string[] | null = null;
	if (options.maxAutoFiles !== undefined && targetPath === null) {
		if (preMigrationPaths.length > options.maxAutoFiles) {
			throw new AutomaticIndexFileLimitError(options.maxAutoFiles, preMigrationPaths.length);
		}
		precheckedFileList = await collectProjectFiles(
			iterProjectFiles(projectDir, projectDir, ignoreSet, rootIgnoreSet, {
				redactSecrets: config.indexerRedactSecrets,
				cceignorePatterns,
			}),
			options.maxAutoFiles,
		);
	}

	// Open stores only after the automatic guard has passed, so a refusal
	// cannot leak SQLite handles on the session's long-lived process.
	const backend = runtime?.backend ?? new LocalBackend(storageBase);

	// FTS deletes go through the rowid map (FTSStore.ensureRowidIndex). A manifest
	// last written without its marker may point at rows an older build inserted
	// unmapped, so the map is re-derived once; from then on the marker records
	// that table and map are maintained together.
	if (backend.ensureFtsRowidIndex(manifest.ftsLayout !== FTS_ROWID_LAYOUT)) manifest.ftsLayout = FTS_ROWID_LAYOUT;

	// Refuse unrecognized index formats outright (no compat reading): a
	// manifest we can't recognize — pre-versioning, corrupt, or a future
	// format — wipes every store and rebuilds from source below. The same gate
	// covers format changes (e.g. v3 added R1 context headers) that alter chunk
	// content WITHOUT changing the file on disk, which the content hash alone
	// would never catch.
	if (manifest.needsStoreReset) {
		log?.(
			`  [rebuild] index format v${manifest.schemaVersion} → v${CURRENT_SCHEMA_VERSION} — wiping stores, reindexing all files`,
		);
		backend.clear();
		manifest.clearEntries();
		// The wipe dropped the git-history chunks too; without resetting the
		// pointer the next full run would only fetch NEW commits and the old
		// ones would never come back.
		manifest.lastGitSha = null;
		// A wipe must rebuild everything in THIS run — a targeted run would
		// leave the index empty except for the one target file.
		if (targetPath !== null) {
			log?.("  [rebuild] escalating targeted run to full reindex after store reset");
			targetPath = null;
		}
		full = true;
		migrationRun = true;
	}

	// v4 → v5: `.al` files now chunk through the tree-sitter AL grammar (issue
	// #56). The manifest skips unchanged files by content hash, so the fallback
	// chunks they were indexed with would survive forever. Purge just those
	// files: every other language's chunks are byte-identical under the new
	// runtime, so wiping the stores would re-embed a whole project for nothing.
	// A targeted run cannot reach the other purged files, so it becomes a whole-
	// project walk (unchanged files are still skipped by hash). Like a store
	// reset, no checkpoint until the run completes: an interrupted purge leaves
	// the v4 marker on disk and is re-detected, never half-applied.
	if (manifest.alRechunkNeeded) {
		const alFiles = Object.keys(manifest.fileEntries).filter((rel) => languageForExtension(path.extname(rel)) === "al");
		if (alFiles.length > 0) {
			backend.deleteByFiles(alFiles);
			for (const rel of alFiles) manifest.remove(rel);
			log?.(
				`  [rebuild] index format v${manifest.schemaVersion} → v${CURRENT_SCHEMA_VERSION} — re-chunking ${alFiles.length} AL file(s) through the tree-sitter grammar`,
			);
			if (targetPath !== null) {
				log?.("  [rebuild] escalating targeted run to a full walk for the AL re-chunk");
				targetPath = null;
			}
			migrationRun = true;
		}
	}

	// ── Determine the file set ─────────────────────────────────────────────
	/**
	 * A file the inclusion policy now rejects must not leave stale chunks
	 * behind (upstream #127): purge its manifest entry and indexed rows so a
	 * targeted reindex is enough to enforce a new secret/ignore rule.
	 */
	const purgeIndexed = (rels: string[]): void => {
		const indexed = rels.filter((rel) => manifest.getHash(rel) !== undefined);
		if (indexed.length === 0) return;
		backend.deleteByFiles(indexed);
		for (const rel of indexed) {
			manifest.remove(rel);
			result.deletedFiles.push(rel);
			log?.(`  [delete] ${rel} (excluded by policy)`);
		}
		manifest.save();
	};
	let fileList: string[];
	if (targetPath) {
		const target = resolveWithin(projectDir, targetPath);
		if (fs.existsSync(target) && fs.statSync(target).isFile()) {
			const rel = path.relative(projectDir, target).replace(/\\/g, "/");
			if (SKIP_EXTENSIONS.has(path.extname(target).toLowerCase())) {
				purgeIndexed([rel]);
				fileList = [];
			} else if (
				targetExcluded(rel, {
					isDir: false,
					ignoreSet,
					rootIgnoreSet,
					redactSecrets: config.indexerRedactSecrets,
					patterns: cceignorePatterns,
				})
			) {
				// Ancestor segments included: the full walker would have pruned
				// the path before reaching this file (upstream #165b parity).
				result.skippedFiles.push(rel);
				purgeIndexed([rel]);
				fileList = [];
			} else {
				fileList = [target];
			}
		} else if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
			// Upstream #165b: the walk starts inside the target, so the target
			// path itself must first pass the same policy the full walker
			// enforces while descending — every segment vs `indexer.ignore`
			// (e.g. `dist/nested` is rejected because `dist` is), plus
			// `.cceignore` dir rules for the target and its ancestors.
			const rel = path.relative(projectDir, target).replace(/\\/g, "/");
			const excluded = targetExcluded(rel, {
				isDir: true,
				ignoreSet,
				rootIgnoreSet,
				redactSecrets: config.indexerRedactSecrets,
				patterns: cceignorePatterns,
			});
			if (excluded) {
				result.skippedFiles.push(rel);
				fileList = [];
			} else {
				fileList = await collectProjectFiles(
					iterProjectFiles(target, projectDir, ignoreSet, rootIgnoreSet, {
						redactSecrets: config.indexerRedactSecrets,
						cceignorePatterns,
					}),
				);
			}
			// Targeted runs skip the full-run prune below, so purge manifest
			// entries under this subtree the walk no longer yields: newly
			// excluded files, secret files, and deleted files (upstream
			// #127/#165b). Scoped to the target so siblings are untouched.
			const yielded = new Set(fileList.map((f) => path.relative(projectDir, f).replace(/\\/g, "/")));
			const underScope = (p: string): boolean => (rel === "" ? true : p === rel || p.startsWith(`${rel}/`));
			purgeIndexed(Object.keys(manifest.fileEntries).filter((p) => underScope(p) && !yielded.has(p)));
		} else {
			// Target vanished between runs (deleted file, or a branch switch removed it):
// prune instead of erroring out.
			const rel = path.relative(projectDir, target).replace(/\\/g, "/");
			if (manifest.getHash(rel) !== undefined) {
				backend.deleteByFiles([rel]);
				manifest.remove(rel);
				manifest.save();
				result.deletedFiles.push(rel);
				return result;
			}
			result.errors.push(`Target path not found: ${targetPath}`);
			return result;
		}
	} else {
		fileList = precheckedFileList ?? (await collectProjectFiles(
			iterProjectFiles(projectDir, projectDir, ignoreSet, rootIgnoreSet, {
				redactSecrets: config.indexerRedactSecrets,
				cceignorePatterns,
			}),
		));
	}

	log?.(`  [walk] ${fileList.length.toLocaleString()} file(s) in ${Date.now() - runStartedMs} ms`);
	// Warm up every AST grammar we're about to need (async, once).
	const languages = new Set<string>();
	for (const file of fileList) {
		const lang = LANGUAGE_MAP[path.extname(file).toLowerCase()];
		if (lang && isAstLanguage(lang)) languages.add(lang);
	}
	if (languages.size > 0) await warmupLanguages(languages);

	// ── Issue #53: project profile for the auto embedding model ─────────
	// Pure function over the walk we already paid for; persisted in the
	// manifest so the query side (engine.getEmbedder) resolves the same
	// model without re-walking. Recomputed on every full walk, so a project
	// that changes kind (docs → code) flips the model on its next run; the
	// model-identity migration gate then forces the reindex.
	let profile: ProjectProfile | null = manifest.embeddingProfile;
	if (targetPath === null && fileList.length > 0) {
		profile = computeProjectProfile(
			fileList.map((f) => path.relative(projectDir, f).replace(/\\/g, "/")),
			config.embeddingCodeRatio,
		);
		manifest.embeddingProfile = profile;
	} else if (!profile && manifest.hasEntries) {
		// Targeted run before any profile was stored: manifest entries are a
		// good-enough proxy for the file mix.
		profile = computeProjectProfile(Object.keys(manifest.fileEntries), config.embeddingCodeRatio);
	}

	// R7: every rel path this run touches (changed or not) plus everything
	// already indexed forms the resolution universe for import specifiers.
	const knownFiles = new Set<string>(Object.keys(manifest.fileEntries));
	for (const f of fileList) knownFiles.add(path.relative(projectDir, f).replace(/\\/g, "/"));
	// R7: cross-file call-graph state, filled during the batch loop, emitted
	// as chunk-to-chunk `calls` edges after ALL batches (so early files can
	// call symbols defined in late ones — order-independent).
	const runChunks: { id: string; filePath: string; identifiers: string[] }[] = [];
	const symbolOwners = new Map<string, { id: string; filePath: string }[]>();
	// PR #7 review: files whose chunks were (re)built this run, across ALL batches.
	const changedRelPaths = new Set<string>();
	/** The tree-sitter runtime abort that ended AST chunking for this run, if any. */
	// A holder object, not a bare let: the batch loop below is a closure, so control-flow
	// analysis would otherwise narrow a plain variable back to null where it is read.
	const runtimeFault: { current: { relPath: string; message: string; skipped: string[]; errorIndex: number } | null } = {
		current: null,
	};

	// ── Lazy embedder + cache ─────────────────────────────────────────────
	// holders.embedder is the DEFAULT-partition embedder (runtime seam or the
	// resolved local model). Issue #55: extra partition models get their own
	// embedder + cache on demand (extra map); EmbeddingCache is salted per
	// backend:model, so several instances over the same db file never collide
	// and a stored vector is only ever reused under the model that made it.
	const holders: { embedder: Embedder | null; cache: EmbeddingCache | null } = {
		embedder: runtime?.embedder ?? null,
		cache: null,
	};
	const extraEmbedders: Map<string, { embedder: Embedder; cache: EmbeddingCache }> = new Map();
	const openCache = (embedder: Embedder): EmbeddingCache =>
		new EmbeddingCache(path.join(storageBase, "embedding_cache.db"), { modelSalt: embedder.cacheSalt });
	const ensureEmbedder = async (): Promise<{ embedder: Embedder; cache: EmbeddingCache }> => {
		if (!holders.embedder) {
			// Issue #53: ONE resolver for query and index sides — the model id
			// passed to the backend picker is always the resolved one, never
			// "auto"/"local". When Ollama wins the backend race the resolved local
			// model is simply unused (Ollama path unchanged).
			const resolved = resolveLocalModel({ config, profile });
			const backendImpl = await selectBackend({
				model: resolved.model,
				ollamaModel: config.ollamaEmbedModel,
				ollamaUrl: resolveOllamaUrl(config),
				threads: resolveEmbedThreads(config.indexerEmbedThreads),
			});
			if (backendImpl.name === "local" && resolved.reason !== "config") {
				log?.(
					`  [embedding] auto -> ${backendImpl.modelName} (code ${Math.round(resolved.codeRatio * 100)}% ${
						profile?.kind === "code" ? "≥" : "<"
				} ${Math.round(config.embeddingCodeRatio * 100)}%)`,
				);
			}
			holders.embedder = new Embedder(backendImpl);
		}
		if (!holders.cache) holders.cache = openCache(holders.embedder);
		return { embedder: holders.embedder, cache: holders.cache };
	};
	/**
	 * Issue #55: embedder + cache for a partition model (lazily built). The
	 * default model maps to the default embedder, so a partition naming the
	 * same model shares the default table and costs nothing extra.
	 */
	const ensureEmbedderFor = async (model: string): Promise<{ embedder: Embedder; cache: EmbeddingCache }> => {
		const base = await ensureEmbedder();
		if (model === base.embedder.modelName) return base;
		const hit = extraEmbedders.get(model);
		if (hit) return hit;
		const injected = runtime?.partitionEmbedders?.get(model);
		const embedder =
			injected ?? new Embedder(await selectBackend({ model, threads: resolveEmbedThreads(config.indexerEmbedThreads) }));
		const entry = { embedder, cache: openCache(embedder) };
		extraEmbedders.set(model, entry);
		log?.(`  [embedding] partition model ${embedder.modelName} (${embedder.dimension} dims)`);
		return entry;
	};

	/**
	 * P2-C: embed plain texts (semantic-chunker units) through the same embedder
	 * + cache the chunk pass uses. Cache hits with a stale dimension surface as
	 * misses and get re-embedded — same anti-poison rule as embedChunks,
	 * because a unit vector is only ever consumed relatively (distances to
	 * neighbours).
	 */
	const embedTexts = async (texts: string[]): Promise<number[][]> => {
		const { embedder: emb, cache: cch } = await ensureEmbedder();
		const hashes = texts.map((t) => cch.contentHash(t));
		const cached = cch.getBatch(hashes, { expectedDim: emb.dimension });
		const out: number[][] = texts.map(() => []);
		const missIndices: number[] = [];
		for (let i = 0; i < texts.length; i++) {
			const hit = cached.get(hashes[i]!);
			if (hit && hit.length === emb.dimension) out[i] = hit;
			else missIndices.push(i);
		}
		if (missIndices.length > 0) {
			const vectors = await emb.embedTexts(missIndices.map((i) => texts[i]!));
			missIndices.forEach((mi, k) => {
				out[mi] = vectors[k]!;
				cch.put(hashes[mi]!, vectors[k]!);
			});
		}
		return out;
	};

	// Everything after this point can reject (embed failures, backend
	// crashes, IO). The finally at the end of the function releases the
	// cache/backend handles on every path: an open handle wedges re-runs
	// and tests (on Windows an open handle makes the storage directory
	// undeletable, which is how this was caught).
	try {

		// ── Issue #55: per-folder partition routing ─────────────────────────
		// The default embedder is resolved EAGERLY whenever there is work, even
		// for a run over unchanged files: the skip rule below compares each
		// file's recorded model with the model it resolves to NOW, which needs
		// the concrete default model id. Costs nothing on the steady state (the
		// gate below initialises it anyway as soon as a manifest exists).
		let fileModelFor: (rel: string) => string;
		// What a file with NO recorded model is assumed to be embedded with: the
		// default partition model. A legacy (pre-#55) manifest therefore reads
		// as "all default" and is left alone until a partition really moves it.
		let defaultModelForRouting = "";
		if (fileList.length > 0) {
			const base = await ensureEmbedder();
			if (config.embeddingPartitions.length > 0 && base.embedder.backendName !== "local") {
				// Ollama path unchanged (issue #55 non-goal): one backend, one model.
				log?.(
					`  [embedding] embedding.partitions ignored: backend '${base.embedder.backendName}' serves one model (${base.embedder.modelName})`,
				);
			}
			const defaultModel = base.embedder.modelName;
			const partitions =
				base.embedder.backendName === "local" ? config.embeddingPartitions : [];
			fileModelFor = (rel: string): string => resolveModelForFile(rel, partitions, defaultModel);
			defaultModelForRouting = defaultModel;
		} else {
			const pending = holders.embedder?.modelName ?? "";
			fileModelFor = () => pending;
			defaultModelForRouting = pending;
		}

		/**
		 * Issue #55 heal: a partition table whose DDL dim no longer matches its
		 * model's embedder (model re-pulled in another size, interrupted rebuild)
		 * would make every insert throw. Drop just that table and forget the
		 * file_models entries pointing at it, so the matching files re-embed in
		 * this run while every other partition is untouched. The DEFAULT table
		 * is guarded by the dim/model migration gate below, not here.
		 */
		const healPartitionTable = async (model: string): Promise<void> => {
			const table = partitionTableName(model);
			if (backend.declaredVecDimFor(table) === null) return; // absent: created on first ingest
			const handle = await ensureEmbedderFor(model);
			const declared = backend.declaredVecDimFor(table);
			if (declared === null || declared === handle.embedder.dimension) return;
			log?.(`  [partition] rebuilding ${table}: dim ${declared} → ${handle.embedder.dimension} for model ${model}`);
			backend.dropVecPartition(table);
			for (const rel of Object.keys(manifest.fileEntries)) {
				if (manifest.fileModel(rel) === model) manifest.setFileModel(rel, "");
			}
		};

		// Dimension/model migration: a backend or model swap invalidates every
		// stored vector. Three signals count: the manifest dim (recorded at the
		// last run), the dim declared by the on-disk chunks_vec DDL, and — issue
		// #53 — the model IDENTITY: MiniLM, gte-small and bge-small are all
		// 384-dim, so a dim check alone let a same-dim model swap keep the
		// previous model's vectors in vectors.db for unchanged files (content
		// hash matches → file skipped) while EmbeddingCache, salted by
		// backend:model, correctly missed — a silently mixed-model index. A
		// manifest from before model identity was recorded (null) reads as the
		// legacy per-backend default, so a legacy index only migrates when the
		// model actually differs from it.
		if (fileList.length > 0 && manifest.hasEntries) {
			const { embedder: emb } = await ensureEmbedder();
			const storeDim = backend.declaredVecDim();
			const dimChanged =
				(manifest.embeddingDim !== null && manifest.embeddingDim !== emb.dimension) ||
				(storeDim !== null && storeDim !== emb.dimension);
			const legacyDefaultModel = emb.backendName === "ollama" ? DEFAULT_OLLAMA_MODEL : DEFAULT_LOCAL_MODEL;
			const indexedModel = manifest.embeddingModel ?? legacyDefaultModel;
			const modelChanged = indexedModel !== emb.modelName;
			if (dimChanged || modelChanged) {
				log?.(
					`  [migration] embedding model changed (${indexedModel} → ${emb.modelName}, dim manifest=${manifest.embeddingDim ?? "?"}, store=${storeDim ?? "?"} → ${emb.dimension}, backend=${emb.backendName}) — forcing full reindex`,
				);
				manifest.clearEntries();
				// The model swap dropped stored vectors (git history included); reset
				// the pointer so the next full run re-fetches those commits too.
				manifest.lastGitSha = null;
				// Targeted runs walk one subtree, so clearEntries alone would leave
				// the untouched siblings' old-model vectors searchable — a mixed-model
				// index until the next full run. Wipe their rows so the index stays
				// consistent (empty beats mixed). Full runs re-index everything anyway,
				// and dim changes already rebuild the vec table.
				if (modelChanged && !dimChanged && targetPath !== null && preMigrationPaths.length > 0) {
					backend.deleteByFiles(preMigrationPaths);
				}
				migrationRun = true;
			}
		}

		const currentRelPaths = new Set<string>();
		const totalBatches = Math.max(1, Math.ceil(fileList.length / BATCH));
		let totalCacheHits = 0;
		let totalCacheMisses = 0;
		// The first successful batch checkpoints immediately; later writes are
		// rate-limited. An interrupted run can therefore skip completed batches
		// without paying a manifest write for every file. Migration runs are
		// exempt (see migrationRun above): their manifest stays untouched on
		// disk until the run completes.
		let lastManifestCheckpoint = 0;
		const checkpointManifest = () => {
			if (migrationRun) return;
			const now = Date.now();
			if (now - lastManifestCheckpoint < MANIFEST_CHECKPOINT_MS) return;
			manifest.save();
			lastManifestCheckpoint = now;
		};

		/**
		 * Prep one batch (reads, chunking, graph arrays) without embedding it.
		 * The caller keeps at most one embed in flight so this prep — the
		 * expensive sync work — runs inside the previous batch's embed wait.
		 */
		const prepBatch = async (batchIndex: number): Promise<PreparedBatch> => {
			// Cooperative yield: the loops below do sync I/O, tree-sitter parsing
			// and ONNX inference on the main thread. Without a breather per unit
			// of work the pi UI starves for the whole run (bench-event-loop.mts:
			// ~0.5-0.9 s event-loop stalls per batch before this).
			await yieldToEventLoop();
			const batchPaths = fileList.slice(batchIndex, batchIndex + BATCH);
			const toChunk: { filePath: string; relPath: string; content: string; contentHash: string; language: string }[] = [];

			for (const filePath of batchPaths) {
				await yieldToEventLoop();
				const relPath = path.relative(projectDir, filePath).replace(/\\/g, "/");
				currentRelPaths.add(relPath);
				let content = safeRead(filePath);
				if (content === null) {
					result.skippedFiles.push(relPath);
					log?.(`  [skip] ${relPath} (binary or unreadable)`);
					continue;
				}
				if (config.indexerRedactSecrets) {
					const redacted = redactSecrets(content);
					if (redacted.labels.length > 0) {
						content = redacted.text;
						log?.(`  [redact] ${relPath} (${redacted.labels.length} secret(s))`);
					}
				}
				const contentHash = sha256Hex(content);
				// Issue #55: a file is (re-)embedded when its content changed OR the
				// model it resolves to differs from the one its vectors were embedded
				// with. This is the payoff of per-file identity: adding or removing a
				// partition re-embeds ONLY the matching files, nothing else. A file
				// with NO recorded model (pre-#55 manifest) is assumed to be in the
				// default partition, so a legacy index behaves exactly as before and
				// is not re-embedded on upgrade.
				const fileModel = fileModelFor(relPath);
				const recordedModel = manifest.fileModel(relPath) ?? defaultModelForRouting;
				if (!full && !manifest.hasChanged(relPath, contentHash) && recordedModel === fileModel) {
					log?.(`  [skip] ${relPath} (unchanged)`);
					continue;
				}
				if (manifest.getHash(relPath) !== undefined && recordedModel !== fileModel) {
					log?.(`  [partition] ${relPath}: ${manifest.fileModel(relPath) ?? "?"} → ${fileModel}`);
				}
				toChunk.push({
					filePath,
					relPath,
					content,
					contentHash,
					language: LANGUAGE_MAP[path.extname(filePath).toLowerCase()] ?? "plaintext",
				});
			}

			const batchChunks: Chunk[] = [];
			const batchNodes: GraphNode[] = [];
			const batchEdges: GraphEdge[] = [];
			const batchFilesToReplace: string[] = [];
			const batchManifestUpdates: [string, string][] = [];
			const batchIndexed: string[] = [];
			// Issue #55: resolved model per file in this batch (written to
			// manifest.file_models after a successful ingest).
			const batchFileModels = new Map<string, string>();

			for (const item of toChunk) {
				await yieldToEventLoop();
				// A tree-sitter runtime abort leaves the parser dead for the rest of the
				// run (every later parse fails the same way). Stop spending the run on
				// it: the remaining AST files are skipped quietly and stay out of the
				// manifest, so the next run — on a fresh runtime — retries them.
				if (runtimeFault.current && isAstLanguage(item.language)) {
					runtimeFault.current.skipped.push(item.relPath);
					continue;
				}
				changedRelPaths.add(item.relPath);
				let chunks: Chunk[] = [];
				let importedModules: string[] = [];
				let importSpecs: string[] = [];
				try {
					if (isAstLanguage(item.language)) {
						const out = chunker.chunkWithImports(item.content, item.relPath, item.language, {
								// AST files never see "semantic-prose": it is a prose-only
								// strategy, so map it to the legacy walk for code.
								chunking: config.indexerChunking === "ast-density" ? "ast-density" : "legacy",
								budgetChars: config.indexerChunkBudgetChars,
							});
						chunks = out.chunks;
						importedModules = out.imports;
						importSpecs = out.importSpecs;
					}
					if (chunks.length === 0 && isProseLanguage(item.language)) {
						// P2-C: heading-less unstructured prose may chunk by embedding-
						// similarity breakpoints (extra embed pass per file). Falls back
						// to chunkProse when not eligible, structured, or embed fails.
						if (config.indexerChunking === "semantic-prose" && !proseHasStructure(item.content, item.language)) {
							try {
								chunks = await chunkSemanticProse(
									item.content,
									item.relPath,
									item.language,
									config.indexerChunkBudgetChars,
									embedTexts,
								);
							} catch {
								chunks = []; // embedder hiccups degrade to deterministic packing
							}
						}
						if (chunks.length === 0) {
							// Prose P0: heading/paragraph sections instead of one whole-file
							// chunk (docs/RESEARCH-COMPETITORS.md §4). Yields [] for empty
							// files, which fall through to the legacy whole-file fallback.
							chunks = chunkProse(item.content, item.relPath, item.language, config.indexerChunkBudgetChars);
						}
					}
					if (chunks.length === 0) {
						// Fallback: module-level chunk (upstream _fallback_chunk).
						// Structured non-AST files (JSON, YAML, ...) still land here.
						chunks = [
							{
								id: sha256Hex(`${item.relPath}:module`).slice(0, 16),
								content: item.content,
								chunkType: "module",
								filePath: item.relPath,
								startLine: 1,
								endLine: Math.max(1, item.content.trim().split("\n").length),
								language: item.language,
								metadata: {},
								embedding: null,
								confidenceScore: 0,
								compressedContent: null,
							},
						];
					}
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					if (isParserRuntimeFault(err)) {
						// One error for the whole cascade, finalized with the skip count
						// after the batch loop instead of one line per file.
						runtimeFault.current = { relPath: item.relPath, message, skipped: [], errorIndex: result.errors.length };
						result.errors.push("");
					} else {
						result.errors.push(`Chunking failed for ${item.relPath}: ${message}`);
					}
					continue;
				}

				// Stamp mtime so the recency weight has real signal.
				let mtime: number | null = null;
				try {
					mtime = fs.statSync(item.filePath).mtimeMs / 1000;
				} catch {
					mtime = null;
				}
				if (mtime !== null) for (const c of chunks) c.metadata["modified_ts"] = mtime;

				batchFilesToReplace.push(item.relPath);
				const fileNodeId = `file_${item.relPath}`;
				batchNodes.push({
					id: fileNodeId,
					nodeType: "file",
					name: path.basename(item.filePath),
					filePath: item.relPath,
					properties: {},
				});
				for (const spec of importSpecs) {
					// R7: resolve relative specifiers to a real indexed file. Before this,
					// edges pointed at `module_<spec>` nodes that were never created, so
					// every imports-edge JOIN silently produced nothing and
					// related_context / getRelatedFilePaths were dead code. Bare package
					// imports ("react", "node:fs") stay out: they resolve to nothing in
					// the index and would only add noise.
					const resolved = resolveImportPath(spec, item.relPath, knownFiles);
					if (resolved) {
						batchEdges.push({
							sourceId: fileNodeId,
							targetId: `file_${resolved}`,
							edgeType: "imports",
							properties: {},
						});
					}
				}
				for (const chunk of chunks) {
					const nodeName =
						(typeof chunk.metadata["unit"] === "string" && chunk.metadata["unit"]) ||
						(chunk.content.includes("(") ? chunk.content.split("(")[0]!.split(":").pop()!.trim() : chunk.id);
					batchNodes.push({
						id: chunk.id,
						nodeType: CHUNK_TO_NODE_TYPE[chunk.chunkType] ?? "module",
						name: nodeName,
						filePath: item.relPath,
						properties: {},
					});
					batchEdges.push({
						sourceId: fileNodeId,
						targetId: chunk.id,
						edgeType: "defines",
						properties: {},
					});
					// R7 calls-graph collection (raw content, before the context header
					// prepends file paths and `defines:` lists that would pollute the
					// identifier set).
					const unit = typeof chunk.metadata["unit"] === "string" ? chunk.metadata["unit"] : "";
					if (chunk.chunkType === "function" || chunk.chunkType === "class") {
						const short = unit.includes(".") ? unit.slice(unit.lastIndexOf(".") + 1) : unit;
						if (short.length >= 3 && !CALL_GRAPH_STOPLIST.has(short)) {
							let owners = symbolOwners.get(short);
							if (!owners) symbolOwners.set(short, (owners = []));
							owners.push({ id: chunk.id, filePath: item.relPath });
						}
					}
					// Prose sections carry prose words, not call-graph identifiers:
					// only chunks of parsed code feed the calls derivation, or shared
					// vocabulary between two documents would become `calls` edges.
					if (chunk.chunkType !== "module" && isAstLanguage(item.language)) {
						runChunks.push({
							id: chunk.id,
							filePath: item.relPath,
							identifiers: extractIdentifiers(chunk.content),
						});
					}
				}
				// R1 context headers go on LAST: graph node names above derive from raw
				// content, and every downstream consumer (embed, FTS, compression,
				// expand_chunk) reads `chunk.content`, so one prepend covers them all.
				if (config.indexerContextHeaders) {
					for (const chunk of chunks) applyContextHeaderToChunk(chunk, importedModules);
				}
				// Issue #55: stamp the partition model on every chunk so embedChunks
				// picks the right embedder and VectorStore.ingest the right table.
				const itemModel = fileModelFor(item.relPath);
				for (const chunk of chunks) chunk.metadata[CHUNK_MODEL_META] = itemModel;
				batchFileModels.set(item.relPath, itemModel);
				batchChunks.push(...chunks);
				batchManifestUpdates.push([item.relPath, item.contentHash]);
				batchIndexed.push(item.relPath);
			}

			progress?.(Math.min(batchIndex + batchPaths.length, fileList.length), fileList.length);

			return {
				batchChunks,
				batchNodes,
				batchEdges,
				batchFilesToReplace,
				batchManifestUpdates,
				batchIndexed,
				batchFileModels,
				toChunk,
			};
		};

		/** Ingest a prepared batch. Its embed already resolved (or was not needed). */
		const finishBatch = (b: PreparedBatch, stats: { hits: number; misses: number }): void => {
			totalCacheHits += stats.hits;
			totalCacheMisses += stats.misses;
			if (b.batchChunks.length > 0) {
				// Per-batch deletes happen AFTER embed succeeds, so an embed failure
				// can never wipe previously-indexed rows.
				backend.deleteByFiles(b.batchFilesToReplace);
				// Issue #55: chunks stamped with the default model go to chunks_vec;
				// the store needs the default id to tell them from partition chunks.
				backend.ingest(b.batchChunks, b.batchNodes, b.batchEdges, { defaultModel: holders.embedder?.modelName });
			} else if (b.batchFilesToReplace.length > 0) {
				backend.deleteByFiles(b.batchFilesToReplace);
			}
			if (b.batchChunks.length > 0 || b.batchFilesToReplace.length > 0) {
				for (const [rel, hash] of b.batchManifestUpdates) manifest.update(rel, hash);
				// Issue #53/#55: record which model each file's vectors were embedded
				// with. The next run compares it with the model the file resolves to
				// and re-embeds the file alone when they differ.
				for (const [rel, model] of b.batchFileModels) manifest.setFileModel(rel, model);
				result.indexedFiles.push(...b.batchIndexed);
				result.totalChunks += b.batchChunks.length;
			}
			result.skippedFiles.push(...b.toChunk.filter((t) => !b.batchIndexed.includes(t.relPath)).map((t) => t.relPath));
			if (b.batchManifestUpdates.length > 0) checkpointManifest();
		};

		/** Start the embed WITHOUT awaiting it: its wait is where the next batch's prep runs. */
		const startEmbed = (b: PreparedBatch, batchIndex: number): Promise<{ hits: number; misses: number }> => {
			return (async () => {
				const base = await ensureEmbedder();
				manifest.embeddingDim = base.embedder.dimension;
				manifest.embeddingModel = base.embedder.modelName;
				// Issue #55: every chunk already carries its resolved model, so the
				// partitioned embed needs no routing decision here.
				return embedChunksPartitioned(b.batchChunks, base, ensureEmbedderFor);
			})();
		};

		// Pipelined driver: while batch N's embed is in flight (the network/CPU
		// wait), batch N+1's prep — file reads and tree-sitter parsing — runs on
		// the main thread, and batch N's sqlite ingest happens between embeds.
		// One embed in flight at a time; manifest is only updated after ingest,
		// so an interrupted run resumes exactly like the sequential version.
		let carry: { prepared: PreparedBatch; embedPromise: Promise<{ hits: number; misses: number }> } | null = null;
		for (let batchIndex = 0; batchIndex < fileList.length; batchIndex += BATCH) {
			const prepared = await prepBatch(batchIndex);
			// One status line per batch, embed or not: a run over mostly unchanged
			// files would otherwise report nothing between start and finish.
			const batchNumber = Math.floor(batchIndex / BATCH) + 1;
			const done = Math.min(batchIndex + BATCH, fileList.length).toLocaleString();
			phase?.(
				prepared.batchChunks.length > 0
					? `Embedding ${prepared.batchChunks.length.toLocaleString()} chunks — batch ${batchNumber}/${totalBatches}, ${done}/${fileList.length.toLocaleString()} files`
					: `Scanning batch ${batchNumber}/${totalBatches} — ${done}/${fileList.length.toLocaleString()} files`,
			);
			if (carry) {
				finishBatch(carry.prepared, await carry.embedPromise);
				carry = null;
			}
			if (prepared.batchChunks.length > 0) {
				// Issue #55: make sure every partition this batch writes to is at the
				// right dim before the embed starts inserting into it.
				for (const model of new Set(prepared.batchFileModels.values())) await healPartitionTable(model);
				const embedPromise = startEmbed(prepared, batchIndex);
				// Attach a no-op catch NOW: if the embed rejects mid-prep of the
				// next batch, it must not fire as an unhandled rejection before
				// its real await below (which still throws the original error).
				embedPromise.catch(() => undefined);
				carry = { prepared, embedPromise };
			} else {
				finishBatch(prepared, { hits: 0, misses: 0 });
			}
		}
		if (carry) finishBatch(carry.prepared, await carry.embedPromise);
	if (runtimeFault.current) {
		const { relPath, message, skipped, errorIndex } = runtimeFault.current;
		result.errors[errorIndex] =
			`Tree-sitter aborted while chunking ${relPath} (${message}). ` +
			(skipped.length > 0
				? `${skipped.length} later file(s) were skipped instead of failing one by one; they are retried on the next run.`
				: "No later file was affected.");
		log?.(`  [chunk] tree-sitter runtime aborted at ${relPath}; ${skipped.length} file(s) left for the next run`);
	}
	const batchesDoneMs = Date.now();
	log?.(`  [batches] ${result.indexedFiles.length.toLocaleString()} file(s), ${result.totalChunks.toLocaleString()} chunk(s) in ${batchesDoneMs - runStartedMs} ms`);

		// ── R7: emit chunk→chunk calls edges ──────────────────────────────────
		phase?.("Deriving call edges…");
		// One indexed scan tells both end-of-run passes which files are code and
		// which are prose, instead of loading every file's chunks to find out. On
		// a 10k-file repo that read ~40 MB of chunk text per run, on every save.
		const fileLanguages = backend.fileLanguages();
		// Runs AFTER all batches so the symbol table is complete regardless of
		// batch order. Cross-file only: intra-file structure is already covered
		// by file/defines edges. Capped per chunk — a retrieval prior, not a
		// faithful call graph.
		{
			// PR #7 review fix (incremental call graph): derive over ALL indexed
			// files, not just this run's changes. deleteByFiles(changed) removes
			// call edges touching changed chunk nodes in BOTH directions, so a
			// run-only derivation silently dropped (a) changed files' calls into
			// unchanged files and (b) unchanged callers' edges into changed files.
			// Re-deriving from every indexed file recreates exactly the deleted
			// edges; unchanged→unchanged duplicates collapse on the edge PK
			// (INSERT OR REPLACE).
			const callsEdges: GraphEdge[] = [];
			const derivationSources = [...runChunks];
			const changedThisRun = changedRelPaths;
			for (const rel of Object.keys(manifest.fileEntries)) {
				if (changedThisRun.has(rel)) continue;
				if (!isAstLanguage(fileLanguages.get(rel) ?? "")) continue;
				for (const stored of backend.chunksByFile(rel, 500)) {
					if (stored.chunkType === "module") continue;
					// Same gate as the run-only path above: prose sections are no
					// more call-graph material when read back from storage.
					if (!isAstLanguage(stored.language)) continue;
					derivationSources.push({
						id: stored.id,
						filePath: rel,
						// Stored content carries the R1 context header; strip it so
						// header tokens cannot pollute the identifier set.
						identifiers: extractIdentifiers(stripContextHeader(stored.content)),
					});
				}
			}
			// Symbol owners over all files: run chunks first (fresh), then graph
			// nodes of files that did not change (they are still valid).
			for (const node of backend.listSymbolNodes()) {
				if (changedThisRun.has(node.filePath)) continue;
				const short = node.name.includes(".") ? node.name.slice(node.name.lastIndexOf(".") + 1) : node.name;
				if (short.length < 3 || CALL_GRAPH_STOPLIST.has(short)) continue;
				let owners = symbolOwners.get(short);
				if (!owners) symbolOwners.set(short, (owners = []));
				owners.push({ id: node.id, filePath: node.filePath });
			}
			for (const src of derivationSources) {
				let out = 0;
				for (const ident of src.identifiers) {
					if (out >= CALLS_EDGES_PER_CHUNK) break;
					for (const owner of symbolOwners.get(ident) ?? []) {
						if (owner.filePath === src.filePath) continue;
						callsEdges.push({ sourceId: src.id, targetId: owner.id, edgeType: "calls", properties: {} });
						out += 1;
						if (out >= CALLS_EDGES_PER_CHUNK) break;
					}
				}
			}
			if (callsEdges.length > 0) {
					backend.ingest([], [], callsEdges);
					log?.(`  [graph] ${callsEdges.length} cross-file call edge(s) in ${Date.now() - batchesDoneMs} ms`);
				}
		}

		// ── WP3: markdown reference edges ────────────────────────────────────
		const callsDoneMs = Date.now();
		phase?.("Linking document references…");
		// Runs AFTER all batches and over ALL indexed prose files, for the same
		// order-independence reasons as the calls derivation above:
		// - line attribution comes from a fence/frontmatter-aware scan of the
		//   RAW file, so a fenced block that packSegment split into line windows
		//   cannot leak example links (a continuation chunk starts with no fence
		//   state) nor hide real links after a stray closing fence;
		// - links resolve against the CURRENT file set, so a target created after
		//   the source was indexed self-heals on the next run instead of waiting
		//   for a source edit or full rebuild (incremental review fix);
		// - prose only: code files keep their calls/imports graph, and a doc-link
		//   string inside code must not become an edge.
		{
			const refEdges: GraphEdge[] = [];
			const refSources: string[] = [];
			let derivedFiles = 0;
			// The pass follows the file's text on DISK, not the indexed copy, so an
			// edit that was never re-indexed still heals here. A file can only be
			// skipped when three things hold at once: its edges were derived from
			// exactly the content the manifest holds (refHash == manifest hash),
			// it was not re-indexed in this run (re-chunking can change the chunk
			// ids its edges hang off), and no file appeared or disappeared since (a
			// link resolves against the file set). Anything else is re-derived.
			// Without this every save re-read every prose file in the repo — the
			// largest single cost of a run on a large workspace.
			const previousPaths = new Set(preMigrationPaths);
			const fileSetUnchanged =
				!targetPath &&
				[...currentRelPaths].every((rel) => previousPaths.has(rel)) &&
				[...previousPaths].every((rel) => currentRelPaths.has(rel));
			const upToDate = (rel: string): boolean =>
				fileSetUnchanged &&
				!changedRelPaths.has(rel) &&
				manifest.refHash(rel) !== undefined &&
				manifest.refHash(rel) === manifest.getHash(rel)?.slice(0, 16);
			for (const rel of Object.keys(manifest.fileEntries)) {
				// Same cheap gate as the calls pass: skip non-prose files before
				// loading anything.
				if (!isProseLanguage(fileLanguages.get(rel) ?? "")) continue;
				if (upToDate(rel)) continue;
				// Round 2: one file's chunks are bounded by MAX_FILE_BYTES, so a
				// large limit is safe; the 500 cap silently truncated heading-less
				// notes that pack to thousands of chunks, orphaning their links.
				const stored = backend.chunksByFile(rel, 100_000);
				if (stored.length === 0 || !isProseLanguage(stored[0]!.language)) continue;
				const abs = path.join(projectDir, rel);
				let raw: string;
				try {
					// Round 2: mirror the batch path's safeRead guard — a file that
					// outgrew MAX_FILE_BYTES must not be read here either (this pass
					// would otherwise load content the indexer itself rejected).
					if (fs.statSync(abs).size > MAX_FILE_BYTES) continue;
					// Round 3/4: chunking runs on REDACTED content (see the batch
					// loop), so stored line numbers are redacted coordinates when
					// redaction is ON. Mirror the batch condition EXACTLY — with
					// indexerRedactSecrets off the batch chunks raw text and this
					// pass must attribute against raw coordinates too.
					const text = fs.readFileSync(abs, "utf-8");
					const red = config.indexerRedactSecrets ? redactSecrets(text) : null;
					raw = red && red.labels.length > 0 ? red.text : text;
				} catch {
					continue; // unreadable now: keep the edges it already contributed
				}
				// `raw` is exactly what the batch path hashed for the manifest
				// (redacted when redaction found something), so equality with the
				// manifest hash later means "edges match the indexed content".
				manifest.setRefHash(rel, sha256Hex(raw).slice(0, 16));
				derivedFiles += 1;
				// Round 2: replace, do not just add. Links removed from the source
				// (edit reverted, target never reindexed) must not linger as stale
				// rows once the raw file no longer contains them. The drop happens
				// in one transaction for all files below; an unreadable file keeps
				// the edges it already contributed.
				refSources.push(...stored.map((c) => c.id));
				for (const link of extractDocLinkTargets(raw)) {
					const resolved = resolveDocLink(link.target, rel, knownFiles);
					if (resolved === null || resolved === rel) continue;
					// Round 2: `find` by startLine picks the outline parent
					// (startLine 1, endLine EOF) for every line, stealing links from
					// the sections that own them. Prefer the TIGHTEST covering range
					// (a section beats the parent; ties keep source order); the last
					// chunk catches trailing-line drift from the legacy endLine =
					// trim() computation.
					let owner = stored[stored.length - 1]!;
					let bestSpan = Number.POSITIVE_INFINITY;
					for (const c of stored) {
						if (link.line < c.startLine || link.line > c.endLine) continue;
						const span = c.endLine - c.startLine;
						if (span < bestSpan) {
							bestSpan = span;
							owner = c;
						}
					}
					refEdges.push({
						sourceId: owner.id,
						targetId: `file_${resolved}`,
						edgeType: "references",
						properties: {},
					});
				}
			}
			backend.replaceEdgesFrom(refSources, "references", refEdges);
			log?.(
				`  [graph] ${refEdges.length} doc reference edge(s) from ${derivedFiles > 0 ? `${derivedFiles} file(s)` : "no file needed re-reading"} in ${Date.now() - callsDoneMs} ms`,
			);
		}

		// ── Git history on full runs ──────────────────────────────────────────
		if (full && !targetPath && fs.existsSync(path.join(projectDir, ".git"))) {
			try {
				const git = await indexCommits(projectDir, manifest.lastGitSha);
				if (git.chunks.length > 0) {
					const { embedder: emb, cache: cch } = await ensureEmbedder();
					manifest.embeddingDim = emb.dimension;
					manifest.embeddingModel = emb.modelName;
					phase?.(`Embedding ${git.chunks.length} git commits…`);
					const stats = await embedChunks(git.chunks, emb, cch);
					totalCacheHits += stats.hits;
					totalCacheMisses += stats.misses;
					// Commits are never stamped with a model → default table.
					backend.ingest(git.chunks, git.nodes, git.edges, { defaultModel: emb.modelName });
					result.totalChunks += git.chunks.length;
					if (git.headSha) manifest.lastGitSha = git.headSha;
					log?.(`  [git] ${git.chunks.length} commit(s) indexed`);
				}
			} catch (err) {
				result.errors.push(`git history indexing failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		// ── Prune files that vanished from disk ───────────────────────────────
		if (!targetPath) {
			const previousPaths = new Set([...Object.keys(manifest.fileEntries), ...preMigrationPaths]);
			const removed = [...previousPaths].filter((rel) => !currentRelPaths.has(rel));
			if (removed.length > 0) {
				backend.deleteByFiles(removed);
				for (const rel of removed) {
					manifest.remove(rel);
					result.deletedFiles.push(rel);
					log?.(`  [delete] ${rel} (no longer on disk)`);
				}
			}
		}

		if (holders.cache) {
			result.cacheHits = holders.cache.hitCount;
			result.cacheMisses = holders.cache.missCount;
			// Issue #55: partition caches tally their own hits/misses.
			for (const { cache } of extraEmbedders.values()) {
				result.cacheHits += cache.hitCount;
				result.cacheMisses += cache.missCount;
			}
		} else {
			result.cacheHits = totalCacheHits;
			result.cacheMisses = totalCacheMisses;
		}

		if (holders.embedder) {
			manifest.embeddingDim = holders.embedder.dimension;
			manifest.embeddingModel = holders.embedder.modelName;
		}
		manifest.save();
		return result;
	} finally {
		// Release handles on EVERY path: a mid-run rejection (embed failure,
		// backend crash) must not leak them. Success-path bookkeeping above
		// reads the live counters before this closes the cache.
		for (const { cache } of extraEmbedders.values()) cache.close();
		if (holders.cache) holders.cache.close();
		if (ownsBackend) backend.close();
	}
}

/** Directory patterns need re-checking against every ancestor for single files. */
function cceignoreMatchesFile(relPosix: string, patterns: string[]): boolean {
	if (matchesAny(relPosix, false, patterns)) return true;
	const parts = relPosix.split("/");
	for (let i = 1; i < parts.length; i++) {
		if (matchesAny(parts.slice(0, i).join("/"), true, patterns)) return true;
	}
	return false;
}

// ── R7 helpers: import resolution + call-graph vocabulary ─────────────────

/** Cap per chunk for calls edges: a prior, not a faithful call graph. */
const CALLS_EDGES_PER_CHUNK = 8;
/** Max unique identifiers kept per chunk (first occurrences win). */
const IDENTIFIERS_PER_CHUNK = 60;

/** Words that name a chunk never worth a calls edge. */
const CALL_GRAPH_STOPLIST = new Set([
	"const", "let", "var", "function", "class", "return", "string", "number", "boolean", "object",
	"void", "null", "undefined", "true", "false", "this", "import", "export", "default", "type",
	"interface", "extends", "implements", "constructor", "static", "readonly", "public", "private",
	"protected", "async", "await", "Promise", "Object", "Array", "String", "Number", "Boolean",
	"Math", "JSON", "Error", "console", "process", "require", "module", "exports", "Map", "Set",
	"Date", "Symbol", "Buffer", "path", "fs", "os", "unknown", "never", "text", "params", "options",
	"value", "values", "result", "results", "data", "content", "item", "items", "name", "file", "files",
	"line", "lines", "index", "length", "score", "query", "chunk", "chunks",
]);

/** Unique identifier-ish words in a chunk, capped (first occurrences win). */
function extractIdentifiers(content: string): string[] {
	const seen = new Set<string>();
	const re = /[A-Za-z_$][A-Za-z0-9_$]*/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(content)) !== null && seen.size < IDENTIFIERS_PER_CHUNK) {
		const w = m[0];
		if (w.length >= 3 && !CALL_GRAPH_STOPLIST.has(w)) seen.add(w);
	}
	return [...seen];
}

/**
 * Resolve a relative import specifier against the set of indexed files.
 * Handles extensionless specs ("./chunker"), .js to .ts rewrites (TypeScript
 * emits .js specifiers), and directory index files. Returns null for bare
 * package imports and unresolvable specs.
 */
function resolveImportPath(spec: string, importerRel: string, knownFiles: Set<string>): string | null {
	if (!spec.startsWith(".") && !spec.startsWith("/")) return null;
	const dir = importerRel.includes("/") ? importerRel.slice(0, importerRel.lastIndexOf("/")) : "";
	const joined = spec.startsWith("/") ? spec.slice(1) : `${dir}/${spec}`;
	const stack = joined.split("/");
	const outStack: string[] = [];
	for (const part of stack) {
		if (part === "" || part === ".") continue;
		if (part === "..") outStack.pop();
		else outStack.push(part);
	}
	const base = outStack.join("/");
	if (base === "") return null;
	const candidates = [base];
	const lower = base.toLowerCase();
	if (lower.endsWith(".js")) {
		candidates.push(base.slice(0, -3) + ".ts", base.slice(0, -3) + ".tsx");
	} else if (lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
		candidates.push(base.slice(0, -4) + ".ts");
	} else if (!/\.[a-z]+$/i.test(base)) {
		candidates.push(base + ".ts", base + ".tsx", base + ".mts", base + ".js");
	}
	for (const c of candidates) {
		if (knownFiles.has(c)) return c;
	}
	for (const ext of ["/index.ts", "/index.tsx", "/index.js"]) {
		if (knownFiles.has(base + ext)) return base + ext;
	}
	return null;
}

/**
 * WP3 doc-graph edges: resolve a raw Markdown link destination to an indexed
 * project file (docs/RESEARCH-COMPETITORS.md §4 P2). Strips `#fragment` and
 * `?query`, decodes %-escapes, treats a leading `/` as project-root relative
 * and everything else as relative to the linking file. Returns null for URL
 * schemes (`http:`, `mailto:`, … also `C:`), protocol-relative `//host/path`,
 * pure anchors (`#top`), paths that never resolve to an indexed file, and
 * self-links.
 */
const HTML_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};
function resolveDocLink(target: string, sourceRel: string, knownFiles: Set<string>): string | null {
	let dest = target;
	if (dest.startsWith("<") && dest.endsWith(">")) dest = dest.slice(1, -1);
	// Round 2: CommonMark escapes (`./guide\(v2\).md`) must come off before
	// the exact-path lookup; only backslash-escaped PUNCTUATION unescapes.
	dest = dest.replace(/\\([!-/:-@\[-`{-~])/g, "$1");
	// Round 3: HTML entities resolve in destinations too (`./A&amp;B.md` is
	// `./A&B.md`); a small named set plus numeric refs, unknown ones stay.
	dest = dest.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, body: string) => {
		if (body.startsWith("#")) {
			const num = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
			return Number.isFinite(num) && num > 0 && num <= 0x10ffff ? String.fromCodePoint(num) : m;
		}
		return HTML_ENTITIES[body] ?? m;
	});
	dest = dest.split("#")[0]!;
	dest = dest.split("?")[0]!;
	if (dest === "") return null; // pure anchor: same-file, nothing to link
	try {
		dest = decodeURIComponent(dest);
	} catch {
		// malformed escape: keep the raw target
	}
	if (/^[a-z][a-z0-9+.-]*:/i.test(dest)) return null; // scheme
	if (dest.startsWith("//")) return null; // round 4: protocol-relative URL (host/path), not a local path
	const dir = sourceRel.includes("/") ? sourceRel.slice(0, sourceRel.lastIndexOf("/")) : "";
	const joined = dest.startsWith("/") ? dest.slice(1) : `${dir}/${dest}`;
	// Same stack walk as resolveImportPath: `..` pops (a pop off an empty
	// stack is a silent no-op there too), so behavior stays consistent.
	const outStack: string[] = [];
	for (const part of joined.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") outStack.pop();
		else outStack.push(part);
	}
	const rel = outStack.join("/");
	if (rel === "") return null;
	return knownFiles.has(rel) ? rel : null;
}
