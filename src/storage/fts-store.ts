/**
 * SQLite FTS5 full-text store — port of upstream `storage/fts_store.py` (MIT).
 */
import fs from "node:fs";
import path from "node:path";
import { immediateTransaction, openDatabase, type SqliteHandle } from "../sqlite.js";
import { batchedParams } from "../utils.js";
import type { Chunk } from "../types.js";

import { MAX_CONTENT_CHARS } from "./vector-store.js";

/**
 * BM25 column weights (table order: id, content, file_path, language,
 * chunk_type). Weighting `file_path` above `content` makes filename stems
 * in a query ("grammar rules" → `src/memory/grammar.ts`) decisive, while a
 * single language/chunk-type token can never carry a match on its own.
 * Evidence: BM25 is the strongest single retriever for code overall
 * (arXiv:2605.14503 finding 6) and contextual BM25 was the bigger half of
 * Anthropic's contextual-retrieval gain.
 */
const BM25_WEIGHTS = "0.0, 1.0, 3.0, 0.5, 0.5";

/**
 * Rowid-keyed delete layout. Doubles as the `fts_layout` marker the manifest
 * carries: a manifest written without it may point at FTS rows the map does
 * not know (written by a session still on an older build), so the next run
 * rebuilds the map from the table.
 */
export const FTS_ROWID_LAYOUT = 1;

// Common English words dropped so natural-language phrasing doesn't drown the
// signal terms. If every token is a stopword we fall back to using them all.
const STOPWORDS = new Set([
	"a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does",
	"for", "from", "how", "i", "in", "is", "it", "of", "on", "or", "that",
	"the", "this", "to", "was", "we", "what", "when", "where", "which",
	"who", "why", "will", "with", "you", "not",
]);

/**
 * Build a safe FTS5 MATCH expression from free-form user input.
 *
 * - Quoted spans become FTS5 phrases and are AND-constrained: `"error
 *   handling"` only matches when the words are adjacent, which is what a
 *   quoted string means to a user. Code symbols work because FTS5's
 *   tokenizer splits them the same way on both sides (`encode_token` →
 *   `encode token`).
 * - Unquoted tokens are OR-joined (BM25 still ranks multi-token hits higher)
 *   so a natural-language query keeps matching whatever it can.
 * - Stopwords are dropped; when every token is one, they are used as-is.
 *
 * Returns "" when nothing usable remains — callers must skip the query.
 */
export function escapeFts5(query: string): string {
	const phrases: string[] = [];
	const rest = query.replace(/"([^"]+)"/g, (_match, inner: string) => {
		// Tokenize the phrase the way FTS5's tokenizer will have indexed it
		// (unicode61: letters/digits are tokenchars, underscores and punctuation
		// split — `encode_token` indexes as `encode token`). Unicode-aware so
		// diacritics survive ("café" stays "café"; the tokenizer folds accents
		// on BOTH sides, so ASCII-splitting them away made quoted phrases miss
		// content the unquoted query could find).
		const words = inner
			.split(/[^\p{L}\p{N}]+/u)
			.filter((w) => /[\p{L}\p{N}]/u.test(w));
		if (words.length > 0) phrases.push(`"${words.join(" ")}"`);
		return " ";
	});

	const tokens = rest.split(/\s+/).filter((t) => /[\p{L}\p{N}]/u.test(t));
	let kept = tokens.filter((t) => !STOPWORDS.has(t.toLowerCase()));
	if (kept.length === 0) kept = tokens;
	const tokenExpr = kept.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");

	if (phrases.length > 0 && tokenExpr) return `${phrases.join(" AND ")} AND (${tokenExpr})`;
	if (phrases.length > 0) return phrases.join(" AND ");
	return tokenExpr;
}

/**
 * Query tokens for rarity weighting: the same tokenisation escapeFts5 uses
 * (quoted spans keep their words), lowercased, stopwords and single-character
 * noise dropped. Exported so the retriever's rarity maths and its tests
 * measure df over exactly the tokens the FTS query will match on.
 */
export function ftsQueryTokens(query: string): string[] {
	const rest = query.replace(/"([^"]+)"/g, (_match, inner: string) => inner);
	return rest
		.split(/[^\p{L}\p{N}]+/u)
		.filter((w) => /[\p{L}\p{N}]/u.test(w))
		.map((w) => w.toLowerCase())
		.filter((w) => w.length > 1 && !STOPWORDS.has(w));
}

type Sqlite = SqliteHandle;
type FtsRow = (string | number)[];

