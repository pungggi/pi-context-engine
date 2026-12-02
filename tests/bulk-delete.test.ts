/**
 * Deleting more than one parameter batch (500 paths) at once works.
 *
 * Regression: the vector store prepared its three delete statements ONCE with
 * a placeholder for every path, then ran them once per batch of 500. With more
 * than one batch, SQLite rejected every batch but the last with "Too few
 * parameter values were provided". No code path deleted more than 500 files
 * in one call until 0.13.2 started ignoring `.vscode-test/` by default: the
 * first run on a VS Code extension project then tried to prune 4,827 files,
 * the run failed at the prune step, and every later run failed the same way.
 */
import { afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { ContextEngine } from "../src/engine.js";
import { defaultConfig, type Config } from "../src/config.js";
import { LocalBackend } from "../src/storage/local-backend.js";
import { makeChunk, type Chunk, type GraphNode } from "../src/types.js";
import { SQL_PARAM_BATCH } from "../src/utils.js";
import { makeFakeEmbedder, makeTempDir, rmrf, writeFiles } from "./helpers.js";

const dirs: string[] = [];
const engines: ContextEngine[] = [];

afterAll(async () => {
	await Promise.all(engines.map((engine) => engine.shutdown().catch(() => undefined)));
	for (const dir of dirs) rmrf(dir);
});

/** More than two parameter batches, so the old code failed on its first two. */
const REMOVED = SQL_PARAM_BATCH * 2 + 100;
const KEPT = 100;

async function harness(files: Record<string, string>): Promise<{ engine: ContextEngine; projectDir: string }> {
	const projectDir = makeTempDir("pce-bulk-delete-");
	dirs.push(projectDir);
	writeFiles(projectDir, files);
	const storageRoot = makeTempDir("pce-bulk-delete-store-");
	dirs.push(storageRoot);
	const config: Config = { ...defaultConfig(), storagePath: storageRoot, indexerWatch: false };
	const engine = new ContextEngine({ projectDir, config });
	const backend = new LocalBackend(engine.storageBase);
	engines.push(engine);
	const embedder = makeFakeEmbedder();
	const internals = engine as unknown as {
		backendInstance: LocalBackend | null;
		embedderInstance: unknown;
		injectedRuntime: unknown;
	};
	internals.backendInstance = backend;
	internals.embedderInstance = embedder;
	internals.injectedRuntime = { backend, embedder };
	return { engine, projectDir };
}

describe("bulk delete", () => {
	it("prunes more than two parameter batches of vanished files in one run", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < REMOVED; i++) files[`gone/f${i}.txt`] = `zqgone${i} file number ${i}\n`;
		for (let i = 0; i < KEPT; i++) files[`kept/k${i}.txt`] = `zqkept${i} file number ${i}\n`;
		const { engine, projectDir } = await harness(files);
		expect((await engine.reindex({})).errors).toEqual([]);
		expect(Object.keys(engine.backend.fileChunkCounts())).toHaveLength(REMOVED + KEPT);

		for (let i = 0; i < REMOVED; i++) fs.rmSync(path.join(projectDir, "gone", `f${i}.txt`));

		const pruned = await engine.reindex({});
		expect(pruned.errors).toEqual([]);
		expect(pruned.deleted).toBe(REMOVED);
		expect(Object.keys(engine.backend.fileChunkCounts())).toHaveLength(KEPT);

		// Gone means gone from every store: FTS and vectors no longer serve them.
		const gone = await engine.search("zqgone7 file number 7", { topK: 10 });
		expect(gone.inline.map((c) => c.filePath).filter((f) => f.startsWith("gone/"))).toEqual([]);
		const kept = await engine.search("zqkept7 file number 7", { topK: 5 });
		expect(kept.inline.map((c) => c.filePath)).toContain("kept/k7.txt");
	});

	it("deletes a batch of files that own more nodes than SQLite takes variables", () => {
		// 500 files x 66 chunk nodes + 1 file node = 33,500 node ids: above
		// SQLite's 32,766-variable ceiling, which the edge deletes used to bind
		// in ONE statement ("too many SQL variables").
		const storageRoot = makeTempDir("pce-bulk-delete-nodes-");
		dirs.push(storageRoot);
		const backend = new LocalBackend(path.join(storageRoot, "store"));
		const filePaths: string[] = [];
		const chunks: Chunk[] = [];
		const nodes: GraphNode[] = [];
		const embedding = new Array<number>(8).fill(0).map((_, i) => (i === 0 ? 1 : 0));
		for (let f = 0; f < SQL_PARAM_BATCH; f++) {
			const filePath = `big/f${f}.js`;
			filePaths.push(filePath);
			nodes.push({ id: `file_${filePath}`, nodeType: "file" as const, name: `f${f}.js`, filePath, properties: {} });
			for (let c = 0; c < 66; c++) {
				const id = `c${f}_${c}`;
				chunks.push(
					makeChunk({
						id,
						content: `export function fn${f}_${c}() { return ${c}; }`,
						chunkType: "function",
						filePath,
						startLine: c + 1,
						endLine: c + 1,
						language: "javascript",
						embedding,
					}),
				);
				nodes.push({ id, nodeType: "function" as const, name: `fn${f}_${c}`, filePath, properties: {} });
			}
		}
		backend.ingest(chunks, nodes, []);
		expect(Object.values(backend.fileChunkCounts()).reduce((a, b) => a + b, 0)).toBe(SQL_PARAM_BATCH * 66);

		expect(() => backend.deleteByFiles(filePaths)).not.toThrow();
		expect(backend.fileChunkCounts()).toEqual({});
		backend.close();
	});
});
