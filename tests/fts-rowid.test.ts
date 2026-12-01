// FTS rowid-keyed deletes (src/storage/fts-store.ts).
//
// Why these tests exist: `DELETE FROM chunks_fts WHERE id = ?` cannot use an
// index in an FTS5 table, so ingest — which deleted by id once per chunk —
// scanned the whole table per statement. At 50k rows that is 70 ms per delete;
// a 10k-file indexing run spent 95 % of its 16 minutes blocked that way. The
// side table `fts_ids` maps ids and file paths to rowids; these tests pin the
// layout, its in-place migration of older tables, and the rebuild an older
// build's un-mapped writes make necessary.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { Database } from "../src/sqlite.js";
import { FTSStore, FTS_ROWID_LAYOUT } from "../src/storage/fts-store.js";
import { LocalBackend } from "../src/storage/local-backend.js";
import { Manifest } from "../src/indexer/manifest.js";
import { runIndexing } from "../src/indexer/pipeline.js";
import { defaultConfig, type Config } from "../src/config.js";
import { projectStorageDir } from "../src/utils.js";
import { makeChunk, type Chunk } from "../src/types.js";
import { makeFakeEmbedder, makeTempDir, rmrf, writeFiles } from "./helpers.js";

type RawDb = InstanceType<typeof Database>;

const dirs: string[] = [];
function tempDir(): string {
	const dir = makeTempDir("pce-fts-rowid-");
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const d of dirs.splice(0)) rmrf(d);
});

function chunk(id: string, filePath: string, content: string): Chunk {
	return makeChunk({ id, content, chunkType: "doc", filePath, startLine: 1, endLine: 2, language: "plaintext", embedding: [1, 0, 0] });
}

const VTAB_DDL =
	"CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(id UNINDEXED, content, file_path, language, chunk_type)";

/** Raw reads, bypassing the store, to check what is really on disk. */
function openRaw(dir: string): RawDb {
	return new Database(path.join(dir, "fts.db")) as RawDb;
}

function withRaw<T>(dir: string, fn: (db: RawDb) => T): T {
	const db = openRaw(dir);
	try {
		return fn(db);
	} finally {
		db.close();
	}
}

function userVersion(dir: string): unknown {
	return withRaw(dir, (db) => db.pragma("user_version", { simple: true }));
}

/** The table an older build left behind: rows, no map, user_version 0. */
function legacyTable(dir: string, rows: [id: string, file: string, content: string][]): void {
	fs.mkdirSync(dir, { recursive: true });
	const db = openRaw(dir);
	db.exec(VTAB_DDL);
	const ins = db.prepare("INSERT INTO chunks_fts(id, content, file_path, language, chunk_type) VALUES (?, ?, ?, 'plaintext', 'doc')");
	db.transaction(() => {
		for (const [id, file, content] of rows) ins.run(id, content, file);
	})();
	db.close();
}

function rowsFor(dir: string, id: string): { rowid: number; content: string }[] {
	return withRaw(dir, (db) => db.prepare("SELECT rowid, content FROM chunks_fts WHERE id = ?").all(id) as { rowid: number; content: string }[]);
}

function mapCount(dir: string): number {
	return withRaw(dir, (db) => (db.prepare("SELECT count(*) AS n FROM fts_ids").get() as { n: number }).n);
}

