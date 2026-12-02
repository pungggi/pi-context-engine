/**
 * Issue #55: opt-in per-folder embedding partitions.
 *
 * Fake local backends only — no test downloads a model. The pipeline and the
 * engine both take a `partitionEmbedders` runtime seam (model id → Embedder),
 * so partition runs never reach selectBackend.
 *
 * Covers the issue's test list:
 *  (a) partition match: first glob wins, no match → default, same model in
 *      two globs → one table;
 *  (b) adding a partition re-embeds only matching files; removing it re-embeds
 *      them back;
 *  (c) search unions two active partitions; an empty partition adds no query;
 *  (d) a legacy manifest (no partitions / no file_models) behaves as before;
 *  (e) config validation errors;
 *  (f) deleteByFiles clears rows from every partition table.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ContextEngine } from "../src/engine.js";
import { Embedder, type EmbeddingBackend } from "../src/indexer/embedder.js";
import { defaultConfig, loadConfig, type Config } from "../src/config.js";
import { LocalBackend } from "../src/storage/local-backend.js";
import { VectorStore, CHUNK_MODEL_META } from "../src/storage/vector-store.js";
import {
	compilePartitionGlob,
	DEFAULT_VEC_TABLE,
	partitionModels,
	partitionTableName,
	resolveModelForFile,
} from "../src/indexer/model-resolver.js";
import { Manifest } from "../src/indexer/manifest.js";
import { HybridRetriever } from "../src/retrieval/retriever.js";
import { projectStorageDir } from "../src/utils.js";
import { makeTempDir, rmrf, writeFiles, FakeEmbeddingBackend } from "./helpers.js";

const dirs: string[] = [];
const engines: ContextEngine[] = [];

afterAll(async () => {
	await Promise.all(engines.map((e) => e.shutdown().catch(() => undefined)));
	for (const d of dirs.splice(0)) rmrf(d);
});

const DEFAULT_MODEL = "org/default-64";
const CODE_MODEL = "org/code-32";
const OTHER_MODEL = "org/other-48";

/**
 * A fake backend that REPORTS as "local", so the pipeline and engine treat
 * its model as a local transformers.js id (the partition path). Vectors are
 * normalized token hashes seeded per model, so two models give different —
 * but still token-overlap-meaningful — spaces.
 */
class FakeLocalBackend implements EmbeddingBackend {
	readonly name = "local";
	readonly modelName: string;
	dimension: number;
	/** Counted per instance so tests can prove no query/embed ran. */
	calls = { embedTexts: 0, embedQuery: 0 };

	constructor(modelName: string, dim: number) {
		this.modelName = modelName;
		this.dimension = dim;
	}

	async init(): Promise<void> {
		this.dimension = this.dimension;
	}

	private vec(text: string): number[] {
		const v = new Array<number>(this.dimension).fill(0);
		// Model-specific seed so the same text embeds differently per model.
		let seed = 0;
		for (const ch of this.modelName) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
		const tokens = text.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
		for (const t of tokens) {
			let h = seed ^ 2166136261;
			for (let i = 0; i < t.length; i++) {
				h ^= t.charCodeAt(i);
				h = Math.imul(h, 16777619);
			}
			v[Math.abs(h) % this.dimension]! += 1;
		}
		const norm = Math.sqrt(v.reduce((acc, x) => acc + x * x, 0)) || 1;
		return v.map((x) => x / norm);
	}

	async embedTexts(texts: string[]): Promise<number[][]> {
		this.calls.embedTexts += 1;
		return texts.map((t) => this.vec(t));
	}

	async embedQuery(query: string): Promise<number[]> {
		this.calls.embedQuery += 1;
		return this.vec(query);
	}
}

function fakeLocal(model: string, dim: number): { embedder: Embedder; backend: FakeLocalBackend } {
	const backend = new FakeLocalBackend(model, dim);
	return { embedder: new Embedder(backend), backend };
}

const FILES = {
	"src/app.ts": "export function alphaOne(x: number): number {\n  return x + 1;\n}\n",
	"src/util.ts": "export function betaTwo(x: number): number {\n  return x + 2;\n}\n",
	"tools/gen.py": "def gamma_three(x):\n    return x + 3\n",
	"tools/build.py": "def delta_four(x):\n    return x + 4\n",
	"docs/readme.md": "# Readme\n\nAlpha is the first letter of the alphabet.\n",
};

