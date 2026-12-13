// Issue #60: `/context-index --reset` right after a session started, while an
// index run is still in flight.
//
// pi replaces the engine on every `session_start`, and `session_shutdown` does
// not wait for a running index, so a background run routinely outlives its
// session. The in-flight state used to be ONE boolean for every session, with
// two consequences:
//   - the previous session's leftover run made the new session's reset refuse
//     with "indexing is in progress", although it was writing another
//     project's index;
//   - the refusal returned BEFORE cancelling the startup kick, which then
//     rebuilt the index two seconds after the user asked for its deletion.
//
// Both runs here are held inside an Ollama stub, so "in flight" is a fact the
// test observes (the pipeline's lock file) rather than a timing guess.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import contextEngineExtension from "../src/extension.js";
import { makeTempDir, rmrf, writeFiles } from "./helpers.js";

/** extension.ts AUTO_INDEX_DELAY_MS: the startup kick the reset must cancel. */
const AUTO_INDEX_DELAY_MS = 2000;

/**
 * Whether a file with that name exists anywhere under `storageRoot`. The
 * engine puts each project in its own `<root>/<slug>` directory, so a flat
 * existsSync on the root would never see the lock or the manifest.
 */
function hasFile(storageRoot: string, name: string): boolean {
	if (!fs.existsSync(storageRoot)) return false;
	return fs
		.readdirSync(storageRoot, { recursive: true })
		.some((entry) => path.basename(String(entry)) === name);
}

/** True while an index run holds the pipeline's cross-process lock file. */
const indexRunInFlight = (storageRoot: string): boolean => hasFile(storageRoot, "index.lock");

const dirs: string[] = [];
/** Extensions booted by a test, so afterEach can run their session_shutdown. */
const liveExtensions: Array<{ pi: FakePi }> = [];

