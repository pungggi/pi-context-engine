/**
 * Messages between pi's main thread and the index worker (worker.ts /
 * offload.ts). Shared by both sides, so it must stay free of anything that
 * only one of them can load (node:worker_threads, sqlite, transformers).
 */
import type { Config } from "../config.js";
import type { IndexResult } from "./pipeline.js";
import { AutomaticIndexFileLimitError } from "./pipeline.js";

/** Options that cross the thread boundary. Callbacks stay on the main thread. */
export interface IndexWorkerOptions {
	full?: boolean;
	targetPath?: string | null;
	maxAutoFiles?: number;
	automatic?: boolean;
}

export interface IndexWorkerRequest {
	config: Config;
	projectDir: string;
	options: IndexWorkerOptions;
}

export type IndexWorkerMessage =
	| { type: "started" }
	| { type: "log"; message: string }
	| { type: "phase"; message: string }
	| { type: "progress"; current: number; total: number }
	| { type: "done"; result: IndexResult }
	| { type: "error"; error: SerializedError };

export interface SerializedError {
	name: string;
	message: string;
	stack?: string;
	/** Payload of AutomaticIndexFileLimitError, which callers match with instanceof. */
	limit?: number;
	observedFiles?: number;
}

export function serializeError(err: unknown): SerializedError {
	if (err instanceof AutomaticIndexFileLimitError) {
		return { name: err.name, message: err.message, stack: err.stack, limit: err.limit, observedFiles: err.observedFiles };
	}
	const message = err instanceof Error ? err.message : String(err);
	const name = err instanceof Error ? err.name : typeof err;
	return { name, message, stack: err instanceof Error ? err.stack : undefined };
}

/** Rebuild an error the calling code can match with `instanceof`. */
export function deserializeError(serialized: SerializedError): Error {
	if (serialized.name === "AutomaticIndexFileLimitError" && typeof serialized.limit === "number") {
		return new AutomaticIndexFileLimitError(serialized.limit, serialized.observedFiles ?? serialized.limit + 1);
	}
	const err = new Error(serialized.message);
	err.name = serialized.name;
	if (serialized.stack) err.stack = serialized.stack;
	return err;
}