interface Harness {
	projectDir: string;
	storageRoot: string;
	config: Config;
	storageBase: string;
	manifestPath: () => string;
}

function setup(files: Record<string, string> = FILES, partitions?: Config["embeddingPartitions"]): Harness {
	const projectDir = makeTempDir("pce-p55-");
	dirs.push(projectDir);
	writeFiles(projectDir, files);
	const storageRoot = makeTempDir("pce-p55store-");
	dirs.push(storageRoot);
	const config: Config = {
		...defaultConfig(),
		storagePath: storageRoot,
		// An explicit default model keeps the test independent of the auto profile.
		embeddingModel: DEFAULT_MODEL,
		embeddingPartitions: partitions ?? [],
	};
	const storageBase = projectStorageDir(storageRoot, projectDir);
	return { projectDir, storageRoot, config, storageBase, manifestPath: () => path.join(storageBase, "manifest.json") };
}

/** Engine whose default embedder is `default` and partition embedders come from `extra`. */
function makeEngine(h: Harness, extra: Record<string, [string, number]> = {}): {
	engine: ContextEngine;
	backends: Map<string, FakeLocalBackend>;
} {
	const backends = new Map<string, FakeLocalBackend>();
	const def = fakeLocal(DEFAULT_MODEL, 64);
	backends.set(DEFAULT_MODEL, def.backend);
	const partitionEmbedders = new Map<string, Embedder>();
	for (const [model, [id, dim]] of Object.entries(extra)) {
		const f = fakeLocal(id, dim);
		partitionEmbedders.set(model, f.embedder);
		backends.set(id, f.backend);
	}
	const backend = new LocalBackend(h.storageBase);
	const engine = new ContextEngine({ projectDir: h.projectDir, config: h.config, runtime: { backend, embedder: def.embedder, partitionEmbedders } });
	engines.push(engine);
	return { engine, backends };
}

function readManifest(h: Harness): Record<string, any> {
	return JSON.parse(fs.readFileSync(h.manifestPath(), "utf-8")) as Record<string, any>;
}

/** Open the vector store directly to inspect partition tables. */
function withStore<T>(h: Harness, fn: (store: VectorStore) => T): T {
	const store = new VectorStore(path.join(h.storageBase, "vectors"));
	try {
		return fn(store);
	} finally {
		store.close();
	}
}

// ── (a) resolution ──────────────────────────────────────────────────────────

describe("#55 (a): per-file partition resolution", () => {
	const partitions = [
		{ glob: "tools/**", model: CODE_MODEL },
		{ glob: "src/**/*.py", model: OTHER_MODEL },
	];

	it("first matching glob wins, order matters", () => {
		const ordered = [
			{ glob: "tools/**", model: CODE_MODEL },
			{ glob: "tools/build.py", model: OTHER_MODEL },
		];
		expect(resolveModelForFile("tools/build.py", ordered, DEFAULT_MODEL)).toBe(CODE_MODEL);
		const reversed = [...ordered].reverse();
		expect(resolveModelForFile("tools/build.py", reversed, DEFAULT_MODEL)).toBe(OTHER_MODEL);
	});

	it("no match falls back to the default model", () => {
		expect(resolveModelForFile("docs/readme.md", partitions, DEFAULT_MODEL)).toBe(DEFAULT_MODEL);
		expect(resolveModelForFile("src/app.ts", partitions, DEFAULT_MODEL)).toBe(DEFAULT_MODEL);
	});

	it("matches the intended files and nothing else", () => {
		expect(resolveModelForFile("tools/gen.py", partitions, DEFAULT_MODEL)).toBe(CODE_MODEL);
		expect(resolveModelForFile("src/a/b/c.py", partitions, DEFAULT_MODEL)).toBe(OTHER_MODEL);
		expect(resolveModelForFile("src/a/b/c.ts", partitions, DEFAULT_MODEL)).toBe(DEFAULT_MODEL);
	});

	it("two globs naming the same model resolve to ONE table (tables are per model)", () => {
		const sameModel = [
			{ glob: "tools/**", model: CODE_MODEL },
			{ glob: "src/**/*.py", model: CODE_MODEL },
		];
		expect(partitionModels(sameModel)).toEqual([CODE_MODEL]);
		expect(partitionTableName(CODE_MODEL)).toBe(partitionTableName(CODE_MODEL));
		// Deterministic, stable, valid identifier.
		expect(partitionTableName("michaelfeil/jina-embeddings-v2-base-code")).toMatch(/^chunks_vec_p_[0-9a-f]{8}$/);
		expect(partitionTableName("a/b")).not.toBe(partitionTableName("b/a"));
	});

	it("empty partitions → everything default", () => {
		expect(resolveModelForFile("tools/gen.py", [], DEFAULT_MODEL)).toBe(DEFAULT_MODEL);
	});
});