const savedEnv: Record<string, string | undefined> = {};
function setEnv(name: string, value: string | undefined): void {
	if (!(name in savedEnv)) savedEnv[name] = process.env[name];
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until `probe` holds: timing assertions ride on observed state, never on fixed sleeps alone. */
async function waitUntil(probe: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!probe()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await sleep(20);
	}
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

interface CommandCtx {
	cwd: string;
	hasUI: boolean;
	ui: { notify: (msg: string, level: string) => void };
}

interface FakePi {
	handlers: Map<string, ((event: unknown, ctx: unknown) => unknown)[]>;
	commandDefs: Map<string, { handler: (args: string[], ctx: unknown) => unknown }>;
}

function boot(): FakePi {
	const pi: FakePi = { handlers: new Map(), commandDefs: new Map() };
	const fake = pi as unknown as {
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => () => undefined;
		registerTool: (def: unknown) => void;
		registerCommand: (name: string, def: { handler: (args: string[], ctx: unknown) => unknown }) => void;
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

async function emit(pi: FakePi, event: string, ctx: CommandCtx): Promise<void> {
	for (const handler of pi.handlers.get(event) ?? []) await handler({}, ctx);
}

/** Sandboxed project: the storage ROOT inside the temp dir, its own startup kick and watcher setting. */
function sandbox(tag: string, watch: boolean): { dir: string; storage: string } {
	const dir = makeTempDir(`pce-reset-session-${tag}-`);
	dirs.push(dir);
	const storage = path.join(dir, "storage").replaceAll("\\", "/");
	writeFiles(dir, {
		"src/a.ts": "export const alpha = 1;\n",
		".context-engine.yaml": [
			"indexer:",
			"  auto_index: true",
			`  watch: ${watch}`,
			"storage:",
			`  path: ${storage}`,
			"",
		].join("\n"),
	});
	return { dir, storage };
}

function recorder(dir: string): { ctx: CommandCtx; notices: string[] } {
	const notices: string[] = [];
	return {
		notices,
		ctx: { cwd: dir, hasUI: true, ui: { notify: (msg) => notices.push(msg) } },
	};
}

function stubVec(text: string): number[] {
	const v = new Array<number>(8).fill(0);
	for (const token of text.toLowerCase().match(/[a-z0-9_]+/g) ?? []) v[token.length % 8]! += 1;
	const norm = Math.sqrt(v.reduce((acc, x) => acc + x * x, 0)) || 1;
	return v.map((x) => x / norm);
}

interface HeldEmbedder {
	/** Requests held so far. Exactly one means the run under test reached its embedding and is parked there. */
	heldRequests: () => number;
	/** Lets the held request through, with an error: the run must FAIL, not finish on a retired engine. */
	release: () => void;
}

/**
 * Ollama stub that answers everything except the FIRST content embedding,
 * which is held until `release()`. That request belongs to the index run
 * under test (the run embeds a `_` probe first, then its chunks).
 *
 * Only the first one is held, on purpose. The pipeline keeps one embedding
 * in flight, so the run is parked behind that request and sends no second
 * batch before it returns. Every later request must pass at once:
 * `session_shutdown` embeds the session rollup and must never wait on the
 * held run.
 */
async function withHeldEmbedder<T>(fn: (stub: HeldEmbedder) => Promise<T>): Promise<T> {
	let held = 0;
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const server = http.createServer((req, res) => {
		if (req.method === "GET" && req.url === "/api/tags") {
			res.end(JSON.stringify({ models: [{ name: "nomic-embed-text:latest" }] }));
			return;
		}
		if (req.method === "POST" && req.url === "/api/embed") {
			let body = "";
			req.on("data", (part) => (body += part));
			req.on("end", () => {
				const input = (JSON.parse(body) as { input: string[] }).input;
				if (held === 0 && !(input.length === 1 && input[0] === "_")) {
					held++;
					void gate.then(() => {
						res.statusCode = 503;
						res.end("held request released with an error");
					});
					return;
				}
				res.end(JSON.stringify({ embeddings: input.map(stubVec) }));
			});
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
		return await fn({ release, heldRequests: () => held });
	} finally {
		release(); // never leave a request pending behind a failed assertion
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

/** Notices that would only exist if an index was (re)built. */
const buildNotices = (notices: string[]): string[] =>
	notices.filter((n) => /building the first index|Context index updated|no files to index/.test(n));

describe("/context-index --reset while an index run is in flight", () => {
	it("is not refused by the PREVIOUS session's running index, and cancels the new session's startup kick", async () => {
		const pi = boot();
		const a = sandbox("a", false);
		const b = sandbox("b", false);
		const sessionA = recorder(a.dir);
		const sessionB = recorder(b.dir);

		await withHeldEmbedder(async (stub) => {
			await emit(pi, "session_start", sessionA.ctx);
			// Project A's first build: started (it holds the pipeline lock) and
			// held at its first content embedding.
			await waitUntil(() => indexRunInFlight(a.storage), "project A's index run to start");
			// Prove the run is parked, not merely started: one that failed before its
			// first embedding would release the lock and void everything that follows.
			await waitUntil(() => stub.heldRequests() === 1, "project A's run to be held at its embedding");
			expect(sessionA.notices.some((n) => n.includes("building the first index"))).toBe(true);

			// The session ends while the run is still going.
			await emit(pi, "session_shutdown", sessionA.ctx);
			expect(indexRunInFlight(a.storage)).toBe(true);

			// A new session on another project arms its own startup kick.
			await emit(pi, "session_start", sessionB.ctx);
			await pi.commandDefs.get("context-index")!.handler(["--reset"], sessionB.ctx);

			// Another project's leftover run is none of this reset's business.
			expect(sessionB.notices.filter((n) => /indexing is in progress/.test(n))).toEqual([]);
			expect(sessionB.notices.some((n) => n.includes("Index deleted"))).toBe(true);

			// Let the leftover run settle, then outlive the startup delay: the
			// kick the reset cancelled must not rebuild the deleted index.
			stub.release();
			await waitUntil(() => !indexRunInFlight(a.storage), "project A's run to settle");
			await sleep(AUTO_INDEX_DELAY_MS + 600);
			expect(buildNotices(sessionB.notices)).toEqual([]);
			expect(hasFile(b.storage, "manifest.json")).toBe(false);
		});
	});

	it("is refused by THIS session's running index, but still cancels the startup kick", async () => {
		const pi = boot();
		const p = sandbox("same", true);
		const session = recorder(p.dir);

		await withHeldEmbedder(async (stub) => {
			await emit(pi, "session_start", session.ctx);
			// An edit inside the startup window: the watcher's kick starts a run
			// (1.5 s debounce) before the session-start timer fires (2 s).
			writeFiles(p.dir, { "src/b.ts": "export const beta = 2;\n" });
			await waitUntil(() => indexRunInFlight(p.storage), "the watcher run to start");

			await pi.commandDefs.get("context-index")!.handler(["--reset"], session.ctx);
			// Correct refusal: deleting the stores under a run that writes THIS index.
			expect(session.notices.some((n) => /indexing is in progress/.test(n))).toBe(true);

			// The reset had to be sent inside the 2 s startup window, so the run is
			// only proven parked now: it must have reached its held embedding.
			await waitUntil(() => stub.heldRequests() === 1, "the watcher run to be held at its embedding");
			stub.release();
			await waitUntil(() => !indexRunInFlight(p.storage), "the watcher run to settle");
			await sleep(AUTO_INDEX_DELAY_MS + 600);
			// The refusal must not leave the startup kick armed behind it. (The
			// manifest is no evidence either way: the failed run itself wrote one.)
			expect(buildNotices(session.notices)).toEqual([]);
		});
	});
});
