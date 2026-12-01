/**
 * Which store makes a batch ingest slow at scale? Times VectorStore (sqlite-vec),
 * FTSStore and GraphStore separately, feeding them the way the pipeline does:
 * batches of 175 chunks (~50 files × 3.5 chunks), deleteByFiles before ingest.
 *
 * Run:  npx tsx scripts/bench-store-ingest.mts [batches=200] [batchSize=175]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VectorStore } from "../src/storage/vector-store.ts";
import { FTSStore } from "../src/storage/fts-store.ts";
import { GraphStore } from "../src/storage/graph-store.ts";
import { makeChunk, type Chunk, type GraphEdge, type GraphNode } from "../src/types.ts";

const BATCHES = Number(process.argv[2] ?? 200);
const BATCH = Number(process.argv[3] ?? 175);
const DIM = 384;

const WORDS = "procedure SalesHeader Validate Customer Quantity Amount FieldClass FlowField CalcFields trigger begin end".split(" ");
function content(seed: number, chars = 1200): string {
	const out: string[] = [];
	let len = 0;
	for (let i = 0; len < chars; i++) {
		const w = WORDS[(seed * 7 + i * 3) % WORDS.length]!;
		out.push(w);
		len += w.length + 1;
	}
	return out.join(" ");
}
function vec(seed: number): number[] {
	const v = new Array<number>(DIM).fill(0);
	for (let i = 0; i < 24; i++) v[(seed * 31 + i * 7) % DIM] = 1 / 24;
	return v;
}
function batchChunks(b: number): Chunk[] {
	return Array.from({ length: BATCH }, (_, i) => {
		const n = b * BATCH + i;
		const file = `src/obj_${Math.floor(n / 3.5)}.al`;
		return makeChunk({
			id: `c${n}`,
			content: content(n),
			chunkType: "doc",
			filePath: file,
			startLine: i,
			endLine: i + 10,
			language: "plaintext",
			embedding: vec(n),
			metadata: { modified_ts: 1_700_000_000 + n },
		});
	});
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pce-ingest-bench-"));
const vecStore = new VectorStore(dir);
const ftsStore = new FTSStore(dir);
const graphStore = new GraphStore(path.join(dir, "graph"));

function r(v: number): number {
	return Math.round(v);
}
const t = { vec: 0, fts: 0, graph: 0, del: 0 };
const samples: string[] = [];
for (let b = 0; b < BATCHES; b++) {
	const chunks = batchChunks(b);
	const files = [...new Set(chunks.map((c) => c.filePath))];
	const nodes: GraphNode[] = files.map((f) => ({ id: `file_${f}`, nodeType: "file", name: path.basename(f), filePath: f, properties: {} }));
	const edges: GraphEdge[] = chunks.map((c) => ({ sourceId: `file_${c.filePath}`, targetId: c.id, edgeType: "defines" as const, properties: {} }));
	for (const c of chunks) nodes.push({ id: c.id, nodeType: "doc", name: c.id, filePath: c.filePath, properties: {} });

	const t0 = performance.now();
	vecStore.deleteByFiles(files);
	ftsStore.deleteByFiles(files);
	graphStore.deleteByFiles(files);
	const t1 = performance.now();
	vecStore.ingest(chunks);
	const t2 = performance.now();
	ftsStore.ingest(chunks);
	const t3 = performance.now();
	graphStore.ingest(nodes, edges);
	const t4 = performance.now();
	t.del += t1 - t0;
	t.vec += t2 - t1;
	t.fts += t3 - t2;
	t.graph += t4 - t3;
	if (b < 3 || b >= BATCHES - 3 || b % 50 === 49) {
		samples.push(`batch ${b + 1}: del ${r(t1 - t0)}ms vec ${r(t2 - t1)}ms fts ${r(t3 - t2)}ms graph ${r(t4 - t3)}ms`);
	}
}
console.log(JSON.stringify({ batches: BATCHES, batchSize: BATCH, totalMs: { del: r(t.del), vec: r(t.vec), fts: r(t.fts), graph: r(t.graph) } }));
for (const s of samples) console.log(s);
vecStore.close();
ftsStore.close();
graphStore.close();
fs.rmSync(dir, { recursive: true, force: true });
