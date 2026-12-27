/**
 * SQLite-vec backed vector store — port of upstream `storage/vector_store.py` (MIT).
 *
 * Synchronous (better-sqlite3) instead of Python's async+RLock; the
 * surrounding tool handlers remain async so pi stays responsive.
 *
 * IMPORTANT (better-sqlite3 quirk): JS numbers bind as REAL, and sqlite-vec's
 * vec0 rejects non-INTEGER rowids. All vec0 rowid access therefore uses
 * INSERT...SELECT / scalar-subquery forms (rowid never crosses the bind
 * boundary), mirroring the upstream batch-delete shape.
 *
 * And never `rowid IN (SELECT …)` against a vec0 table: vec0 does not turn an
 * IN-subquery into rowid seeks, it scans every stored vector and tests each
 * one. Per-chunk that made ingest quadratic (14 ms per batch at the start of
 * an index, 2,000 ms at 35k vectors; 187 s of a 190 s benchmark).
 *
 * Issue #55: embeddings are partitioned per MODEL. The default partition keeps
 * the historical `chunks_vec` table (zero migration for users without
 * partitions); every other model lives in `chunks_vec_p_<id>` (see
 * partitionTableName). All partition tables are rowid-linked to the same
 * `chunks` rows and carry their own dimension. Table enumeration always comes
 * from sqlite_master, never from config, so a partition removed from config
 * is still cleaned up.
 */
import fs from "node:fs";
import path from "node:path";
import { immediateTransaction, openDatabase, type SqliteHandle } from "../sqlite.js";
import { batchedParams } from "../utils.js";
import { parseContextHeaderUnit } from "../indexer/context-header.js";
import { DEFAULT_VEC_TABLE, partitionTableName } from "../indexer/model-resolver.js";
import type { Chunk, ChunkType } from "../types.js";

export const MAX_CONTENT_CHARS = 5_000;
/** Prefix of every non-default partition table (DEFAULT_VEC_TABLE is `chunks_vec`). */
export const PARTITION_TABLE_PREFIX = "chunks_vec_p_";

/** Chunk metadata key carrying the model a chunk was embedded with (set by the pipeline). */
export const CHUNK_MODEL_META = "embedding_model";

export function serializeVec(vec: readonly number[]): Buffer {
	return Buffer.from(Float32Array.from(vec).buffer);
}

export interface VecSearchFilters {
	filePath?: string;
}

type Sqlite = SqliteHandle;

export class VectorStore {
	private db: Sqlite;
	/** Dimension of the DEFAULT partition table only (null: table absent). */
	private dim: number | null = null;
	constructor(dbPath: string) {
		fs.mkdirSync(dbPath, { recursive: true });
		// Without sqlite-vec the store still keeps chunk metadata; search()
		// returns [] and retrieval continues FTS-only.
		this.db = openDatabase(path.join(dbPath, "vectors.db")).db;
		this.ensureTables();
	}

	/** Validate a partition table name before it is interpolated into SQL. */
	private assertVecTable(table: string): void {
		if (table !== DEFAULT_VEC_TABLE && !table.startsWith(PARTITION_TABLE_PREFIX)) {
			throw new Error(`not a vector partition table: ${table}`);
		}
	}

