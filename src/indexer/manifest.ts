/**
 * Content-hash manifest for incremental indexing — port of upstream
 * `indexer/manifest.py` (MIT).
 */
import fs from "node:fs";
import { atomicWriteText } from "../utils.js";
import type { ProjectProfile } from "./model-resolver.js";

/**
 * v5 (2026-12-02): `.al` files chunk through the tree-sitter AL grammar
 * (issue #56) instead of the whole-file fallback. The manifest skips files by
 * content hash, so already-indexed AL files would keep their fallback chunks
 * forever. Unlike v4 this is NOT a store wipe: only AL files are purged and
 * re-indexed (`alRechunkNeeded`), because every other language's chunks are
 * byte-identical under the new runtime and re-embedding them would cost a
 * full rebuild for nothing.
 */
export const CURRENT_SCHEMA_VERSION = 5;

/**
 * Oldest manifest version that migrates in place. v4 → v5 re-chunks AL files
 * only; anything older (or newer: a future format) wipes the stores.
 */
const MIN_IN_PLACE_SCHEMA_VERSION = 4;

/** Version that introduced AST chunking for AL; manifests written before it
 * carry fallback chunks for `.al` files. */
const AL_GRAMMAR_SCHEMA_VERSION = 5;

interface ManifestData {
	__schema_version?: number;
	files?: Record<string, string>;
	last_git_sha?: string | null;
	embedding_dim?: number | null;
	/** Issue #53: model id the last run embedded with (null = pre-0.14 manifest,
	 * which the migration gate reads as the legacy per-backend default). */
	embedding_model?: string | null;
	/** Issue #53 (PR2 groundwork): model id each file's vectors were embedded
	 * with. Parallel map — absent entry = legacy — so no schema bump. PR 1
	 * records it; a per-file mismatch will trigger re-embedding of just that
	 * file once PR 2 partitions the vector table per model. */
	file_models?: Record<string, string>;
	/** Issue #53: project file-mix verdict the auto model pick was based on. */
	embedding_profile?: {
		codeFiles?: number;
		proseFiles?: number;
		codeRatio?: number;
		kind?: string;
	} | null;
	/** FTS delete layout the writing build maintained (FTS_ROWID_LAYOUT). */
	fts_layout?: number;
	/** Per prose file: content hash (16 hex) its reference edges were derived from. */
	refs?: Record<string, string>;
}

/** Validate an on-disk embedding_profile object; null unless the shape fits. */
function parseProfile(raw: unknown): ProjectProfile | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const p = raw as Record<string, unknown>;
	if (p.kind !== "code" && p.kind !== "prose") return null;
	const codeFiles = p.codeFiles;
	const proseFiles = p.proseFiles;
	const codeRatio = p.codeRatio;
	if (typeof codeFiles !== "number" || typeof proseFiles !== "number" || typeof codeRatio !== "number") return null;
	return { codeFiles, proseFiles, codeRatio, kind: p.kind };
}

export class Manifest {
	private entries: Record<string, string> = {};
	private schemaVersionValue: number = CURRENT_SCHEMA_VERSION;
	/** Set when an existing manifest was unreadable or not in the recognized
	 * format — the pipeline wipes the index stores so no stale rows survive. */
	private storeResetNeeded = false;
	private alRechunk = false;
	private lastGitShaValue: string | null = null;
	private embeddingDimValue: number | null = null;
	private embeddingModelValue: string | null = null;
	private fileModels: Record<string, string> = {};
	private embeddingProfileValue: ProjectProfile | null = null;
	private ftsLayoutValue: number | null = null;
	private refHashes: Record<string, string> = {};

	constructor(private readonly manifestPath: string) {
		if (!fs.existsSync(manifestPath)) return;
		// An existing manifest must prove it is in the recognized versioned
		// format; until it does, it is treated as foreign (version 0) and the
		// pipeline wipes the stores before rebuilding. No compat parsing of
		// pre-versioning shapes.
		let recognized = false;
		try {
			const loaded = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as ManifestData;
			const version = loaded && typeof loaded === "object" ? loaded.__schema_version : undefined;
			const files = loaded && typeof loaded === "object" ? loaded.files : undefined;
			if (
				typeof version === "number" &&
				version > 0 &&
				files !== null &&
				typeof files === "object" &&
				!Array.isArray(files)
			) {
				recognized = true;
				this.schemaVersionValue = version;
				this.entries = files ?? {};
				this.lastGitShaValue = loaded.last_git_sha ?? null;
				this.embeddingDimValue = loaded.embedding_dim ?? null;
				this.embeddingModelValue = typeof loaded.embedding_model === "string" ? loaded.embedding_model : null;
				this.fileModels =
					loaded.file_models && typeof loaded.file_models === "object" && !Array.isArray(loaded.file_models)
						? (loaded.file_models as Record<string, string>)
						: {};
				this.embeddingProfileValue = parseProfile(loaded.embedding_profile);
				this.ftsLayoutValue = loaded.fts_layout ?? null;
				this.refHashes = loaded.refs && typeof loaded.refs === "object" ? loaded.refs : {};
			}
		} catch {
			// corrupt JSON — falls through to the reset below
		}
		if (!recognized) this.schemaVersionValue = 0;
		this.storeResetNeeded =
			!recognized ||
			this.schemaVersionValue < MIN_IN_PLACE_SCHEMA_VERSION ||
			this.schemaVersionValue > CURRENT_SCHEMA_VERSION;
		this.alRechunk = recognized && this.schemaVersionValue >= MIN_IN_PLACE_SCHEMA_VERSION && this.schemaVersionValue < AL_GRAMMAR_SCHEMA_VERSION;
	}

