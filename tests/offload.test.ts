// Index worker offload (src/indexer/offload.ts, worker.ts, worker-protocol.ts
// and the engine's use of them).
//
// Two layers:
// - protocol tests against tiny hand-written worker files (fast, no build):
//   resolution, progress relay, error re-hydration, startup fallback;
// - one integration test against the REAL compiled worker (dist/indexer/
//   worker.js), which tests/global-setup.build.ts compiles before the suite.
//   It indexes a temp repo with an Ollama stub, so no model download is involved.
//
// Every other test file runs with PCE_INDEX_WORKER=0 (vitest.config.ts): an
// engine without injected runtime must never reach for a worker by accident.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ContextEngine } from "../src/engine.js";
import { defaultConfig, type Config } from "../src/config.js";
import { AutomaticIndexFileLimitError, type IndexCallbacks } from "../src/indexer/pipeline.js";
import { resolveEmbedThreads } from "../src/indexer/embedder.js";
import { writeBuildStamp } from "../src/indexer/build-stamp.js";
import {
	resetIndexWorkerCache,
	resolveIndexWorker,
	runIndexingOffloaded,
	type OffloadHooks,
} from "../src/indexer/offload.js";
import { makeTempDir, rmrf, writeFiles } from "./helpers.js";

const dirs: string[] = [];
function tempDir(prefix: string): string {
	const dir = makeTempDir(prefix);
	dirs.push(dir);
	return dir;
}

const SAVED_ENV: Record<string, string | undefined> = {};
function setEnv(name: string, value: string | undefined): void {
	if (!(name in SAVED_ENV)) SAVED_ENV[name] = process.env[name];
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}
afterAll(() => {
	for (const [name, value] of Object.entries(SAVED_ENV)) setEnv(name, value);
	for (const d of dirs.splice(0)) rmrf(d);
});

beforeEach(() => {
	resetIndexWorkerCache();
});
afterEach(() => {
	// Back to the suite-wide default: no worker unless a test opts in.
	setEnv("PCE_INDEX_WORKER", "0");
	resetIndexWorkerCache();
});

function writeWorker(source: string): string {
	const dir = tempDir("pce-worker-src-");
	const file = path.join(dir, "worker.mjs");
	fs.writeFileSync(file, source);
	return file;
}

const EMPTY_RESULT =
	'{ indexedFiles: ["src/a.ts"], skippedFiles: [], deletedFiles: [], totalChunks: 3, errors: [], cacheHits: 0, cacheMisses: 0 }';

/** Deterministic 8-dim vectors for the Ollama stub. */
function stubVec(text: string): number[] {
	const v = new Array<number>(8).fill(0);
	for (const token of text.toLowerCase().match(/[a-z0-9_]+/g) ?? []) {
		let h = 2166136261;
		for (let i = 0; i < token.length; i++) h = ((h ^ token.charCodeAt(i)) * 16777619) >>> 0;
		v[h % 8]! += 1;
	}
	const norm = Math.sqrt(v.reduce((acc, x) => acc + x * x, 0)) || 1;
	return v.map((x) => x / norm);
}