describe("#55: partition glob matcher", () => {
	const match = (glob: string, p: string) => compilePartitionGlob(glob)(p);

	it("** spans any number of segments, including none", () => {
		expect(match("tools/**", "tools/gen.py")).toBe(true);
		expect(match("tools/**", "tools/a/b/c.py")).toBe(true);
		expect(match("src/**/*.py", "src/a/b/c.py")).toBe(true);
		expect(match("src/**/*.py", "src/c.py")).toBe(true); // ** matches zero segments
		expect(match("tools/**", "tools")).toBe(false);
		expect(match("tools/**", "src/tools/gen.py")).toBe(false); // anchored
	});

	it("* stays within one segment", () => {
		expect(match("src/*.ts", "src/app.ts")).toBe(true);
		expect(match("src/*.ts", "src/a/app.ts")).toBe(false);
		expect(match("src/*.ts", "src/app.tsx")).toBe(false);
	});

	it("a glob with no slash is unanchored (gitignore-like)", () => {
		expect(match("*.py", "gen.py")).toBe(true);
		expect(match("*.py", "tools/gen.py")).toBe(true);
		expect(match("*.py", "tools/gen.ts")).toBe(false);
	});

	it("? matches exactly one character", () => {
		expect(match("app-?.ts", "app-a.ts")).toBe(true);
		expect(match("app-?.ts", "app-ab.ts")).toBe(false);
	});

	it("normalises separators and a leading ./", () => {
		expect(match("./src/**", "src/app.ts")).toBe(true);
		expect(match("src/**", "src\\app.ts")).toBe(true);
	});

	it("regex metacharacters in the path are literal", () => {
		expect(match("a.b/*.ts", "a.b/x.ts")).toBe(true);
		expect(match("a.b/*.ts", "axb/x.ts")).toBe(false);
	});
});

// ── (e) config validation ───────────────────────────────────────────────────

describe("#55 (e): embedding.partitions config validation", () => {
	function load(yaml: string): Config {
		const dir = makeTempDir("pce-p55cfg-");
		dirs.push(dir);
		fs.writeFileSync(path.join(dir, ".context-engine.yaml"), yaml, "utf-8");
		return loadConfig(path.join(dir, "none.yaml"), path.join(dir, ".context-engine.yaml"));
	}

	it("parses the documented yaml shape", () => {
		const config = load(`embedding:\n  partitions:\n    - glob: "tools/**"\n      model: michaelfeil/jina-embeddings-v2-base-code\n    - glob: "src/**/*.py"\n      model: org/other\n`);
		expect(config.embeddingPartitions).toEqual([
			{ glob: "tools/**", model: "michaelfeil/jina-embeddings-v2-base-code" },
			{ glob: "src/**/*.py", model: "org/other" },
		]);
	});

	it("defaults to an empty list (feature off)", () => {
		expect(defaultConfig().embeddingPartitions).toEqual([]);
	});

	it("rejects a non-list", () => {
		expect(() => load("embedding:\n  partitions: tools/**\n")).toThrow(/embedding\.partitions must be a list/);
	});

	it("rejects a non-object item with its index in the message", () => {
		expect(() => load("embedding:\n  partitions:\n    - tools/**\n")).toThrow(/embedding\.partitions\[0\] must be an object/);
	});

	it("rejects an empty or missing glob / model", () => {
		expect(() => load("embedding:\n  partitions:\n    - glob: \"\"\n      model: org/x\n")).toThrow(
			/embedding\.partitions\[0\]\.glob must be a non-empty string/,
		);
		expect(() => load("embedding:\n  partitions:\n    - glob: tools/**\n    - glob: a/**\n      model: org/x\n")).toThrow(
			/embedding\.partitions\[0\]\.model must be a non-empty string/,
		);
		expect(() => load("embedding:\n  partitions:\n    - glob: tools/**\n      model: 42\n")).toThrow(
			/embedding\.partitions\[0\]\.model must be a non-empty string/,
		);
	});
});

