/**
 * Main-thread side of the index worker: locate the compiled entry, run one
 * indexing pass on that thread and relay its progress and result.
 *
 * Availability is decided per run, not at load:
 * - `PCE_INDEX_WORKER=0` disables the thread (escape hatch for an environment
 *   where Worker threads misbehave); any other non-empty value is used as the
 *   worker entry, bypassing the build checks (tests and manual smoke runs).
 * - Otherwise `dist/indexer/worker.js` of THIS package. It must match the
 *   sources it was built from: a stale build would run last week's pipeline
 *   against an index this build's main thread also reads. Freshness is a
 *   CONTENT comparison against `dist/build-stamp.json` when the build wrote
 *   one (see build-stamp.ts for why mtimes cannot decide this in an installed
 *   package); builds without a stamp fall back to the mtime rule.
 * - A worker that fails to START (cannot load, native module missing in a
 *   worker) falls back to the calling thread and says so once via
 *   `onFallback`. A failure after it started is a real indexing error and is
 *   thrown, exactly like an in-process run would.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { Config } from "../config.js";
import { indexStorageBase, runIndexing, type IndexCallbacks, type IndexResult } from "./pipeline.js";
import { BUILD_STAMP_FILE, readBuildStamp, sourceTreeHash } from "./build-stamp.js";
import { deserializeError, type IndexWorkerMessage, type IndexWorkerOptions, type IndexWorkerRequest } from "./worker-protocol.js";

export type OffloadMode = "worker" | "in-process";

export interface OffloadOutcome {
	result: IndexResult;
	mode: OffloadMode;
}

export interface OffloadHooks {
	/** The thread could not be used; this run (and later ones) index in-process. */
	onFallback?: (reason: string) => void;
	/** Called with the live Worker right after spawn (observability, tests). */
	onWorker?: (worker: Worker) => void;
}

export interface ResolvedWorker {
	url: URL | null;
	/** Why `url` is null, phrased for a user notification. */
	reason: string | null;
	/** Off by explicit choice (`PCE_INDEX_WORKER=0`): not a failure, nothing to report. */
	disabled?: boolean;
}

const RESOLVE_TTL_MS = 30_000;
const resolved = new Map<string, ResolvedWorker & { at: number }>();

function newestSourceMtime(dir: string): number {
	let newest = 0;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) newest = Math.max(newest, newestSourceMtime(full));
		else if (entry.isFile() && entry.name.endsWith(".ts")) newest = Math.max(newest, fs.statSync(full).mtimeMs);
	}
	return newest;
}

function resolveNow(moduleUrl: string): ResolvedWorker {
	const override = process.env.PCE_INDEX_WORKER?.trim();
	if (override === "0") return { url: null, reason: "disabled by PCE_INDEX_WORKER=0", disabled: true };
	if (override) {
		const explicit = override.startsWith("file:") ? fileURLToPath(override) : path.resolve(override);
		return fs.existsSync(explicit)
			? { url: pathToFileURL(explicit), reason: null }
			: { url: null, reason: `PCE_INDEX_WORKER points at a missing file (${override})` };
	}

	// src/indexer/offload.ts (pi loads the package through jiti) → the compiled
	// worker sits in dist/indexer/; dist/indexer/offload.js (the CLI) → next door.
	const here = path.dirname(fileURLToPath(moduleUrl));
	const nextDoor = path.join(here, "worker.js");
	const compiled = path.resolve(here, "..", "..", "dist", "indexer", "worker.js");
	const workerFile = fs.existsSync(nextDoor) ? nextDoor : compiled;
	if (!fs.existsSync(workerFile)) {
		return { url: null, reason: "no compiled index worker — run `npm run build` in the package (npm installs ship one)" };
	}
	const sourceDir = path.resolve(here, "..", "..", "src");
	const stale = (): ResolvedWorker => ({
		url: null,
		reason: "the compiled index worker is older than the sources — run `npm run build` in the package",
	});

	// Preferred: the build stamped dist/ with a hash of src/. mtimes are meaningless
	// in an installed package (npm sets them at extraction, dist/ before src/).
	const stamp = readBuildStamp(path.join(path.dirname(workerFile), "..", BUILD_STAMP_FILE));
	if (stamp) {
		const current = sourceTreeHash(sourceDir);
		return current === null || current === stamp.srcHash ? { url: pathToFileURL(workerFile), reason: null } : stale();
	}

	// No stamp (built with a bare tsc, or before the stamp existed): mtime rule.
	if (fs.existsSync(sourceDir) && newestSourceMtime(sourceDir) > fs.statSync(workerFile).mtimeMs) return stale();
	return { url: pathToFileURL(workerFile), reason: null };
}