	/** True when the on-disk manifest was unusable/foreign and the index stores
	 * must be wiped before this run repopulates them. */
	get needsStoreReset(): boolean {
		return this.storeResetNeeded;
	}

	/**
	 * True for a v4 manifest: its `.al` entries were indexed with fallback
	 * chunks and must be purged and re-indexed (in place, no store wipe) so
	 * they get AST chunks. The pipeline deletes their rows and manifest entries;
	 * the next save writes the current version.
	 */
	get alRechunkNeeded(): boolean {
		return this.alRechunk;
	}

	get lastGitSha(): string | null {
		return this.lastGitShaValue;
	}
	set lastGitSha(value: string | null) {
		this.lastGitShaValue = value;
	}
	/** Format version the on-disk manifest was written with (drives migrations). */
	get schemaVersion(): number {
		return this.schemaVersionValue;
	}
	get embeddingDim(): number | null {
		return this.embeddingDimValue;
	}
	set embeddingDim(value: number | null) {
		this.embeddingDimValue = value;
	}
	/** Model id the last completed run embedded with, or null for a manifest
	 * from before model identity was recorded (read as the legacy default by
	 * the pipeline's migration gate). */
	get embeddingModel(): string | null {
		return this.embeddingModelValue;
	}
	set embeddingModel(value: string | null) {
		this.embeddingModelValue = value;
	}
	/** Project file-mix profile persisted by the last full walk (issue #53). */
	get embeddingProfile(): ProjectProfile | null {
		return this.embeddingProfileValue;
	}
	set embeddingProfile(value: ProjectProfile | null) {
		this.embeddingProfileValue = value;
	}
	/** Model id the file's stored vectors were embedded with; undefined for
	 * files indexed before per-file identity was recorded. */
	fileModel(filePath: string): string | undefined {
		return this.fileModels[filePath];
	}
	/** Issue #55: read-only view of every per-file model (query side loads
	 * one embedder per distinct value). Empty string = "unknown, re-embed". */
	get fileModelsReadonly(): Readonly<Record<string, string>> {
		return this.fileModels;
	}
	setFileModel(filePath: string, model: string): void {
		this.fileModels[filePath] = model;
	}
	/**
	 * FTS delete layout of the build that last wrote this manifest, or null
	 * for a manifest from before the rowid map existed. Null means the FTS
	 * table may hold rows that build inserted without maintaining the map.
	 */
	get ftsLayout(): number | null {
		return this.ftsLayoutValue;
	}
	set ftsLayout(value: number | null) {
		this.ftsLayoutValue = value;
	}
	/**
	 * Content hash (first 16 hex of the manifest hash) a prose file's document
	 * reference edges were derived from. Equal to `getHash(file)` means the
	 * edges match the indexed content, which the batch loop just verified
	 * against disk — so the next run can skip re-reading the file. A file
	 * with no entry (new, changed, or a run that never reached the pass) is
	 * always re-derived.
	 */
	refHash(filePath: string): string | undefined {
		return this.refHashes[filePath];
	}
	setRefHash(filePath: string, hash: string): void {
		this.refHashes[filePath] = hash;
	}

	get fileEntries(): Record<string, string> {
		return this.entries;
	}
	get hasEntries(): boolean {
		return Object.keys(this.entries).length > 0;
	}

	clearEntries(): void {
		this.entries = {};
		this.refHashes = {};
		this.fileModels = {};
	}

	getHash(filePath: string): string | undefined {
		return this.entries[filePath];
	}

	update(filePath: string, contentHash: string): void {
		this.entries[filePath] = contentHash;
	}

	remove(filePath: string): void {
		delete this.entries[filePath];
		delete this.refHashes[filePath];
		delete this.fileModels[filePath];
	}

	hasChanged(filePath: string, contentHash: string): boolean {
		return this.entries[filePath] !== contentHash;
	}

	save(): void {
		atomicWriteText(
			this.manifestPath,
			JSON.stringify({
				__schema_version: CURRENT_SCHEMA_VERSION,
				files: this.entries,
				last_git_sha: this.lastGitShaValue,
				embedding_dim: this.embeddingDimValue,
				embedding_model: this.embeddingModelValue,
				file_models: this.fileModels,
				embedding_profile: this.embeddingProfileValue,
				fts_layout: this.ftsLayoutValue,
				refs: this.refHashes,
			}),
		);
	}
}