// ── (b) targeted re-embed + (f) deletes ─────────────────────────────────────

describe("#55 (b): adding / removing a partition re-embeds only the matching files", () => {
	it("routes matching files to their own table and leaves the rest in chunks_vec", async () => {
		const h = setup(FILES, [{ glob: "tools/**", model: CODE_MODEL }]);
		const { engine } = makeEngine(h, { [CODE_MODEL]: ["org/code-32", 32] });
		const out = await engine.reindex({ full: true });
		expect(out.errors).toEqual([]);
		expect(out.indexed).toBe(5);

		const manifest = readManifest(h);
		expect(manifest.embedding_model).toBe(DEFAULT_MODEL); // default identity unchanged
		expect(manifest.embedding_dim).toBe(64);
		expect(manifest.file_models).toEqual({
			"src/app.ts": DEFAULT_MODEL,
			"src/util.ts": DEFAULT_MODEL,
			"tools/gen.py": CODE_MODEL,
			"tools/build.py": CODE_MODEL,
			"docs/readme.md": DEFAULT_MODEL,
		});

		const codeTable = partitionTableName(CODE_MODEL);
		withStore(h, (store) => {
			expect(store.vecTables()).toEqual([DEFAULT_VEC_TABLE, codeTable]);
			expect(store.partitionCount(codeTable)).toBeGreaterThan(0);
			expect(store.declaredVecDimFor(codeTable)).toBe(32);
			expect(store.declaredVecDim()).toBe(64);
			// Partition vectors are rowid-linked to the same chunks rows.
			const byFile = store.fileChunkCounts();
			expect(Object.keys(byFile).sort()).toEqual(Object.keys(FILES).sort());
			return undefined;
		});
	});

	it("adding a partition re-embeds ONLY the matching files", async () => {
		const h = setup();
		const { engine: e1, backends: b1 } = makeEngine(h, { [CODE_MODEL]: ["org/code-32", 32] });
		await e1.reindex({ full: true });
		await e1.shutdown();
		const codeCallsAfterFull = b1.get(CODE_MODEL)!.calls.embedTexts;
		expect(codeCallsAfterFull).toBe(0); // partition not configured yet: never loaded

		// Add the partition: tools/** moves from the default model to CODE_MODEL.
		h.config.embeddingPartitions = [{ glob: "tools/**", model: CODE_MODEL }];
		const { engine: e2, backends: b2 } = makeEngine(h, { [CODE_MODEL]: ["org/code-32", 32] });
		const logs: string[] = [];
		const out = await e2.reindex({ onLog: (m) => logs.push(m) });
		expect(out.errors).toEqual([]);
		expect(out.indexed).toBe(2); // only the two tools/*.py files
		expect(logs.some((l) => l.includes("[partition] tools/gen.py"))).toBe(true);
		await e2.shutdown();

		// Vectors moved: tools/* left chunks_vec, landed in the code table.
		withStore(h, (store) => {
			const inDefault = store.search([...Array(64)].map(() => 1), 1000).map((c) => c.filePath);
			expect(inDefault.some((f) => f.startsWith("tools/"))).toBe(false);
			expect(inDefault.some((f) => f === "src/app.ts")).toBe(true);
			const codeTable = partitionTableName(CODE_MODEL);
			const inCode = store.search([...Array(32)].map(() => 1), 1000, undefined, codeTable).map((c) => c.filePath);
			expect(inCode.every((f) => f.startsWith("tools/"))).toBe(true);
			expect(inCode.length).toBeGreaterThan(0);
			return undefined;
		});
		expect(readManifest(h).file_models["tools/gen.py"]).toBe(CODE_MODEL);
		expect(readManifest(h).file_models["src/app.ts"]).toBe(DEFAULT_MODEL);
	});

	it("removing the partition re-embeds those files back into the default table", async () => {
		const h = setup(FILES, [{ glob: "tools/**", model: CODE_MODEL }]);
		const { engine: e1 } = makeEngine(h, { [CODE_MODEL]: ["org/code-32", 32] });
		await e1.reindex({ full: true });
		await e1.shutdown();

		h.config.embeddingPartitions = [];
		const { engine: e2 } = makeEngine(h, { [CODE_MODEL]: ["org/code-32", 32] });
		const out = await e2.reindex({});
		expect(out.errors).toEqual([]);
		expect(out.indexed).toBe(2);
		await e2.shutdown();

		expect(readManifest(h).file_models["tools/gen.py"]).toBe(DEFAULT_MODEL);
		withStore(h, (store) => {
			const inDefault = store.search([...Array(64)].map(() => 1), 1000).map((c) => c.filePath);
			expect(inDefault.some((f) => f === "tools/gen.py")).toBe(true);
			// The now-unused partition table is empty (nothing else referenced it).
			expect(store.partitionCount(partitionTableName(CODE_MODEL))).toBe(0);
			return undefined;
		});
	});

	it("a run with nothing changed indexes 0 files (steady state intact with partitions)", async () => {
		const h = setup(FILES, [{ glob: "tools/**", model: CODE_MODEL }]);
		const { engine } = makeEngine(h, { [CODE_MODEL]: ["org/code-32", 32] });
		await engine.reindex({ full: true });
		const again = await engine.reindex({});
		expect(again.indexed).toBe(0);
	});

	it("a partition change does NOT trip the global full-reindex gate", async () => {
		const h = setup();
		const { engine: e1 } = makeEngine(h, { [CODE_MODEL]: ["org/code-32", 32] });
		await e1.reindex({ full: true });
		await e1.shutdown();

		h.config.embeddingPartitions = [{ glob: "tools/**", model: CODE_MODEL }];
		const { engine: e2 } = makeEngine(h, { [CODE_MODEL]: ["org/code-32", 32] });
		const logs: string[] = [];
		const out = await e2.reindex({ onLog: (m) => logs.push(m) });
		await e2.shutdown();
		expect(logs.some((l) => l.includes("[migration]"))).toBe(false);
		expect(out.indexed).toBe(2); // not 5
	});
});

