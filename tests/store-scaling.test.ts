// Vector store scaling (src/storage/vector-store.ts).
//
// Why: every vec0 statement that addressed rows through `rowid IN (SELECT …)`
// scanned the whole vector table — vec0 does not turn an IN-subquery into
// rowid seeks. Ingest ran one such delete per chunk, so it was quadratic in
// the number of stored vectors: 14 ms per 175-chunk batch on an empty index,
// 2,000 ms at 35k. With rowid-equality deletes the same benchmark is flat.
import { afterEach, describe, expect, it } from "vitest";
import { VectorStore } from "../src/storage/vector-store.js";
import { makeChunk, type Chunk } from "../src/types.js";
import { makeTempDir, rmrf } from "./helpers.js";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmrf(d);
});
function tempDir(): string {
	const dir = makeTempDir("pce-vec-scale-");
	dirs.push(dir);
	return dir;
}

const DIM = 384;
function vec(seed: number): number[] {
	const v = new Array<number>(DIM).fill(0);
	v[seed % DIM] = 1;
	return v;
}
function chunk(n: number, filePath: string, embedding = vec(n)): Chunk {
	return makeChunk({
		id: `c${n}`,
		content: `chunk number ${n} with some words to index`,
		chunkType: "doc",
		filePath,
		startLine: n,
		endLine: n + 10,
		language: "plaintext",
		embedding,
	});
}

function raw(store: VectorStore, sql: string): unknown {
	return (store as unknown as { db: { prepare(sql: string): { get(...a: unknown[]): unknown } } }).db.prepare(sql).get();
}

describe("VectorStore ingest/delete scaling", () => {
	it("re-ingesting a chunk id replaces its vector instead of duplicating the rowid", () => {
		const store = new VectorStore(tempDir());
		store.ingest([chunk(1, "src/a.ts", vec(5))]);
		expect(raw(store, "SELECT count(*) AS n FROM chunks_vec")).toEqual({ n: 1 });

		// Same id, different embedding: one vector row, and it is the new one.
		store.ingest([chunk(1, "src/a.ts", vec(6))]);
		expect(raw(store, "SELECT count(*) AS n FROM chunks_vec")).toEqual({ n: 1 });
		expect(raw(store, "SELECT count(*) AS n FROM chunks")).toEqual({ n: 1 });
		const nearest = store.search(vec(6), 1);
		expect(nearest.map((c) => c.id)).toEqual(["c1"]);
		expect(nearest[0]?.metadata["_distance"]).toBeLessThan(0.01);
		expect(store.search(vec(5), 1)[0]?.metadata["_distance"]).toBeGreaterThan(0.9);
		store.close();
	});

	it("deleteByFiles removes exactly the vectors of those files, across many files", () => {
		const store = new VectorStore(tempDir());
		const files = Array.from({ length: 120 }, (_, f) => `src/f${f}.ts`);
		const chunks = files.flatMap((file, f) => Array.from({ length: 4 }, (_, k) => chunk(f * 4 + k, file)));
		store.ingest(chunks);
		expect(raw(store, "SELECT count(*) AS n FROM chunks_vec")).toEqual({ n: 480 });

		// More paths than one SQL parameter batch (500) would not be exercised
		// here, but 120 files do span several vec chunks and rowid groups.
		const removed = files.filter((_, f) => f % 3 === 0);
		store.deleteByFiles(removed);
		const remaining = 480 - removed.length * 4;
		expect(raw(store, "SELECT count(*) AS n FROM chunks_vec")).toEqual({ n: remaining });
		expect(raw(store, "SELECT count(*) AS n FROM chunks")).toEqual({ n: remaining });
		// Survivors are still searchable by their vectors. one-hot(4) has exactly
		// two carriers, c4 and c388 (388 mod 384), and both files survived.
		const twin = store.search(vec(4), 2);
		expect(new Set(twin.map((c) => c.id))).toEqual(new Set(["c4", "c388"]));
		for (const c of twin) expect(Number(c.metadata["_distance"])).toBeLessThan(0.01);
		// one-hot(0) belonged to c0 (f0) and c384 (f96) only — both deleted, so
		// nothing is close to it any more.
		for (const c of store.search(vec(0), 3)) expect(Number(c.metadata["_distance"])).toBeGreaterThan(0.5);
		// Deleting a removed file again is a no-op.
		store.deleteByFiles(removed);
		expect(raw(store, "SELECT count(*) AS n FROM chunks_vec")).toEqual({ n: remaining });
		store.close();
	});

	it("keeps per-batch ingest flat as the index grows", () => {
		const store = new VectorStore(tempDir());
		const BATCH = 175;
		const BATCHES = 150; // 26k vectors: deep into the range where the scan used to bite
		const perBatch: number[] = [];
		let n = 0;
		for (let b = 0; b < BATCHES; b++) {
			const chunks = Array.from({ length: BATCH }, (_, i) => chunk(n++, `src/f${Math.floor(n / 4)}.ts`));
			const t0 = performance.now();
			store.ingest(chunks);
			perBatch.push(performance.now() - t0);
		}
		expect(raw(store, "SELECT count(*) AS n FROM chunks_vec")).toEqual({ n: BATCH * BATCHES });

		const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
		const first = avg(perBatch.slice(0, 10));
		const last = avg(perBatch.slice(-10));
		// Fixed: ~5–25 ms throughout. Quadratic: ~1,300 ms per batch at this size.
		expect(last).toBeLessThan(Math.max(150, first * 12));
		store.close();
	});
});