/** Answers the two endpoints OllamaBackend needs; no model, no network. */
async function startOllamaStub(): Promise<{ url: string; close: () => Promise<void> }> {
	const server = http.createServer((req, res) => {
		if (req.method === "GET" && req.url === "/api/tags") {
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ models: [{ name: "nomic-embed-text:latest" }] }));
			return;
		}
		if (req.method === "POST" && req.url === "/api/embed") {
			let body = "";
			req.on("data", (part) => (body += part));
			req.on("end", () => {
				const input = (JSON.parse(body) as { input: string[] }).input;
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ embeddings: input.map(stubVec) }));
			});
			return;
		}
		res.statusCode = 404;
		res.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return {
		url: `http://127.0.0.1:${port}`,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

/** A two-file repo whose index lives in a temp storage root. */
function repo(): { projectDir: string; config: Config } {
	const projectDir = tempDir("pce-offload-repo-");
	const storageRoot = tempDir("pce-offload-store-");
	writeFiles(projectDir, {
		"src/a.ts": "export const alpha = 1;\nexport const beta = alpha + 1;\n",
		"src/b.ts": "export const gamma = 3;\n",
	});
	return { projectDir, config: { ...defaultConfig(), storagePath: storageRoot, indexerWatch: false } };
}

async function useOllamaStub<T>(fn: (url: string) => Promise<T>): Promise<T> {
	setEnv("PCE_EMBED_BACKEND", "ollama");
	const stub = await startOllamaStub();
	setEnv("PCE_OLLAMA_URL", stub.url);
	try {
		return await fn(stub.url);
	} finally {
		await stub.close();
	}
}

describe("resolveIndexWorker", () => {
	it("refuses a package without a compiled worker and says what to do", () => {
		setEnv("PCE_INDEX_WORKER", undefined);
		// <pkg>/src/indexer/offload.ts with no dist/ next to the package.
		const pkg = tempDir("pce-pkg-");
		fs.mkdirSync(path.join(pkg, "src", "indexer"), { recursive: true });
		fs.writeFileSync(path.join(pkg, "src", "indexer", "offload.ts"), "export {};\n");
		const resolved = resolveIndexWorker(pathToFileURL(path.join(pkg, "src", "indexer", "offload.ts")).href);
		expect(resolved.url).toBeNull();
		expect(resolved.reason).toMatch(/no compiled index worker/);
	});

	it("refuses a compiled worker that is older than the sources", () => {
		setEnv("PCE_INDEX_WORKER", undefined);
		const pkg = tempDir("pce-pkg-");
		const src = path.join(pkg, "src", "indexer");
		const dist = path.join(pkg, "dist", "indexer");
		fs.mkdirSync(src, { recursive: true });
		fs.mkdirSync(dist, { recursive: true });
		fs.writeFileSync(path.join(src, "offload.ts"), "export {};\n");
		fs.writeFileSync(path.join(src, "pipeline.ts"), "export {};\n");
		fs.writeFileSync(path.join(dist, "worker.js"), "// stale build\n");
		const moduleUrl = pathToFileURL(path.join(src, "offload.ts")).href;

		// Source edited AFTER the build → stale.
		const old = new Date(Date.now() - 60_000);
		fs.utimesSync(path.join(dist, "worker.js"), old, old);
		resetIndexWorkerCache();
		expect(resolveIndexWorker(moduleUrl).reason).toMatch(/older than the sources/);

		// Rebuilt after the last edit → usable. Clearly newer, not "now": the
		// sources were written in this same millisecond and carry sub-ms digits
		// that a Date-based timestamp cannot represent.
		fs.utimesSync(path.join(dist, "worker.js"), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
		resetIndexWorkerCache();
		const fresh = resolveIndexWorker(moduleUrl);
		expect(fresh.reason).toBeNull();
		expect(fs.existsSync(fileURLToPath(fresh.url!))).toBe(true);
	});

	it("trusts a build stamp over extraction-order mtimes", () => {
		setEnv("PCE_INDEX_WORKER", undefined);
		const pkg = tempDir("pce-pkg-");
		const src = path.join(pkg, "src");
		const dist = path.join(pkg, "dist");
		fs.mkdirSync(path.join(src, "indexer"), { recursive: true });
		fs.mkdirSync(path.join(dist, "indexer"), { recursive: true });
		fs.writeFileSync(path.join(src, "indexer", "offload.ts"), "export {};\n");
		fs.writeFileSync(path.join(src, "indexer", "pipeline.ts"), "export const same = 1;\n");
		fs.writeFileSync(path.join(dist, "indexer", "worker.js"), "// fresh build\n");
		const moduleUrl = pathToFileURL(path.join(src, "indexer", "offload.ts")).href;

		// What an npm install looks like: dist/ is extracted BEFORE src/, so the
		// worker is "older" than every source although the build is fresh.
		const older = new Date(Date.now() - 60_000);
		fs.utimesSync(path.join(dist, "indexer", "worker.js"), older, older);
		resetIndexWorkerCache();
		expect(resolveIndexWorker(moduleUrl).reason).toMatch(/older than the sources/);

		// The stamp the build wrote settles it: same content, same build.
		writeBuildStamp({ distDir: dist, srcDir: src });
		resetIndexWorkerCache();
		const fresh = resolveIndexWorker(moduleUrl);
		expect(fresh.reason).toBeNull();
		expect(fs.existsSync(fileURLToPath(fresh.url!))).toBe(true);

		// A source edited after the build is stale whatever its mtime claims…
		fs.writeFileSync(path.join(src, "indexer", "pipeline.ts"), "export const changed = 2;\n");
		fs.utimesSync(path.join(src, "indexer", "pipeline.ts"), older, older);
		resetIndexWorkerCache();
		expect(resolveIndexWorker(moduleUrl).reason).toMatch(/older than the sources/);

		// …and a CRLF checkout of the very same sources is still the same build.
		fs.writeFileSync(path.join(src, "indexer", "pipeline.ts"), "export const same = 1;\r\n");
		resetIndexWorkerCache();
		expect(resolveIndexWorker(moduleUrl).reason).toBeNull();
	})

	it("honours the PCE_INDEX_WORKER override in both directions", () => {
		setEnv("PCE_INDEX_WORKER", "0");
		expect(resolveIndexWorker()).toMatchObject({ url: null, reason: "disabled by PCE_INDEX_WORKER=0" });

		const file = writeWorker("export {};\n");
		setEnv("PCE_INDEX_WORKER", file);
		expect(fileURLToPath(resolveIndexWorker().url!)).toBe(file);

		setEnv("PCE_INDEX_WORKER", path.join(path.dirname(file), "missing.mjs"));
		expect(resolveIndexWorker().reason).toMatch(/missing file/);
	});
});

describe("runIndexingOffloaded — protocol against a stand-in worker", () => {
	it("relays progress and resolves with the worker's result", async () => {
		setEnv(
			"PCE_INDEX_WORKER",
			writeWorker(`
import { parentPort } from "node:worker_threads";
parentPort.on("message", (req) => {
	if (!req.config || !req.projectDir || !req.options) throw new Error("bad request shape");
	parentPort.postMessage({ type: "started" });
	parentPort.postMessage({ type: "log", message: "log-1" });
	parentPort.postMessage({ type: "phase", message: "phase-1" });
	parentPort.postMessage({ type: "progress", current: 50, total: 120 });
	parentPort.postMessage({ type: "done", result: ${EMPTY_RESULT} });
});`),
		);
		const calls: string[] = [];
		const callbacks: IndexCallbacks = {
			log: (m) => calls.push(`log:${m}`),
			phase: (m) => calls.push(`phase:${m}`),
			progress: (c, t) => calls.push(`progress:${c}/${t}`),
		};
		let seen: import("node:worker_threads").Worker | undefined;
		const hooks: OffloadHooks = { onFallback: () => calls.push("fallback"), onWorker: (w) => (seen = w) };

		const outcome = await runIndexingOffloaded(defaultConfig(), process.cwd(), { full: true, automatic: true, callbacks }, hooks);
		expect(outcome.mode).toBe("worker");
		expect(outcome.result.indexedFiles).toEqual(["src/a.ts"]);
		expect(calls).toEqual(["log:log-1", "phase:phase-1", "progress:50/120"]);
		// The thread is torn down once the run settled, not left idling.
		expect(seen).toBeDefined();
		await expect(seen!.terminate()).resolves.toBe(1);
	});

	it("re-hydrates a pipeline error so instanceof keeps working", async () => {
		setEnv(
			"PCE_INDEX_WORKER",
			writeWorker(`
import { parentPort } from "node:worker_threads";
parentPort.on("message", () => {
	parentPort.postMessage({ type: "started" });
	parentPort.postMessage({ type: "error", error: { name: "AutomaticIndexFileLimitError", message: "over budget", limit: 500, observedFiles: 501 } });
});`),
		);
		const err = await runIndexingOffloaded(defaultConfig(), process.cwd(), {}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AutomaticIndexFileLimitError);
		expect((err as AutomaticIndexFileLimitError).limit).toBe(500);
		expect((err as AutomaticIndexFileLimitError).observedFiles).toBe(501);
	});

	it("re-throws an uncaught error from a started worker", async () => {
		setEnv(
			"PCE_INDEX_WORKER",
			writeWorker(`
import { parentPort } from "node:worker_threads";
parentPort.on("message", () => {
	parentPort.postMessage({ type: "started" });
	setTimeout(() => { throw new Error("late boom"); }, 5);
});`),
		);
		await expect(runIndexingOffloaded(defaultConfig(), process.cwd(), {})).rejects.toThrow(/late boom/);
	});

	it("falls back to the calling thread once when the worker cannot start", async () => {
		setEnv("PCE_INDEX_WORKER", writeWorker(`throw new Error("boom at load");`));
		const { projectDir, config } = repo();
		await useOllamaStub(async () => {
			const fallbacks: string[] = [];
			const phases: string[] = [];
			const outcome = await runIndexingOffloaded(config, projectDir, { callbacks: { phase: (m) => phases.push(m) } }, { onFallback: (r) => fallbacks.push(r) });
			expect(outcome.mode).toBe("in-process");
			expect(outcome.result.indexedFiles.sort()).toEqual(["src/a.ts", "src/b.ts"]);
			expect(fallbacks).toHaveLength(1);
			expect(fallbacks[0]).toMatch(/boom at load/);
			expect(phases.some((p) => p.startsWith("Scanning"))).toBe(true);
		});
	});

	it("falls back when the worker exits before it reports in", async () => {
		setEnv("PCE_INDEX_WORKER", writeWorker(`process.exit(7);`));
		const { projectDir, config } = repo();
		const reasons: string[] = [];
		await useOllamaStub(async () => {
			const outcome = await runIndexingOffloaded(config, projectDir, {}, { onFallback: (r) => reasons.push(r) });
			expect(outcome.mode).toBe("in-process");
		});
		expect(reasons[0]).toMatch(/exited with code 7/);
	});

	it("runs one worker at a time per storage dir", async () => {
		const log: string[] = [];
		setEnv(
			"PCE_INDEX_WORKER",
			writeWorker(`
import { parentPort } from "node:worker_threads";
parentPort.on("message", (req) => {
	parentPort.postMessage({ type: "started" });
	parentPort.postMessage({ type: "phase", message: "begin " + req.options.targetPath });
	setTimeout(() => {
		parentPort.postMessage({ type: "phase", message: "end " + req.options.targetPath });
		parentPort.postMessage({ type: "done", result: ${EMPTY_RESULT} });
	}, 40);
});`),
		);
		const config = defaultConfig();
		const run = (targetPath: string) =>
			runIndexingOffloaded(config, process.cwd(), { targetPath, callbacks: { phase: (m) => log.push(m) } });
		await Promise.all([run("one"), run("two"), run("three")]);
		// Each run begins only after the previous one finished.
		expect(log).toEqual(["begin one", "end one", "begin two", "end two", "begin three", "end three"]);
	});

	it("engine: switching the thread off on purpose is not reported as a failure", async () => {
		const { projectDir, config } = repo();
		await useOllamaStub(async () => {
			const reasons: string[] = [];
			setEnv("PCE_INDEX_WORKER", "0");
			const byEnv = new ContextEngine({ projectDir, config });
			expect(await byEnv.reindex({ onFallback: (r) => reasons.push(r) })).toMatchObject({ offloaded: false, indexed: 2 });
			await byEnv.shutdown();

			setEnv("PCE_INDEX_WORKER", undefined);
			const byConfig = new ContextEngine({ projectDir, config: { ...config, indexerOffload: false } });
			expect(await byConfig.reindex({ onFallback: (r) => reasons.push(r) })).toMatchObject({ offloaded: false, indexed: 0 });
			await byConfig.shutdown();

			expect(reasons).toEqual([]);
		});
	});
});

describe("real compiled worker", () => {
	// dist/ is built once by tests/global-setup.build.ts. If that did not happen
	// (no compiler, failed build) the staleness check reports it and this
	// describe is skipped rather than red.
	const moduleUrl = new URL("../src/indexer/offload.ts", import.meta.url).href;
	// The suite-wide default PCE_INDEX_WORKER=0 hides the real entry, so look
	// past it for this one check.
	const suiteDefault = process.env.PCE_INDEX_WORKER;
	delete process.env.PCE_INDEX_WORKER;
	const compiled = resolveIndexWorker(moduleUrl).url !== null;
	if (suiteDefault !== undefined) process.env.PCE_INDEX_WORKER = suiteDefault;
	resetIndexWorkerCache();
	describe.skipIf(!compiled)("with a fresh dist/", () => {
	it("indexes a repo off the main thread, end to end", async () => {
		setEnv("PCE_INDEX_WORKER", undefined);
		expect(resolveIndexWorker(moduleUrl).url).not.toBeNull();

		const { projectDir, config } = repo();
		await useOllamaStub(async () => {
			const engine = new ContextEngine({ projectDir, config });
			try {
				const phases: string[] = [];
				const result = await engine.reindex({ onProgress: (m) => phases.push(m) });
				expect(result.offloaded).toBe(true);
				expect(result.indexed).toBe(2);
				expect(result.errors).toEqual([]);
				expect(phases[0]).toMatch(/Scanning/);
				expect(phases.some((p) => p.includes("Embedding"))).toBe(true);
				expect(engine.chunkCount()).toBe(result.chunks);
				expect(engine.chunkCount()).toBeGreaterThan(0);

				// The stores the worker wrote are what this thread now reads.
				const hits = await engine.search("alpha beta", { topK: 3 });
				expect(hits.inline.map((c) => c.filePath)).toContain("src/a.ts");
				expect(engine.backend.pageRanks().size).toBeGreaterThan(0);

				// Unchanged repo: nothing to do, still on the worker.
				const noop = await engine.reindex({});
				expect(noop).toMatchObject({ offloaded: true, indexed: 0, deleted: 0 });

				// An edit + targeted run, as the watcher does it.
				fs.appendFileSync(path.join(projectDir, "src", "a.ts"), "export const delta = alpha + beta;\n");
				const targeted = await engine.reindex({ targetPath: "src/a.ts" });
				expect(targeted).toMatchObject({ offloaded: true, indexed: 1 });

				// A policy refusal keeps its class across the thread boundary.
				engine.config = { ...config, indexerMaxAutoFiles: 1 };
				const refusal = await engine.reindex({ automatic: true }).catch((e: unknown) => e);
				expect(refusal).toBeInstanceOf(AutomaticIndexFileLimitError);
				expect((refusal as AutomaticIndexFileLimitError).limit).toBe(1);
			} finally {
				await engine.shutdown();
			}
		});
	});

	it("engine: reports an unusable worker once, then indexes in-process without retrying", async () => {
		setEnv("PCE_INDEX_WORKER", writeWorker(`throw new Error("no threads here");`));
		const { projectDir, config } = repo();
		await useOllamaStub(async () => {
			const engine = new ContextEngine({ projectDir, config });
			try {
				const reasons: string[] = [];
				const first = await engine.reindex({ onFallback: (r) => reasons.push(r) });
				expect(first).toMatchObject({ offloaded: false, indexed: 2 });
				const second = await engine.reindex({ onFallback: (r) => reasons.push(r) });
				expect(second.offloaded).toBe(false);
				expect(reasons).toHaveLength(1);
				expect(reasons[0]).toMatch(/no threads here/);
			} finally {
				await engine.shutdown();
			}
		});
	});
	});
});

describe("embed thread cap", () => {
	it("lets PCE_EMBED_THREADS win over config and ignores junk", () => {
		setEnv("PCE_EMBED_THREADS", undefined);
		expect(resolveEmbedThreads(4)).toBe(4);
		expect(resolveEmbedThreads(0)).toBe(0);
		setEnv("PCE_EMBED_THREADS", "2");
		expect(resolveEmbedThreads(4)).toBe(2);
		setEnv("PCE_EMBED_THREADS", "0");
		expect(resolveEmbedThreads(4)).toBe(0); // explicit library default
		setEnv("PCE_EMBED_THREADS", "all");
		expect(resolveEmbedThreads(4)).toBe(4);
	});
});