describe("#55 (f): deletes clear rows from every partition table", () => {
	it("deleteByFiles removes vectors from the partition table they live in", async () => {
		const h = setup(FILES, [{ glob: "tools/**", model: CODE_MODEL }]);
		const { engine } = makeEngine(h, { [CODE_MODEL]: ["org/code-32", 32] });
		await engine.reindex({ full: true });
		const codeTable = partitionTableName(CODE_MODEL);

		const backend = new LocalBackend(h.storageBase);
		try {
			expect(backend.vecPartitionCount(codeTable)).toBeGreaterThan(0);
			backend.deleteByFiles(["tools/gen.py", "src/app.ts"]);
		} finally {
			backend.close();
		}

		withStore(h, (store) => {
			const inCode = store.search([...Array(32)].map(() => 1), 1000, undefined, codeTable).map((c) => c.filePath);
			expect(inCode).not.toContain("tools/gen.py");
			expect(inCode).toContain("tools/build.py"); // sibling untouched
			const inDefault = store.search([...Array(64)].map(() => 1), 1000).map((c) => c.filePath);
			expect(inDefault).not.toContain("src/app.ts");
			expect(inDefault).toContain("src/util.ts");
			return undefined;
		});
	});

	it("a file deleted from disk is pruned from its partition table on the next run", async () => {
		const h = setup(FILES, [{ glob: "tools/**", model: CODE_MODEL }]);
		const { engine } = makeEngine(h, { [CODE_MODEL]: ["org/code-32", 32] });
		await engine.reindex({ full: true });
		fs.rmSync(path.join(h.projectDir, "tools/gen.py"));
		const out = await engine.reindex({});
		expect(out.deleted).toBe(1);
		const codeTable = partitionTableName(CODE_MODEL);
		withStore(h, (store) => {
			expect(store.search([...Array(32)].map(() => 1), 1000, undefined, codeTable).map((c) => c.filePath)).not.toContain(
				"tools/gen.py",
			);
			return undefined;
		});
	});

	it("clear() drops every partition table", async () => {
		const h = setup(FILES, [{ glob: "tools/**", model: CODE_MODEL }]);
		const { engine } = makeEngine(h, { [CODE_MODEL]: ["org/code-32", 32] });
		await engine.reindex({ full: true });
		await engine.shutdown();
		const backend = new LocalBackend(h.storageBase);
		expect(backend.vecPartitionTables()).toContain(partitionTableName(CODE_MODEL));
		backend.clear();
		expect(backend.vecPartitionTables()).toEqual([]);
		expect(backend.countChunks()).toBe(0);
		backend.close();
	});

	it("a chunk re-ingested under a different model leaves no stale row in its old table", () => {
		const h = setup();
		const store = new VectorStore(path.join(h.storageBase, "vectors"));
		const chunk = (model: string, dim: number, content: string) => ({
			id: "c1",
			content,
			chunkType: "doc" as const,
			filePath: "a.md",
			startLine: 1,
			endLine: 1,
			language: "markdown",
			metadata: { [CHUNK_MODEL_META]: model },
			embedding: new Array<number>(dim).fill(0.5),
			confidenceScore: 0,
			compressedContent: null,
		});
		store.ingest([chunk(DEFAULT_MODEL, 64, "first")], { defaultModel: DEFAULT_MODEL });
		expect(store.partitionCount(DEFAULT_VEC_TABLE)).toBe(1);
		store.ingest([chunk(CODE_MODEL, 32, "second")], { defaultModel: DEFAULT_MODEL });
		expect(store.partitionCount(DEFAULT_VEC_TABLE)).toBe(0); // moved, not duplicated
		expect(store.partitionCount(partitionTableName(CODE_MODEL))).toBe(1);
		store.close();
	});
});

