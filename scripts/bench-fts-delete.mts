/**
 * Is FTS5 `DELETE … WHERE <unindexed column> = ?` a full table scan?
 *
 * src/storage/fts-store.ts declares `chunks_fts(id UNINDEXED, content, file_path, …)`
 * and deletes per chunk by `id` (ingest) and per batch by `file_path IN (…)`.
 * Neither column is indexed in an FTS5 vtab, so both may scan every row —
 * quadratic in corpus size. This measures it against a rowid-keyed delete.
 *
 * Run:  npx tsx scripts/bench-fts-delete.mts [rows=50000]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3") as new (file: string) => {
	exec(sql: string): void;
	prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown };
	transaction<F extends (...a: never[]) => unknown>(fn: F): F & { immediate(...a: never[]): unknown };
	close(): void;
};

const ROWS = Number(process.argv[2] ?? 50_000);
const CONTENT = "procedure SalesHeader Validate Customer Quantity Amount FieldClass FlowField CalcFields ".repeat(12).slice(0, 1200);

function ms(fn: () => void): number {
	const t0 = performance.now();
	fn();
	return Math.round(performance.now() - t0);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pce-fts-bench-"));
const db = new Database(path.join(dir, "fts.db"));
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA synchronous = NORMAL");

// Shape A — what the package ships today: id as an UNINDEXED column.
db.exec("CREATE VIRTUAL TABLE chunks_fts USING fts5(id UNINDEXED, content, file_path, language, chunk_type)");
const insA = db.prepare("INSERT INTO chunks_fts(id, content, file_path, language, chunk_type) VALUES (?, ?, ?, ?, ?)");
const tA = ms(() =>
	db.transaction(() => {
		for (let i = 0; i < ROWS; i++) insA.run(`id_${i}`, CONTENT, `src/obj_${Math.floor(i / 3)}.al`, "plaintext", "doc");
	}).immediate(),
);
console.log(JSON.stringify({ shape: "A id-UNINDEXED", rows: ROWS, insertAllMs: tA }));

const delById = db.prepare("DELETE FROM chunks_fts WHERE id = ?");
const one = ms(() => db.transaction(() => delById.run("id_12345")).immediate());
const fifty = ms(() =>
	db.transaction(() => {
		for (let i = 0; i < 50; i++) delById.run(`gone_${i}`); // no match: pure scan cost
	}).immediate(),
);
const delByFile = db.prepare("DELETE FROM chunks_fts WHERE file_path IN (" + Array.from({ length: 50 }, () => "?").join(",") + ")");
const byFile = ms(() =>
	db.transaction(() => {
		for (let i = 0; i < 10; i++) delByFile.run(...Array.from({ length: 50 }, (_, k) => `none_${i}_${k}.al`));
	}).immediate(),
);
console.log(
	JSON.stringify({
		shape: "A id-UNINDEXED",
		deleteByIdOneMs: one,
		deleteById50xNoMatchMs: fifty,
		deleteByFile50pathsX10NoMatchMs: byFile,
	}),
);
db.close();

// Shape B — rowid-keyed: mapping table holds id/file_path, the vtab only the text.
const db2 = new Database(path.join(dir, "fts2.db"));
db2.exec("PRAGMA journal_mode = WAL");
db2.exec("PRAGMA synchronous = NORMAL");
db2.exec("CREATE VIRTUAL TABLE chunks_fts USING fts5(content, file_path, language, chunk_type)");
db2.exec("CREATE TABLE fts_ids(id TEXT PRIMARY KEY, file_path TEXT NOT NULL, rid INTEGER NOT NULL)");
db2.exec("CREATE INDEX fts_ids_file ON fts_ids(file_path)");
const insB = db2.prepare("INSERT INTO chunks_fts(rowid, content, file_path, language, chunk_type) VALUES (?, ?, ?, ?, ?)");
const insMap = db2.prepare("INSERT INTO fts_ids(id, file_path, rid) VALUES (?, ?, ?)");
const tB = ms(() =>
	db2.transaction(() => {
		for (let i = 0; i < ROWS; i++) {
			insB.run(i + 1, CONTENT, `src/obj_${Math.floor(i / 3)}.al`, "plaintext", "doc");
			insMap.run(`id_${i}`, `src/obj_${Math.floor(i / 3)}.al`, i + 1);
		}
	}).immediate(),
);
const delB = db2.prepare("DELETE FROM chunks_fts WHERE rowid = (SELECT rid FROM fts_ids WHERE id = ?)");
const oneB = ms(() => db2.transaction(() => delB.run("id_12345")).immediate());
const fiftyB = ms(() =>
	db2.transaction(() => {
		for (let i = 0; i < 50; i++) delB.run(`gone_${i}`);
	}).immediate(),
);
const delBFile = db2.prepare(
	"DELETE FROM chunks_fts WHERE rowid IN (SELECT rid FROM fts_ids WHERE file_path IN (" + Array.from({ length: 50 }, () => "?").join(",") + "))",
);
const byFileB = ms(() =>
	db2.transaction(() => {
		for (let i = 0; i < 10; i++) delBFile.run(...Array.from({ length: 50 }, (_, k) => `none_${i}_${k}.al`));
	}).immediate(),
);
console.log(
	JSON.stringify({
		shape: "B rowid+map",
		rows: ROWS,
		insertAllMs: tB,
		deleteByIdOneMs: oneB,
		deleteById50xNoMatchMs: fiftyB,
		deleteByFile50pathsX10NoMatchMs: byFileB,
	}),
);
db2.close();
fs.rmSync(dir, { recursive: true, force: true });
