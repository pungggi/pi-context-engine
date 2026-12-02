/**
 * A tree-sitter runtime abort must cost one clear error, not one error per file.
 *
 * After the WASM runtime aborts (`Aborted()`, later `table index is out of
 * bounds`), every later parse on it fails the same way. The batch loop used to
 * report each of those as its own "Chunking failed for …" — 505 identical
 * toasts' worth of noise on one project — and retry all of them on every
 * watcher tick. Now the first abort ends AST chunking for the run with a single
 * message; the untouched files stay out of the manifest, so the next run (a
 * fresh runtime) indexes them.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { ContextEngine } from "../src/engine.js";
import { Chunker, isParserRuntimeFault } from "../src/indexer/chunker.js";
import { defaultConfig, type Config } from "../src/config.js";
import { LocalBackend } from "../src/storage/local-backend.js";
import { makeFakeEmbedder, makeTempDir, rmrf, writeFiles } from "./helpers.js";

const dirs: string[] = [];
const engines: ContextEngine[] = [];

afterAll(async () => {
	await Promise.all(engines.map((engine) => engine.shutdown().catch(() => undefined)));
	for (const dir of dirs) rmrf(dir);
});

async function harness(repo: Record<string, string>): Promise<ContextEngine> {
	const projectDir = makeTempDir("pce-fault-");
	dirs.push(projectDir);
	writeFiles(projectDir, repo);
	const storageRoot = makeTempDir("pce-fault-store-");
	dirs.push(storageRoot);
	const config: Config = { ...defaultConfig(), storagePath: storageRoot, indexerWatch: false };
	const engine = new ContextEngine({ projectDir, config });
	const backend = new LocalBackend(engine.storageBase);
	engines.push(engine);
	// Same seam as tests/ignore-defaults.test.ts: the engine closes backendInstance on
	// shutdown, which is what lets the temp storage dir be removed on Windows.
	const embedder = makeFakeEmbedder();
	const internals = engine as unknown as { backendInstance: LocalBackend | null; embedderInstance: unknown; injectedRuntime: unknown };
	internals.backendInstance = backend;
	internals.embedderInstance = embedder;
	internals.injectedRuntime = { backend, embedder };
	return engine;
}

/** `WebAssembly.RuntimeError`, reached through globalThis: this project's lib set types the namespace only. */
const RuntimeError = (globalThis as unknown as { WebAssembly: { RuntimeError: new (message: string) => Error } }).WebAssembly.RuntimeError;
const ABORT = "Aborted(). Build with -sASSERTIONS for more info.";

describe("isParserRuntimeFault", () => {
	it("recognises the shapes a dead tree-sitter runtime produces", () => {
		expect(isParserRuntimeFault(new RuntimeError(ABORT))).toBe(true);
		expect(isParserRuntimeFault(new Error("RuntimeError: Aborted(). Build with -sASSERTIONS for more info."))).toBe(true);
		expect(isParserRuntimeFault(new Error("table index is out of bounds"))).toBe(true);
		expect(isParserRuntimeFault(new Error("null function or function signature mismatch"))).toBe(true);
	});

	it("does not mistake a file-specific failure for a dead runtime", () => {
		expect(isParserRuntimeFault(new Error("language typescript not warmed up — call await warmupLanguages() first"))).toBe(false);
		expect(isParserRuntimeFault(new RangeError("Maximum call stack size exceeded"))).toBe(false);
		expect(isParserRuntimeFault("Aborted()")).toBe(false);
		expect(isParserRuntimeFault(null)).toBe(false);
	});
});

describe("indexing after a tree-sitter runtime abort", () => {
	it("reports one error, skips the remaining AST files, and indexes them on the next run", async () => {
		const engine = await harness({
			"src/a.ts": "export const a = 1;\n",
			"src/b.ts": "export const b = 2;\n",
			"src/c.ts": "export const c = 3;\n",
			"docs/readme.md": "# Readme\n\nProse never touches tree-sitter.\n",
		});
		const spy = vi.spyOn(Chunker.prototype, "chunkWithImports").mockImplementation(() => {
			throw new RuntimeError(ABORT);
		});
		let first;
		try {
			first = await engine.reindex({});
		} finally {
			spy.mockRestore();
		}

		expect(first.errors).toHaveLength(1);
		expect(first.errors[0]).toMatch(/^Tree-sitter aborted while chunking src\/a\.ts \(/);
		expect(first.errors[0]).toMatch(/2 later file\(s\) were skipped instead of failing one by one/);
		// Prose is unaffected; no AST file was recorded as indexed.
		expect(Object.keys(engine.backend.fileChunkCounts())).toEqual(["docs/readme.md"]);

		const second = await engine.reindex({});
		expect(second.errors).toEqual([]);
		expect(Object.keys(engine.backend.fileChunkCounts()).sort()).toEqual(["docs/readme.md", "src/a.ts", "src/b.ts", "src/c.ts"]);
	});

	it("says so when nothing followed the aborting file", async () => {
		const engine = await harness({ "src/only.ts": "export const only = 1;\n" });
		const spy = vi.spyOn(Chunker.prototype, "chunkWithImports").mockImplementation(() => {
			throw new RuntimeError(ABORT);
		});
		let result;
		try {
			result = await engine.reindex({});
		} finally {
			spy.mockRestore();
		}
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toMatch(/No later file was affected\.$/);
	});

	it("keeps reporting an ordinary chunking failure per file", async () => {
		const engine = await harness({ "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 2;\n" });
		const spy = vi.spyOn(Chunker.prototype, "chunkWithImports").mockImplementation(() => {
			throw new Error("language typescript not warmed up");
		});
		let result;
		try {
			result = await engine.reindex({});
		} finally {
			spy.mockRestore();
		}
		expect(result.errors).toEqual([
			"Chunking failed for src/a.ts: language typescript not warmed up",
			"Chunking failed for src/b.ts: language typescript not warmed up",
		]);
	});
});