// ── (d) legacy manifest ─────────────────────────────────────────────────────

describe("#55 (d): a legacy manifest behaves exactly as before", () => {
	it("no partitions: every vector is in chunks_vec, no partition tables exist", async () => {
		const h = setup();
		const { engine } = makeEngine(h);
		const out = await engine.reindex({ full: true });
		expect(out.indexed).toBe(5);
		withStore(h, (store) => {
			expect(store.vecTables()).toEqual([DEFAULT_VEC_TABLE]);
			expect(store.partitionCounts()).toEqual({ [DEFAULT_VEC_TABLE]: store.partitionCount(DEFAULT_VEC_TABLE) });
			expect(store.partitionCount(DEFAULT_VEC_TABLE)).toBeGreaterThan(0);
			return undefined;
		});
	});

	it("a pre-#55 manifest (no file_models) is NOT re-embedded on upgrade", async () => {
		const h = setup();
		const { engine: e1 } = makeEngine(h);
		await e1.reindex({ full: true });
		await e1.shutdown();

		// Strip per-file identity exactly like a 0.14.0 manifest would lack it
		// if it had been written by an older build.
		const raw = readManifest(h);
		delete raw.file_models;
		fs.writeFileSync(h.manifestPath(), JSON.stringify(raw));

		const { engine: e2 } = makeEngine(h);
		const out = await e2.reindex({});
		await e2.shutdown();
		expect(out.indexed).toBe(0); // nothing re-embedded: legacy = default partition
	});

	it("ingest without a defaultModel keeps legacy routing (unstamped → chunks_vec)", () => {
		const h = setup();
		const store = new VectorStore(path.join(h.storageBase, "vectors"));
		store.ingest([
			{
				id: "legacy",
				content: "x",
				chunkType: "module",
				filePath: "x.ts",
				startLine: 1,
				endLine: 1,
				language: "typescript",
				metadata: {},
				embedding: new Array<number>(16).fill(1),
				confidenceScore: 0,
				compressedContent: null,
			},
		]);
		expect(store.partitionCount(DEFAULT_VEC_TABLE)).toBe(1);
		expect(store.vecTables()).toEqual([DEFAULT_VEC_TABLE]);
		store.close();
	});
});

// ── (c) retrieval union ─────────────────────────────────────────────────────