describe("FTS rowid map", () => {
	it("is established on the first write and kept in lockstep with the table", () => {
		const dir = tempDir();
		const store = new FTSStore(dir);
		// Opening alone must not touch user_version: a session that only
		// searches never pays for the migration.
		expect(userVersion(dir)).toBe(0);

		store.ingest([chunk("a", "src/a.ts", "alpha apple"), chunk("b", "src/b.ts", "beta banana")]);
		expect(store.lastIndexError).toBeUndefined();
		expect(userVersion(dir)).toBe(FTS_ROWID_LAYOUT);

		// Every row is mapped, and each map entry points at a row with that id.
		withRaw(dir, (raw) => {
			const mapped = raw.prepare("SELECT id, file_path, rid FROM fts_ids ORDER BY id").all() as { id: string; file_path: string; rid: number }[];
			expect(mapped.map((m) => [m.id, m.file_path])).toEqual([
				["a", "src/a.ts"],
				["b", "src/b.ts"],
			]);
			for (const m of mapped) {
				expect((raw.prepare("SELECT rowid FROM chunks_fts WHERE rowid = ?").get(m.rid) as { rowid: number }).rowid).toBe(m.rid);
			}
		});

		// Re-ingesting an id REPLACES its row instead of leaving a duplicate.
		store.ingest([chunk("a", "src/a.ts", "apricot avocado")]);
		expect(rowsFor(dir, "a").map((r) => r.content)).toEqual(["apricot avocado"]);
		expect(store.search("apple")).toEqual([]);
		expect(store.search("avocado").map((h) => h.id)).toEqual(["a"]);

		// File deletes remove exactly those rows and their map entries.
		store.deleteByFiles(["src/a.ts"]);
		expect(rowsFor(dir, "a")).toEqual([]);
		expect(mapCount(dir)).toBe(1);
		expect(store.search("banana").map((h) => h.id)).toEqual(["b"]);
		store.close();
	});

	it("migrates a legacy table in place: newest duplicate wins, every row becomes addressable", () => {
		const dir = tempDir();
		legacyTable(dir, [
			["x", "src/x.ts", "xavier older"],
			["x", "src/x.ts", "xenon newer"],
			["y", "src/y.ts", "yucca"],
		]);

		const store = new FTSStore(dir);
		expect(store.ensureRowidIndex()).toBe(true);
		expect(store.lastIndexError).toBeUndefined();
		expect(userVersion(dir)).toBe(FTS_ROWID_LAYOUT);

		// The older duplicate is gone; the newer row survived.
		expect(rowsFor(dir, "x").map((r) => r.content)).toEqual(["xenon newer"]);
		expect(store.search("xavier")).toEqual([]);
		expect(store.search("xenon").map((h) => h.id)).toEqual(["x"]);

		// Rows that predate the map are now deletable by file.
		store.deleteByFiles(["src/x.ts"]);
		expect(rowsFor(dir, "x")).toEqual([]);
		expect(mapCount(dir)).toBe(1);
		store.close();
	});

	it("re-derives the map when an older build wrote rows behind its back", () => {
		const dir = tempDir();
		const store = new FTSStore(dir);
		store.ingest([chunk("a", "src/a.ts", "alpha apple"), chunk("b", "src/b.ts", "beta banana")]);

		// What a session on the previous release does to the same table: it
		// knows nothing of the map, so a fresh chunk gets no entry and a
		// re-ingested chunk leaves the map pointing at a row that is gone.
		withRaw(dir, (old) => {
			old.prepare("INSERT INTO chunks_fts(id, content, file_path, language, chunk_type) VALUES (?, ?, ?, 'plaintext', 'doc')").run("c", "cherry", "src/c.ts");
			old.prepare("DELETE FROM chunks_fts WHERE id = ?").run("a");
			old.prepare("INSERT INTO chunks_fts(id, content, file_path, language, chunk_type) VALUES (?, ?, ?, 'plaintext', 'doc')").run("a", "apricot", "src/a.ts");
		});

		// Without the rebuild a file delete would free neither row.
		store.deleteByFiles(["src/a.ts", "src/c.ts"]);
		expect(rowsFor(dir, "a")).toHaveLength(1);
		expect(rowsFor(dir, "c")).toHaveLength(1);

		// The pipeline asks for exactly this when the manifest carries no marker.
		expect(store.ensureRowidIndex(true)).toBe(true);
		expect(store.lastIndexError).toBeUndefined();
		store.deleteByFiles(["src/a.ts", "src/c.ts"]);
		expect(rowsFor(dir, "a")).toEqual([]);
		expect(rowsFor(dir, "c")).toEqual([]);
		expect(mapCount(dir)).toBe(1); // b
		store.close();
	});

	it("keeps ingest linear at scale where the legacy deletes were quadratic", () => {
		const dir = tempDir();
		// A legacy table at a size where one scanned delete costs ~30 ms, so a
		// thousand of them (one batch of chunks) would take ~30 s.
		legacyTable(
			dir,
			Array.from({ length: 20_000 }, (_, i) => [`old_${i}`, `src/f${i % 400}.ts`, `legacy row number ${i} with some words`]),
		);
		const store = new FTSStore(dir);
		const batch = Array.from({ length: 1_000 }, (_, i) => chunk(`new_${i}`, `src/new${i % 10}.ts`, `fresh chunk number ${i} with some words`));

		const t0 = performance.now();
		store.ingest(batch);
		const ingestMs = performance.now() - t0;
		expect(store.lastIndexError).toBeUndefined();

		withRaw(dir, (raw) => {
			expect(raw.prepare("SELECT count(*) AS n FROM chunks_fts").get()).toEqual({ n: 21_000 });
			expect(raw.prepare("SELECT count(*) AS n FROM fts_ids").get()).toEqual({ n: 21_000 });
		});
		// Generous for slow CI: the fixed path needs well under a second here,
		// the legacy one ~30 s (and times the test out).
		expect(ingestMs).toBeLessThan(6_000);
		store.close();
	});
});