export class FTSStore {
	private db: Sqlite;
	/** null = not decided yet; see ensureRowidIndex. */
	private rowidIndexed: boolean | null = null;
	/** Why the last map (re)build failed; undefined when it succeeded. */
	lastIndexError: unknown;

	constructor(dbPath: string) {
		fs.mkdirSync(dbPath, { recursive: true });
		this.db = openDatabase(path.join(dbPath, "fts.db")).db;
		this.db.exec(
			"CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(id UNINDEXED, content, file_path, language, chunk_type)",
		);
		// Every FTS row's rowid, keyed by chunk id and file path. FTS5 has no
		// index on its unindexed columns, so this side table is what makes
		// deletes O(log n) instead of a full scan per statement. The vtab's own
		// shape is unchanged: a session on an older build keeps working on the
		// same table (it simply does not maintain the map — see `rebuild`).
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS fts_ids (
				id        TEXT NOT NULL PRIMARY KEY,
				file_path TEXT NOT NULL,
				rid       INTEGER NOT NULL UNIQUE
			)
		`);
		this.db.exec("CREATE INDEX IF NOT EXISTS fts_ids_file ON fts_ids(file_path)");
	}

	/**
	 * Make deletes rowid-keyed, migrating a legacy table in place.
	 *
	 * Why: `DELETE FROM chunks_fts WHERE id = ?` and `… WHERE file_path IN (…)`
	 * cannot use an index — `id` and `file_path` are plain FTS5 columns — so
	 * each one scanned the whole table. Ingest deletes by id once per chunk,
	 * which made indexing quadratic in the number of chunks: 70 ms per delete
	 * at 50k rows, ~10 s per batch at 35k chunks, and a 10k-file run that
	 * spent 95 % of its 16 minutes with the event loop blocked.
	 *
	 * The map is derived from the table in ONE transaction, so the table stays
	 * the single source of truth:
	 * - `rebuild` re-derives it even when it is marked current. The pipeline
	 *   asks for that when the manifest was last written without the layout
	 *   marker, i.e. by a build that inserted rows without maintaining the map.
	 * - Of two rows sharing an id (an older build could leave one behind a
	 *   stale map entry), the newest row wins; the other is deleted.
	 *
	 * Lazy (first write, not at open) because the rebuild is one full scan: a
	 * session that only searches never pays for it. Returns false when the
	 * rebuild fails; callers then keep the legacy statements, which are slow
	 * but correct.
	 */
	ensureRowidIndex(rebuild = false): boolean {
		if (!rebuild && this.rowidIndexed !== null) return this.rowidIndexed;
		if (!rebuild && this.db.pragma("user_version", { simple: true }) === FTS_ROWID_LAYOUT) {
			this.rowidIndexed = true;
			return true;
		}
		try {
			const run = immediateTransaction(this.db, () => {
				this.db.exec("DELETE FROM fts_ids");
				this.db.exec(
					"INSERT INTO fts_ids (id, file_path, rid) " +
						"SELECT id, file_path, MAX(rowid) FROM chunks_fts WHERE id IS NOT NULL GROUP BY id",
				);
				// Everything the map did not keep: an older duplicate, or a row
				// with no usable id. Neither could ever be addressed again.
				this.db.exec("DELETE FROM chunks_fts WHERE rowid NOT IN (SELECT rid FROM fts_ids)");
				this.db.pragma(`user_version = ${FTS_ROWID_LAYOUT}`);
			});
			run();
			this.rowidIndexed = true;
		} catch (err) {
			this.rowidIndexed = false;
			this.lastIndexError = err;
		}
		return this.rowidIndexed;
	}

	/** Chunk rows for ingest: FTS columns in table order. */
	private toRows(chunks: Chunk[]): FtsRow[] {
		return chunks.map((c) => [
			c.id,
			c.content.length > MAX_CONTENT_CHARS ? c.content.slice(0, MAX_CONTENT_CHARS) : c.content,
			c.filePath,
			c.language,
			c.chunkType,
		]);
	}

	ingest(chunks: Chunk[]): void {
		if (chunks.length === 0) return;
		const rows = this.toRows(chunks);
		if (!this.ensureRowidIndex()) {
			this.ingestLegacy(rows);
			return;
		}
		const findRid = this.db.prepare("SELECT rid FROM fts_ids WHERE id = ?");
		const delRid = this.db.prepare("DELETE FROM chunks_fts WHERE rowid = ?");
		const ins = this.db.prepare(
			"INSERT INTO chunks_fts(rowid, id, content, file_path, language, chunk_type) VALUES (?, ?, ?, ?, ?, ?)",
		);
		const map = this.db.prepare("INSERT OR REPLACE INTO fts_ids (id, file_path, rid) VALUES (?, ?, ?)");
		const run = immediateTransaction(this.db, (items: FtsRow[]) => {
			// Rowids are allocated here rather than left to FTS5: every new row
			// must be recorded in the map, and an explicit rowid keeps the two
			// in lockstep. MAX is an index lookup (rid is UNIQUE).
			const top = this.db.prepare("SELECT COALESCE(MAX(rid), 0) AS n FROM fts_ids").get() as { n: number };
			let rid = Number(top?.n ?? 0);
			for (const row of items) {
				const prev = findRid.get(row[0]) as { rid: number } | undefined;
				if (prev) delRid.run(prev.rid);
				rid += 1;
				ins.run(rid, ...row);
				map.run(row[0], row[2], rid);
			}
		});
		run(rows);
	}

	/** Pre-rowid statements, kept for a table whose rebuild failed. */
	private ingestLegacy(rows: FtsRow[]): void {
		const del = this.db.prepare("DELETE FROM chunks_fts WHERE id = ?");
		const ins = this.db.prepare(
			"INSERT INTO chunks_fts(id, content, file_path, language, chunk_type) VALUES (?, ?, ?, ?, ?)",
		);
		const run = immediateTransaction(this.db, (items: FtsRow[]) => {
			for (const row of items) {
				del.run(row[0]);
				ins.run(...row);
			}
		});
		run(rows);
	}

	search(query: string, topK = 30): { id: string; rank: number }[] {
		if (!query.trim()) return [];
		const matchExpr = escapeFts5(query);
		if (!matchExpr) return [];
		try {
			const rows = this.db
				.prepare(
					`SELECT id, bm25(chunks_fts, ${BM25_WEIGHTS}) AS rank
					 FROM chunks_fts WHERE chunks_fts MATCH ?
					 ORDER BY rank LIMIT ?`,
				)
				.all(matchExpr, topK) as { id: string; rank: number }[];
			return rows;
		} catch {
			return [];
		}
	}

	/**
	 * Total rows in the FTS table — the N for IDF-style rarity maths.
	 */
	docCount(): number {
		try {
			const rows = this.db.prepare("SELECT count(*) AS n FROM chunks_fts").all() as { n: number }[];
			return rows[0]?.n ?? 0;
		} catch {
			return 0;
		}
	}

	/**
	 * Document frequency of one term: how many indexed chunks contain it.
	 * Building block for corpus-rarity weighting — a term that matches nearly
	 * every chunk is noise, a term that matches one chunk is a pointer to that
	 * file. Quoted so FTS5 never parses the term as query syntax.
	 */
	termDocCount(term: string): number {
		const t = term.trim();
		if (!t || !/[\p{L}\p{N}]/u.test(t)) return 0;
		try {
			const rows = this.db
				.prepare("SELECT count(*) AS n FROM chunks_fts WHERE chunks_fts MATCH ?")
				.all(`"${t.replace(/"/g, '""')}"`) as { n: number }[];
			return rows[0]?.n ?? 0;
		} catch {
			return 0;
		}
	}

	deleteByFile(filePath: string): void {
		this.deleteByFiles([filePath]);
	}

	deleteByFiles(filePaths: string[]): void {
		if (filePaths.length === 0) return;
		const batches = [...batchedParams(filePaths)];
		if (!this.ensureRowidIndex()) {
			// Prepared per batch, like the rowid path below: one statement for all
			// paths would take fewer values than placeholders on all but the last batch.
			const runLegacy = immediateTransaction(this.db, (groups: string[][]) => {
				for (const batch of groups) {
					const ph = batch.map(() => "?").join(",");
					this.db.prepare(`DELETE FROM chunks_fts WHERE file_path IN (${ph})`).run(...batch);
				}
			});
			runLegacy(batches);
			return;
		}
		const run = immediateTransaction(this.db, (groups: string[][]) => {
			// One prepared pair per batch: only the last batch can be shorter.
			for (const batch of groups) {
				const ph = Array.from({ length: batch.length }, () => "?").join(",");
				this.db.prepare(`DELETE FROM chunks_fts WHERE rowid IN (SELECT rid FROM fts_ids WHERE file_path IN (${ph}))`).run(...batch);
				this.db.prepare(`DELETE FROM fts_ids WHERE file_path IN (${ph})`).run(...batch);
			}
		});
		run(batches);
	}

	clear(): void {
		this.db.exec("DELETE FROM chunks_fts");
		this.db.exec("DELETE FROM fts_ids");
		// Both tables are empty now, so the map is complete by definition.
		this.db.pragma(`user_version = ${FTS_ROWID_LAYOUT}`);
		this.rowidIndexed = true;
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