/** Where the compiled index worker is, or why it cannot be used. Cached briefly. */
export function resolveIndexWorker(moduleUrl: string = import.meta.url): ResolvedWorker {
	// An env override is consulted every time: it is free, and it is the knob
	// a user may flip between two runs in one session (tests certainly do).
	if (process.env.PCE_INDEX_WORKER?.trim()) return resolveNow(moduleUrl);
	const now = Date.now();
	const cached = resolved.get(moduleUrl);
	if (cached && now - cached.at < RESOLVE_TTL_MS) return cached;
	const fresh = { ...resolveNow(moduleUrl), at: now };
	resolved.set(moduleUrl, fresh);
	return fresh;
}

/** Forget the cached lookup (tests, or right after a build). */
export function resetIndexWorkerCache(): void {
	resolved.clear();
}

// One worker run per storage dir at a time, mirroring the pipeline's own lock:
// watcher kicks and a manual run must queue, not race each other to the files.
const active = new Map<string, Promise<unknown>>();

export interface OffloadOptions extends IndexWorkerOptions {
	callbacks?: IndexCallbacks;
}

/**
 * Run one indexing pass on the worker thread, or on the calling thread when
 * no usable worker exists. Never rejects for an unavailable worker — only for
 * errors the pipeline itself reported.
 */
export async function runIndexingOffloaded(
	config: Config,
	projectDir: string,
	options: OffloadOptions,
	hooks: OffloadHooks = {},
): Promise<OffloadOutcome> {
	const storageBase = indexStorageBase(config, projectDir);
	const previous = active.get(storageBase) ?? Promise.resolve();
	const current = previous.then(() => runOnce(config, projectDir, options, hooks));
	active.set(storageBase, current.catch(() => undefined));
	return current;
}

async function runOnce(
	config: Config,
	projectDir: string,
	options: OffloadOptions,
	hooks: OffloadHooks,
): Promise<OffloadOutcome> {
	const { url, reason, disabled } = resolveIndexWorker();
	if (!url) {
		if (!disabled) hooks.onFallback?.(reason ?? "index worker unavailable");
		return runInProcess(config, projectDir, options);
	}

	return new Promise<OffloadOutcome>((resolve, reject) => {
		let started = false;
		let settled = false;
		let worker: Worker;
		try {
			worker = new Worker(url);
		} catch (err) {
			hooks.onFallback?.(`the index worker could not be started (${err instanceof Error ? err.message : String(err)}) — indexing on the pi thread`);
			runInProcess(config, projectDir, options).then(resolve, reject);
			return;
		}
		// The run must not keep pi alive on exit: when the session ends, the
		// process may go and take a half-finished index with it. The lock file
		// carries this pid, so the next session recognises it as stale.
		worker.unref();
		hooks.onWorker?.(worker);

		const finish = (settle: () => void): void => {
			if (settled) return;
			settled = true;
			void worker.terminate().catch(() => undefined);
			settle();
		};
		const fallBack = (why: string): void => {
			finish(() => {
				hooks.onFallback?.(why);
				runInProcess(config, projectDir, options).then(resolve, reject);
			});
		};

		worker.once("error", (err) => {
			if (started) finish(() => reject(err));
			else fallBack(`the index worker failed to start (${err.message.slice(0, 160)}) — indexing on the pi thread`);
		});
		worker.once("exit", (code) => {
			if (settled) return;
			if (started) {
				finish(() => reject(new Error(`index worker exited with code ${code} before finishing`)));
			} else {
				fallBack(`the index worker exited with code ${code} before starting — indexing on the pi thread`);
			}
		});
		worker.on("message", (message: IndexWorkerMessage) => {
			switch (message.type) {
				case "started":
					started = true;
					break;
				case "log":
					options.callbacks?.log?.(message.message);
					break;
				case "phase":
					options.callbacks?.phase?.(message.message);
					break;
				case "progress":
					options.callbacks?.progress?.(message.current, message.total);
					break;
				case "done":
					finish(() => resolve({ result: message.result, mode: "worker" }));
					break;
				case "error":
					finish(() => reject(deserializeError(message.error)));
					break;
			}
		});

		const request: IndexWorkerRequest = {
			config,
			projectDir,
			options: {
				full: options.full,
				targetPath: options.targetPath ?? null,
				maxAutoFiles: options.maxAutoFiles,
				automatic: options.automatic,
			},
		};
		worker.postMessage(request);
	});
}

async function runInProcess(config: Config, projectDir: string, options: OffloadOptions): Promise<OffloadOutcome> {
	const { callbacks, ...rest } = options;
	return { result: await runIndexing(config, projectDir, { ...rest, callbacks }), mode: "in-process" };
}