describe("#55 (c): search unions active partitions", () => {
	async function indexed(h: Harness, extra: Record<string, [string, number]>): Promise<LocalBackend> {
		const { engine } = makeEngine(h, extra);
		await engine.reindex({ full: true });
		await engine.shutdown();
		return new LocalBackend(h.storageBase);
	}

	it("a query reaches chunks in BOTH partitions", async () => {
		const h = setup(FILES, [{ glob: "tools/**", model: CODE_MODEL }]);
		const backend = await indexed(h, { [CODE_MODEL]: ["org/code-32", 32] });
		try {
			const def = fakeLocal(DEFAULT_MODEL, 64);
			const code = fakeLocal("org/code-32", 32);
			const retriever = new HybridRetriever(backend, def.embedder, {
				partitionEmbedders: new Map([[partitionTableName(CODE_MODEL), code.embedder]]),
			});
			const hits = await retriever.retrieve("alpha_one", { topK: 5 });
			expect(hits.some((c) => c.filePath === "src/app.ts")).toBe(true);
			const pyHits = await retriever.retrieve("delta_four", { topK: 5 });
			expect(pyHits.some((c) => c.filePath === "tools/build.py")).toBe(true);
		} finally {
			backend.close();
		}
	});

	it("each partition embeds the query with its OWN model, once per non-empty partition", async () => {
		const h = setup(FILES, [{ glob: "tools/**", model: CODE_MODEL }]);
		const backend = await indexed(h, { [CODE_MODEL]: ["org/code-32", 32] });
		try {
			const def = fakeLocal(DEFAULT_MODEL, 64);
			const code = fakeLocal("org/code-32", 32);
			const retriever = new HybridRetriever(backend, def.embedder, {
				autoElaborate: true,
				partitionEmbedders: new Map([[partitionTableName(CODE_MODEL), code.embedder]]),
			});
			await retriever.retrieve("alpha_one");
			expect(def.backend.calls.embedQuery).toBeGreaterThanOrEqual(1);
			expect(code.backend.calls.embedQuery).toBeGreaterThanOrEqual(1);
		} finally {
			backend.close();
		}
	});

	it("an EMPTY partition adds no query embedding and no latency work", async () => {
		const h = setup(FILES, [{ glob: "tools/**", model: CODE_MODEL }]);
		const backend = await indexed(h, { [CODE_MODEL]: ["org/code-32", 32] });
		// Drain the partition table, then hand the retriever its (now idle) embedder.
		backend.dropVecPartition(partitionTableName(CODE_MODEL));
		expect(backend.vecPartitionCount(partitionTableName(CODE_MODEL))).toBe(0);
		const def = fakeLocal(DEFAULT_MODEL, 64);
		const idle = fakeLocal("org/code-32", 32);
		const retriever = new HybridRetriever(backend, def.embedder, {
			autoElaborate: true,
			partitionEmbedders: new Map([[partitionTableName(CODE_MODEL), idle.embedder]]),
		});
		try {
			const hits = await retriever.retrieve("alpha_one", { topK: 5 });
			expect(hits.length).toBeGreaterThan(0);
			expect(idle.backend.calls.embedQuery).toBe(0); // COUNT gate: never embedded
		} finally {
			backend.close();
		}
	});

	it("without partition embedders the retriever searches the default table only (unchanged)", async () => {
		const h = setup(FILES, [{ glob: "tools/**", model: CODE_MODEL }]);
		const backend = await indexed(h, { [CODE_MODEL]: ["org/code-32", 32] });
		const def = fakeLocal(DEFAULT_MODEL, 64);
		const retriever = new HybridRetriever(backend, def.embedder);
		try {
			const pyHits = await retriever.retrieve("delta_four", { topK: 3 });
			// The python chunk's VECTORS are in the partition table, which this retriever
			// cannot see. BM25 still indexes every chunk, so the file may surface as an
			// FTS hit, but never as a VECTOR hit (which would carry a _distance) — the
			// per-model-space guarantee that matters here.
			const viaVector = pyHits.filter((c) => c.filePath === "tools/build.py" && typeof c.metadata["_distance"] === "number");
			expect(viaVector).toEqual([]);
		} finally {
			backend.close();
		}
	});
});

// ── engine wiring ───────────────────────────────────────────────────────────