	private tableExists(table: string): boolean {
		const row = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table) as
			| { name: string }
			| undefined;
		return row !== undefined;
	}

	private vecTableExists(): boolean {
		return this.tableExists(DEFAULT_VEC_TABLE);
	}

	/**
	 * Every vector partition table currently in the store (default first when
	 * present), read from sqlite_master. Source of truth for deletes, clears
	 * and per-table dimension checks, so a table whose partition was removed
	 * from config is never orphaned.
	 *
	 * Only true vec0 tables count: sqlite-vec gives each one shadow tables
	 * (`<name>_chunks`, `<name>_rowids`, ...) whose names share the prefix,
	 * so the candidate list is filtered on the DDL declaring `USING vec0`.
	 */
	vecTables(): string[] {
		const rows = this.db
			.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND (name=? OR name LIKE ?) ORDER BY name")
			.all(DEFAULT_VEC_TABLE, `${PARTITION_TABLE_PREFIX}%`) as { name: string; sql: string | null }[];
		const names = rows.filter((r) => r.sql && /USING\s+vec0\s*\(/i.test(r.sql)).map((r) => r.name);
		// Deterministic order: default partition first, then the rest as stored.
		return names.includes(DEFAULT_VEC_TABLE)
			? [DEFAULT_VEC_TABLE, ...names.filter((n) => n !== DEFAULT_VEC_TABLE)]
			: names;
	}

	private ensureTables(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS chunks (
				id TEXT PRIMARY KEY,
				content TEXT NOT NULL,
				chunk_type TEXT NOT NULL,
				file_path TEXT NOT NULL,
				start_line INTEGER NOT NULL,
				end_line INTEGER NOT NULL,
				language TEXT NOT NULL,
				modified_ts REAL
			)
		`);
		this.db.exec("CREATE INDEX IF NOT EXISTS idx_chunks_file_path ON chunks(file_path)");
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS chunk_compressions (
				chunk_id TEXT NOT NULL,
				level TEXT NOT NULL,
				compressed TEXT NOT NULL,
				PRIMARY KEY (chunk_id, level)
			)
		`);

		if (this.vecTableExists()) {
			// Prefer the dimension declared in the DDL: an EMPTY vec table still
			// declares float[N], while the row-based vec_length read below is
			// blind to it. That blindness wedged real projects: a store emptied by
			// deletes kept its old-dim table, a later embedder swap skipped the
			// drop branch (dim null), CREATE IF NOT EXISTS kept the stale table,
			// and every ingest threw "Dimension mismatch" on repeat forever.
			const declared = this.declaredVecDim();
			if (declared !== null) {
				this.dim = declared;
			} else {
				// Fallback for unrecognized DDL shapes (foreign stores): learn the
				// dimension from a stored vector, if any exists.
				const r = this.db.prepare("SELECT rowid FROM chunks_vec LIMIT 1").get() as
					| { rowid: number }
					| undefined;
				if (r) {
					const len = this.db
						.prepare("SELECT vec_length(embedding) AS len FROM chunks_vec LIMIT 1")
						.get() as { len: number };
					this.dim = len.len;
				}
			}
		}
	}

	/**
	 * Dimension declared by the chunks_vec DDL (`float[N]`), or null when the
	 * table is absent or its SQL is unrecognized. Unlike the row-based read,
	 * this works for empty tables, the exact state a stale store is left in
	 * after all its rows were deleted.
	 */
	declaredVecDim(): number | null {
		return this.declaredVecDimFor(DEFAULT_VEC_TABLE);
	}

	/** Dimension declared by any partition table's DDL, or null when absent. */
	declaredVecDimFor(table: string): number | null {
		this.assertVecTable(table);
		const row = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as
			| { sql: string | null }
			| undefined;
		if (!row?.sql) return null;
		const m = /float\[(\d+)\]/.exec(row.sql);
		return m ? Number(m[1]) : null;
	}

	/**
	 * Number of vectors in one partition table (0 when absent). Cheap enough
	 * for the retriever to poll every partition before embedding a query.
	 */
	partitionCount(table: string): number {
		try {
			if (!this.tableExists(table)) return 0;
			const row = this.db.prepare(`SELECT COUNT(*) AS n FROM ${this.assertVecTableQ(table)}`).get() as { n: number };
			return row.n;
		} catch {
			return 0;
		}
	}

	/** Per-table vector counts for every partition present (default included). */
	partitionCounts(): Record<string, number> {
		const out: Record<string, number> = {};
		for (const table of this.vecTables()) out[table] = this.partitionCount(table);
		return out;
	}

	private assertVecTableQ(table: string): string {
		this.assertVecTable(table);
		return table;
	}

	private dropVecTable(table: string): void {
		this.assertVecTable(table);
		this.db.exec(`DROP TABLE IF EXISTS ${table}`);
		if (table === DEFAULT_VEC_TABLE) {
			// The vec rows are keyed to chunks.rowid; without the metadata wipe a
			// recreated table would silently miss every previously indexed chunk.
			this.db.exec("DELETE FROM chunks");
			this.db.exec("DELETE FROM chunk_compressions");
			this.dim = null;
		}
	}

	/** Generalised ensureVecTable: creates `table` at `dim`, rebuilding it on a mismatch. */
	private ensureVecTable(table: string, dim: number): void {
		this.assertVecTable(table);
		if (table === DEFAULT_VEC_TABLE && this.dim === dim) return;
		const declared = this.declaredVecDimFor(table);
		if (declared !== null && declared === dim) {
			if (table === DEFAULT_VEC_TABLE) this.dim = dim;
			return;
		}
		if (declared !== null && declared !== dim) this.dropVecTable(table);
		this.db.exec(
			`CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING vec0(embedding float[${dim}] distance_metric=cosine)`,
		);
		// IF NOT EXISTS cannot upgrade an existing table to a new dimension:
		// when the declared dim was null (empty stale table), the CREATE above is
		// a no-op and the table still declares the OLD dim. Verify against the
		// DDL and rebuild, or the first insert below throws and every future
		// run dies the same way (the loop that motivated this check).
		const after = this.declaredVecDimFor(table);
		if (after !== null && after !== dim) {
			this.dropVecTable(table);
			this.db.exec(`CREATE VIRTUAL TABLE ${table} USING vec0(embedding float[${dim}] distance_metric=cosine)`);
		}
		if (table === DEFAULT_VEC_TABLE) this.dim = dim;
	}

	private chunkToRow(chunk: Chunk): (string | number | null)[] {
		const content =
			chunk.content.length > MAX_CONTENT_CHARS
				? chunk.content.slice(0, MAX_CONTENT_CHARS) + "\n...[truncated]"
				: chunk.content;
		const modifiedTs = chunk.metadata["modified_ts"];
		return [
			chunk.id,
			content,
			chunk.chunkType,
			chunk.filePath,
			chunk.startLine,
			chunk.endLine,
			chunk.language,
			typeof modifiedTs === "number" ? modifiedTs : null,
		];
	}

	private rowToChunk(row: Record<string, unknown>, distance?: number): Chunk {
		const chunk: Chunk = {
			id: row.id as string,
			content: row.content as string,
			chunkType: row.chunk_type as ChunkType,
			filePath: row.file_path as string,
			startLine: row.start_line as number,
			endLine: row.end_line as number,
			language: row.language as string,
			metadata: {},
			embedding: null,
			confidenceScore: 0,
			compressedContent: null,
		};
		if (row.modified_ts != null) chunk.metadata["modified_ts"] = row.modified_ts;
		if (distance !== undefined) chunk.metadata["_distance"] = distance;
		// Restore `unit` from the R1 context header line so served chunks carry
		// their symbol (refine hints filter siblings by it; the header is the
		// single source of truth for indexed content). No header → no unit,
		// same as before.
		const unit = parseContextHeaderUnit(chunk.content);
		if (unit) chunk.metadata["unit"] = unit;
		return chunk;
	}

	/**
	 * Ingest chunks, routing each one to the vector table of the model it was
	 * embedded with. The model comes from `chunk.metadata.embedding_model`
	 * (CHUNK_MODEL_META, stamped by the pipeline); chunks without it go to the
	 * default partition. A chunk re-ingested under another model therefore
	 * moves tables without leaving a stale row behind: every partition table
	 * loses the chunk's rowid first, then exactly one table gains the vector.
	 */
	ingest(chunks: Chunk[], opts: { defaultModel?: string } = {}): void {
		if (chunks.length === 0) return;
		const valid = chunks.filter((c) => c.embedding && c.embedding.length > 0);
		if (valid.length === 0) return;
		// One table per distinct model, so each table is created at its own dim.
		const byTable = new Map<string, Chunk[]>();
		for (const chunk of valid) {
			const table = this.vecTableForChunk(chunk, opts.defaultModel);
			const list = byTable.get(table);
			if (list) list.push(chunk);
			else byTable.set(table, [chunk]);
		}
		for (const [table, list] of byTable) {
			this.ensureVecTable(table, list[0]!.embedding!.length);
		}

		const upsert = this.db.prepare(`
			INSERT INTO chunks (id, content, chunk_type, file_path, start_line, end_line, language, modified_ts)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				content = excluded.content,
				chunk_type = excluded.chunk_type,
				file_path = excluded.file_path,
				start_line = excluded.start_line,
				end_line = excluded.end_line,
				language = excluded.language,
				modified_ts = excluded.modified_ts
		`);
		// Delete the chunk's old vector from EVERY partition (a file that moved
		// from the default model to a partition must not stay searchable under
		// both), then insert into its own table only.
		const tables = this.vecTables();
		const delVecs = tables.map((t) =>
			this.db.prepare(`DELETE FROM ${this.assertVecTableQ(t)} WHERE rowid = (SELECT rowid FROM chunks WHERE id = ?)`),
		);
		const insVec = (table: string) =>
			this.db.prepare(`INSERT INTO ${this.assertVecTableQ(table)}(rowid, embedding) SELECT rowid, ? FROM chunks WHERE id = ?`);

		const run = immediateTransaction(this.db, (groups: [string, Chunk[]][]) => {
			for (const [table, items] of groups) {
				const ins = insVec(table);
				for (const chunk of items) {
					// The scalar-subquery delete is a rowid seek on vec0. It must run
					// BEFORE the upsert: a re-ingested id keeps its rowid (ON CONFLICT DO
					// UPDATE), and two vectors under one rowid is an error.
					for (const del of delVecs) del.run(chunk.id);
					upsert.run(...this.chunkToRow(chunk));
					ins.run(serializeVec(chunk.embedding!), chunk.id);
				}
			}
		});
		run([...byTable]);
	}

	/**
	 * Partition table a chunk's vectors belong in. A chunk stamped with the
	 * DEFAULT model (or with no model at all) lives in `chunks_vec`; only a
	 * different model gets its own table. Tables are per MODEL, not per glob,
	 * so two partitions naming the same model share one table.
	 *
	 * `defaultModel` is the model the default partition was embedded with —
	 * the store learns it from the first chunk that carries it explicitly via
	 * `ingest(chunks, { defaultModel })`. When omitted, a chunk whose stamped
	 * model has no table yet is treated as the default (zero-partition legacy
	 * behaviour: everything goes to chunks_vec, as before issue #55).
	 */
	private vecTableForChunk(chunk: Chunk, defaultModel: string | undefined): string {
		const model = chunk.metadata[CHUNK_MODEL_META];
		if (typeof model !== "string" || model === "" || model === defaultModel) return DEFAULT_VEC_TABLE;
		return partitionTableName(model);
	}

	/**
	 * KNN search. Without `table` this queries the default partition only —
	 * the historical behaviour. A partition table name selects that partition;
	 * its dimension is implied by the query embedding.
	 */
	search(queryEmbedding: readonly number[], topK = 10, filters?: VecSearchFilters, table = DEFAULT_VEC_TABLE): Chunk[] {
		if (table === DEFAULT_VEC_TABLE ? this.dim === null : !this.tableExists(table)) return [];
		try {
			const q = serializeVec(queryEmbedding);
			const vecTable = this.assertVecTableQ(table);
			let rows: Record<string, unknown>[];
			if (filters?.filePath !== undefined) {
				rows = this.db
					.prepare(
						`SELECT c.id, c.content, c.chunk_type, c.file_path, c.start_line, c.end_line, c.language,
						        c.modified_ts, v.distance
						 FROM ${vecTable} v
						 JOIN chunks c ON c.rowid = v.rowid
						 WHERE v.embedding MATCH ? AND k = ? AND c.file_path = ?
						 ORDER BY v.distance`,
					)
					.all(q, topK * 3, filters.filePath) as Record<string, unknown>[];
				rows = rows.slice(0, topK);
			} else {
				rows = this.db
					.prepare(
						`SELECT c.id, c.content, c.chunk_type, c.file_path, c.start_line, c.end_line, c.language,
						        c.modified_ts, v.distance
						 FROM ${vecTable} v
						 JOIN chunks c ON c.rowid = v.rowid
						 WHERE v.embedding MATCH ? AND k = ?
						 ORDER BY v.distance`,
					)
					.all(q, topK) as Record<string, unknown>[];
			}
			return rows.map((r) => this.rowToChunk(r, r.distance as number));
		} catch {
			return [];
		}
	}

	/** True when a partition table exists with its own DDL (never creates it). */
	hasPartition(table: string): boolean {
		return table === DEFAULT_VEC_TABLE ? this.vecTableExists() : this.tableExists(table);
	}

	deleteByFile(filePath: string): void {
		this.deleteByFiles([filePath]);
	}

	deleteByFiles(filePaths: string[]): void {
		if (filePaths.length === 0) return;
		// Only touch vec tables that exist: on a virgin index there is no
		// chunks_vec yet and prepare() would throw. Every partition is in the
		// list, so a file's vectors leave ALL of them, whichever model it was
		// last embedded with.
		const vecTables = this.vecTables();
		const run = immediateTransaction(this.db, (batches: string[][]) => {
			for (const batch of batches) {
				// Prepared PER BATCH. These statements used to be prepared once, with a
				// placeholder for every path, and then run once per batch of 500: with
				// more than one batch SQLite rejected every batch but the last ("Too few
				// parameter values were provided"). Nothing deleted more than 500 paths
				// in one call until a new default-ignore rule pruned 4,827 files at once,
				// which then failed the whole run at the prune step.
				const placeholders = batch.map(() => "?").join(",");
				// Collect the rowids first, then delete by an inlined literal list:
				// each value is a rowid seek on vec0, where `rowid IN (subquery)`
				// scans every stored vector. Inlined, not bound: a JS number binds
				// as REAL and vec0 rejects it.
				if (vecTables.length > 0) {
					const rids = (
						this.db.prepare(`SELECT rowid FROM chunks WHERE file_path IN (${placeholders})`).all(...batch) as { rowid: number }[]
					).map((r) => Number(r.rowid));
					if (rids.length > 0 && rids.every((r) => Number.isSafeInteger(r))) {
						for (const table of vecTables) {
							for (const group of batchedParams(rids)) {
								this.db.prepare(`DELETE FROM ${this.assertVecTableQ(table)} WHERE rowid IN (${group.join(",")})`).run();
							}
						}
					}
				}
				this.db
					.prepare(`DELETE FROM chunk_compressions WHERE chunk_id IN (SELECT id FROM chunks WHERE file_path IN (${placeholders}))`)
					.run(...batch);
				this.db.prepare(`DELETE FROM chunks WHERE file_path IN (${placeholders})`).run(...batch);
			}
		});
		run([...batchedParams(filePaths)]);
	}
	getCachedCompression(chunkId: string, level: string): string | null {
		try {
			const row = this.db
				.prepare("SELECT compressed FROM chunk_compressions WHERE chunk_id = ? AND level = ?")
				.get(chunkId, level) as { compressed: string } | undefined;
			return row?.compressed ?? null;
		} catch {
			return null;
		}
	}

	putCachedCompression(chunkId: string, level: string, compressed: string): void {
		try {
			this.db
				.prepare("INSERT OR REPLACE INTO chunk_compressions (chunk_id, level, compressed) VALUES (?, ?, ?)")
				.run(chunkId, level, compressed);
		} catch {
			// best-effort cache
		}
	}

	count(): number {
		try {
			const row = this.db.prepare("SELECT COUNT(*) AS n FROM chunks").get() as { n: number };
			return row.n;
		} catch {
			return 0;
		}
	}

	fileChunkCounts(): Record<string, number> {
		try {
			const rows = this.db
				.prepare("SELECT file_path, COUNT(*) AS n FROM chunks GROUP BY file_path")
				.all() as { file_path: string; n: number }[];
			return Object.fromEntries(rows.map((r) => [r.file_path, r.n]));
		} catch {
			return {};
		}
	}

	/**
	 * Language of every indexed file, taken from its first chunk in rowid
	 * order (a file's chunks all share one language). One indexed GROUP BY
	 * scan, so a pass that only needs "is this file code or prose?" does not
	 * load every chunk's text to find out.
	 */
	fileLanguages(): Map<string, string> {
		try {
			const rows = this.db
				.prepare("SELECT file_path, language FROM chunks WHERE rowid IN (SELECT MIN(rowid) FROM chunks GROUP BY file_path)")
				.all() as { file_path: string; language: string }[];
			return new Map(rows.map((r) => [r.file_path, r.language]));
		} catch {
			return new Map();
		}
	}

	/** Drop every partition table and the chunk rows they were linked to. */
	clear(): void {
		try {
			for (const table of this.vecTables()) this.dropVecTable(table);
		} catch {
			// ignore
		}
	}

	/** Issue #55: drop ONE partition table (not the default) without touching chunk rows. */
	dropVecPartition(table: string): void {
		if (table === DEFAULT_VEC_TABLE) throw new Error("refusing to drop the default partition via dropVecPartition");
		this.dropVecTable(table);
	}

	getById(chunkId: string): Chunk | null {
		try {
			const row = this.db
				.prepare(
					"SELECT id, content, chunk_type, file_path, start_line, end_line, language, modified_ts FROM chunks WHERE id = ?",
				)
				.get(chunkId) as Record<string, unknown> | undefined;
			return row ? this.rowToChunk(row) : null;
		} catch {
			return null;
		}
	}

	getChunksByIds(chunkIds: string[]): Chunk[] {
		if (chunkIds.length === 0) return [];
		try {
			const placeholders = chunkIds.map(() => "?").join(",");
			const rows = this.db
				.prepare(
					`SELECT id, content, chunk_type, file_path, start_line, end_line, language, modified_ts FROM chunks WHERE id IN (${placeholders})`,
				)
				.all(...chunkIds) as Record<string, unknown>[];
			return rows.map((r) => this.rowToChunk(r));
		} catch {
			return [];
		}
	}

	/** R5: chunks of one file in source order (file-hint retrieval path). */
	byFile(filePath: string, limit = 10): Chunk[] {
		try {
			const rows = this.db
				.prepare(
					`SELECT id, content, chunk_type, file_path, start_line, end_line, language, modified_ts
					 FROM chunks WHERE file_path = ? ORDER BY start_line ASC LIMIT ?`,
				)
				.all(filePath, limit) as Record<string, unknown>[];
			return rows.map((r) => this.rowToChunk(r));
		} catch {
			return [];
		}
	}

	/**
	 * Best-effort passive WAL checkpoint after a finished indexing run: bounds
	 * the -wal file without ever blocking readers (journal_size_limit in
	 * openDatabase caps what survives when a checkpoint can't run).
	 */
	checkpointWal(): void {
		try {
			this.db.pragma("wal_checkpoint(PASSIVE)");
		} catch {
			// another connection may hold the WAL — best-effort
		}
	}

	close(): void {
		this.db.close();
	}
}
