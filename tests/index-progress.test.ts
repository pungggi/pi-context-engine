// Progress reporting for indexing runs: one status line per batch from the
// pipeline, and the /context-index command + background index mirroring it
// into pi's footer (ctx.ui.setStatus) instead of a single toast.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import contextEngineExtension from "../src/extension.js";
import { ContextEngine } from "../src/engine.js";
import { defaultConfig } from "../src/config.js";
import { runIndexing } from "../src/indexer/pipeline.js";
import { LocalBackend } from "../src/storage/local-backend.js";
import { makeFakeEmbedder, makeTempDir, rmrf, writeFiles } from "./helpers.js";

const dirs: string[] = [];
/** Extensions booted by a test, so afterEach can run their session_shutdown. */
const liveExtensions: Array<{ pi: { handlers: Map<string, ((event: unknown, ctx: unknown) => unknown)[]> } }> = [];
function tempDir(prefix: string): string {
	const dir = makeTempDir(prefix);
	dirs.push(dir);
	return dir;
}

const savedEnv: Record<string, string | undefined> = {};
function setEnv(name: string, value: string | undefined): void {
	if (!(name in savedEnv)) savedEnv[name] = process.env[name];
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}
afterEach(async () => {
	for (const live of liveExtensions.splice(0)) {
		await live.pi.handlers.get("session_shutdown")?.[0]?.({}, {});
	}
	for (const [name, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	for (const d of dirs.splice(0)) rmrf(d);
});

const BATCH = 50; // pipeline.ts BATCH — keep in sync

describe("pipeline progress", () => {
	it("reports one phase line per batch, with and without embedding", async () => {
		const projectDir = tempDir("pce-progress-");
		const storageRoot = tempDir("pce-progress-store-");
		const files: Record<string, string> = {};
		for (let i = 0; i < BATCH + 2; i++) files[`src/file${i}.txt`] = `content number ${i} for the progress test\n`;
		writeFiles(projectDir, files);
	const config = { ...defaultConfig(), storagePath: storageRoot };
		const embedder = makeFakeEmbedder();
		const backend = new LocalBackend(storageRoot);

		const phases: string[] = [];
		await runIndexing(config, projectDir, { runtime: { backend, embedder }, callbacks: { phase: (m) => phases.push(m) } });

		// Scan line, then batch 1/2 and 2/2, then the two end-of-run graph passes.
		expect(phases[0]).toMatch(/Scanning project files/);
		expect(phases[1]).toMatch(new RegExp(`Embedding \\d+ chunks — batch 1/2, ${BATCH}/${BATCH + 2} files`));
		expect(phases[2]).toMatch(new RegExp(`Embedding \\d+ chunks — batch 2/2, ${BATCH + 2}/${BATCH + 2} files`));
		expect(phases.slice(3)).toEqual(["Deriving call edges…", "Linking document references…"]);

		// A run where nothing changed still reports its batches — as "Scanning".
		const second: string[] = [];
		await runIndexing(config, projectDir, { runtime: { backend, embedder }, callbacks: { phase: (m) => second.push(m) } });
		expect(second[1]).toMatch(/Scanning batch 1\/2/);
		expect(second[2]).toMatch(/Scanning batch 2\/2/);

		backend.close();
	});

	it("autoIndexOnce forwards the progress and fallback callbacks", async () => {
		const projectDir = tempDir("pce-auto-progress-");
		const storageRoot = tempDir("pce-auto-progress-store-");
		writeFiles(projectDir, { "src/a.ts": "export const alpha = 1;\n" });
		const engine = new ContextEngine({ projectDir, config: { ...defaultConfig(), storagePath: storageRoot } });
		// Injected runtime keeps the run on this thread (see engine.reindex).
		const internals = engine as unknown as { backendInstance: LocalBackend; embedderInstance: unknown; injectedRuntime: unknown };
		internals.backendInstance = new LocalBackend(engine.storageBase);
		internals.embedderInstance = makeFakeEmbedder();
		internals.injectedRuntime = { backend: internals.backendInstance, embedder: internals.embedderInstance };
		try {
			const phases: string[] = [];
			const result = await engine.autoIndexOnce({ onProgress: (m) => phases.push(m) });
			expect(result?.indexed).toBe(1);
			expect(phases.some((p) => /Scanning project files/.test(p))).toBe(true);
		} finally {
			await engine.shutdown();
		}
	});
});

describe("footer status for indexing", () => {
	type CommandCtx = { cwd: string; hasUI: boolean; ui: { notify: (msg: string, level: string) => void; setStatus: (key: string, text: string | undefined) => void } };

	interface FakePi {
		handlers: Map<string, ((event: unknown, ctx: unknown) => unknown)[]>;
		commandDefs: Map<string, { handler: (args: string, ctx: unknown) => unknown }>;
	}

	function boot(): FakePi {
		const pi: FakePi = { handlers: new Map(), commandDefs: new Map() };
		const fake = pi as unknown as {
			on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => () => void;
			registerTool: (def: unknown) => void;
			registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => unknown }) => void;
		};
		fake.on = (event, handler) => {
			const list = pi.handlers.get(event) ?? [];
			list.push(handler);
			pi.handlers.set(event, list);
			return () => undefined;
		};
		fake.registerTool = () => undefined;
		fake.registerCommand = (name, def) => pi.commandDefs.set(name, def);
		contextEngineExtension(pi as unknown as ExtensionAPI);
		liveExtensions.push({ pi });
		return pi;
	}

	/** Sandboxed project: storage inside the temp dir, no watcher. */
	function sandbox(autoIndex: boolean): string {
		const dir = tempDir("pce-status-");
		const storage = path.join(dir, "storage").replaceAll("\\", "/");
		writeFiles(dir, {
			"src/a.ts": "export const alpha = 1;\n",
			".context-engine.yaml": ["indexer:", `  auto_index: ${autoIndex}`, "  watch: false", "storage:", `  path: ${storage}`, ""].join("\n"),
		});
		return dir;
	}

	function stubVec(text: string): number[] {
		const v = new Array<number>(8).fill(0);
		for (const token of text.toLowerCase().match(/[a-z0-9_]+/g) ?? []) v[token.length % 8]! += 1;
		const norm = Math.sqrt(v.reduce((acc, x) => acc + x * x, 0)) || 1;
		return v.map((x) => x / norm);
	}

	/** Embeddings without a model: the engine (no injected runtime here) talks to this stub. */
	async function withOllamaStub<T>(fn: () => Promise<T>): Promise<T> {
		const server = http.createServer((req, res) => {
			if (req.method === "GET" && req.url === "/api/tags") {
				res.end(JSON.stringify({ models: [{ name: "nomic-embed-text:latest" }] }));
				return;
			}
			if (req.method === "POST" && req.url === "/api/embed") {
				let body = "";
				req.on("data", (part) => (body += part));
				req.on("end", () => res.end(JSON.stringify({ embeddings: (JSON.parse(body) as { input: string[] }).input.map(stubVec) })));
				return;
			}
			res.statusCode = 404;
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as { port: number };
		setEnv("PCE_EMBED_BACKEND", "ollama");
		setEnv("PCE_OLLAMA_URL", `http://127.0.0.1:${port}`);
		setEnv("PCE_INDEX_WORKER", "0"); // deterministic: this thread, no dist needed
		try {
			return await fn();
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	}

	function statusRecorder(): { ctx: CommandCtx; calls: Array<[string, string | undefined]>; notices: string[] } {
		const calls: Array<[string, string | undefined]> = [];
		const notices: string[] = [];
		return {
			calls,
			notices,
			ctx: {
				cwd: "",
				hasUI: true,
				ui: {
					notify: (msg) => notices.push(msg),
					setStatus: (key, text) => calls.push([key, text]),
				},
			},
		};
	}

	it("/context-index shows live progress in the footer and clears it afterwards", async () => {
		const pi = boot();
		const dir = sandbox(false);
		const { ctx, calls, notices } = statusRecorder();
		ctx.cwd = dir;
		await withOllamaStub(async () => {
			await pi.handlers.get("session_start")?.[0]?.({}, ctx);
			await pi.commandDefs.get("context-index")!.handler("", ctx);
		});

		const status = calls.filter(([key]) => key === "context-index").map(([, text]) => text);
		// A status is set for the whole run and removed at the end…
		expect(status.at(-1)).toBeUndefined();
		expect(status.length).toBeGreaterThan(2);
		// …with batch progress rather than one static "Indexing…".
		expect(status.some((text) => text && /batch 1\/1, \d+\/\d+ files/.test(text))).toBe(true);
		// Nothing to warn about: the thread was switched off on purpose here.
		expect(notices.some((n) => /disabled|failed|older than/.test(n))).toBe(false);
		expect(notices.some((n) => /Indexed \d+ file\(s\)/.test(n))).toBe(true);
	});

	it("the background index announces a first build in the footer and clears it", async () => {
		const pi = boot();
		const dir = sandbox(true);
		const { ctx, calls } = statusRecorder();
		ctx.cwd = dir;
		await withOllamaStub(async () => {
			await pi.handlers.get("session_start")?.[0]?.({}, ctx);
			// The kick fires shortly after session start; wait for it to finish.
			const deadline = Date.now() + 8_000;
			while (Date.now() < deadline) {
				const texts = calls.filter(([key]) => key === "context-index").map(([, text]) => text);
				if (texts.length > 1 && texts.at(-1) === undefined) break;
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
		});

		const status = calls.filter(([key]) => key === "context-index").map(([, text]) => text);
		expect(status[0]).toMatch(/Building the index for/);
		expect(status.length).toBeGreaterThan(2);
		expect(status.at(-1)).toBeUndefined();
	});

	it("clears the footer status when the run fails", async () => {
		const pi = boot();
		const dir = sandbox(false);
		const { ctx, calls } = statusRecorder();
		ctx.cwd = dir;
		// No embedder reachable at all: the run must fail, not hang, and must
		// not leave a stale "Indexing…" line behind.
		setEnv("PCE_EMBED_BACKEND", "ollama");
		setEnv("PCE_OLLAMA_URL", "http://127.0.0.1:1");
		setEnv("PCE_INDEX_WORKER", "0");
		await pi.handlers.get("session_start")?.[0]?.({}, ctx);
		await Promise.resolve(pi.commandDefs.get("context-index")!.handler("", ctx)).catch(() => undefined);

		const status = calls.filter(([key]) => key === "context-index").map(([, text]) => text);
		expect(status[0]).toBeTruthy();
		expect(status.at(-1)).toBeUndefined();
	});
});