describe("#55: engine loads partition embedders lazily from the manifest", () => {
	it("search finds partition content through the engine (query side loads the model)", async () => {
		const h = setup(FILES, [{ glob: "tools/**", model: CODE_MODEL }]);
		const { engine } = makeEngine(h, { [CODE_MODEL]: ["org/code-32", 32] });
		await engine.reindex({ full: true });
		const res = await engine.search("delta_four", { topK: 5 });
		expect(res.inline.some((c) => c.filePath === "tools/build.py")).toBe(true);
	});

	it("warmup lists every loaded model with its partition's vector count", async () => {
		const h = setup(FILES, [{ glob: "tools/**", model: CODE_MODEL }]);
		const { engine } = makeEngine(h, { [CODE_MODEL]: ["org/code-32", 32] });
		await engine.reindex({ full: true });
		const report = await engine.warmup();
		expect(report.model).toBe(DEFAULT_MODEL);
		expect(report.partitions).toHaveLength(1);
		expect(report.partitions![0]!.model).toBe("org/code-32");
		expect(report.partitions![0]!.dimension).toBe(32);
		expect(report.partitions![0]!.table).toBe(partitionTableName(CODE_MODEL));
		expect(report.partitions![0]!.vectors).toBeGreaterThan(0);
	});

	it("warmup with no partitions reports none", async () => {
		const h = setup();
		const { engine } = makeEngine(h);
		const report = await engine.warmup();
		expect(report.partitions ?? []).toEqual([]);
	});

	it("the dashboard payload lists partitions with counts and the config as written", async () => {
		const h = setup(FILES, [
			{ glob: "tools/**", model: CODE_MODEL },
			{ glob: "docs/**", model: OTHER_MODEL },
		]);
		const { engine } = makeEngine(h, {
			[CODE_MODEL]: ["org/code-32", 32],
			[OTHER_MODEL]: ["org/other-48", 48],
		});
		await engine.reindex({ full: true });
		const { statusPayload } = await import("../src/dashboard/api.js");
		const payload = statusPayload(engine, { indexing: false });
		expect(payload.config.embeddingPartitionConfig).toEqual(h.config.embeddingPartitions);
		const byModel = new Map(payload.config.embeddingPartitions.map((p) => [p.model, p]));
		expect(byModel.get("org/code-32")!.files).toBe(2);
		expect(byModel.get("org/code-32")!.vectors).toBeGreaterThan(0);
		expect(byModel.get("org/other-48")!.files).toBe(1);
		expect(payload.config.embeddingResolved).toBe(DEFAULT_MODEL);
	});

	it("manifest records every file's model after an incremental run too", async () => {
		const h = setup(FILES, [{ glob: "tools/**", model: CODE_MODEL }]);
		const { engine } = makeEngine(h, { [CODE_MODEL]: ["org/code-32", 32] });
		await engine.reindex({ full: true });
		writeFiles(h.projectDir, { "tools/gen.py": "def gamma_three(x):\n    return x + 33\n" });
		const out = await engine.reindex({});
		expect(out.indexed).toBe(1);
		expect(readManifest(h).file_models["tools/gen.py"]).toBe(CODE_MODEL);
	});
});

describe("#55: Ollama path unchanged (partitions ignored)", () => {
	it("a non-local backend embeds everything with one model and logs that partitions are skipped", async () => {
		const h = setup(FILES, [{ glob: "tools/**", model: CODE_MODEL }]);
		// The shared helper's backend reports name="fake" — not "local" — so the
		// pipeline takes the single-model path exactly as it does for Ollama.
		const embedder = new Embedder(new FakeEmbeddingBackend(64, "ollama-ish"));
		const partition = new Embedder(new FakeEmbeddingBackend(32, "unused-code"));
		const backend = new LocalBackend(h.storageBase);
		const engine = new ContextEngine({
			projectDir: h.projectDir,
			config: h.config,
			runtime: { backend, embedder, partitionEmbedders: new Map([[CODE_MODEL, partition]]) },
		});
		engines.push(engine);
		const logs: string[] = [];
		const out = await engine.reindex({ full: true, onLog: (m) => logs.push(m) });
		expect(out.errors).toEqual([]);
		expect(logs.some((l) => l.includes("embedding.partitions ignored"))).toBe(true);
		// Every file stamped with the ONE backend model, no partition table.
		const models = new Set(Object.values(readManifest(h).file_models as Record<string, string>));
		expect([...models]).toEqual(["ollama-ish"]);
		withStore(h, (store) => {
			expect(store.vecTables()).toEqual([DEFAULT_VEC_TABLE]);
			return undefined;
		});
		// The query side also loads no partition embedder for a non-local backend.
		const report = await engine.warmup();
		expect(report.partitions ?? []).toEqual([]);
	});
});