describe("pipeline ↔ FTS rowid map", () => {
	function setup(): { projectDir: string; storageRoot: string; config: Config; backend: LocalBackend } {
		const projectDir = tempDir();
		const storageRoot = tempDir();
		writeFiles(projectDir, {
			"src/a.ts": "export const alpha = 1;\nexport const beta = alpha + 1;\n",
			"src/b.ts": "export const gamma = 3;\n",
		});
		const config = { ...defaultConfig(), storagePath: storageRoot, ollamaUrl: "http://127.0.0.1:1" };
		return { projectDir, storageRoot, config, backend: new LocalBackend(storageRoot) };
	}

	it("stamps the manifest with the layout and re-derives the map when the marker is missing", async () => {
		const { projectDir, storageRoot, config, backend } = setup();
		const embedder = makeFakeEmbedder(64);
		const manifestFile = path.join(projectStorageDir(storageRoot, projectDir), "manifest.json");

		const first = await runIndexing(config, projectDir, { runtime: { backend, embedder } });
		expect(first.errors).toEqual([]);
		expect([...first.indexedFiles].sort()).toEqual(["src/a.ts", "src/b.ts"]);
		expect(new Manifest(manifestFile).ftsLayout).toBe(FTS_ROWID_LAYOUT);

		// An older session on the same project re-indexes src/a.ts: the table
		// gets a row the map has never seen, and the manifest loses the marker.
		withRaw(path.join(storageRoot, "fts"), (raw) => {
			raw.prepare("DELETE FROM chunks_fts WHERE file_path = ?").run("src/a.ts");
			raw.prepare("INSERT INTO chunks_fts(id, content, file_path, language, chunk_type) VALUES (?, ?, ?, 'typescript', 'module')").run(
				"a_legacy",
				"stale alpha from the old build",
				"src/a.ts",
			);
		});
		const onDisk = JSON.parse(fs.readFileSync(manifestFile, "utf-8")) as Record<string, unknown>;
		delete onDisk["fts_layout"];
		fs.writeFileSync(manifestFile, JSON.stringify(onDisk));

		// Unchanged files → nothing re-indexed, but the run must still repair the map.
		const second = await runIndexing(config, projectDir, { runtime: { backend, embedder } });
		expect(second.errors).toEqual([]);
		expect(new Manifest(manifestFile).ftsLayout).toBe(FTS_ROWID_LAYOUT);

		backend.deleteByFiles(["src/a.ts"]);
		expect(backend.ftsSearch("stale")).toEqual([]);
		backend.close();
	});
});
