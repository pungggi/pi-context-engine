/**
 * Index worker entry: the whole indexing pipeline on its own thread, so pi's
 * UI never waits for it.
 *
 * Why a thread and not more cooperative yields: the local ONNX embedder and
 * tree-sitter run synchronously, and sqlite ingest is one transaction per
 * batch. Sprinkling `setImmediate` between them bounded each stall but left
 * the loop starved for the whole run — measured on a 10k-file repo, the main
 * thread was blocked 95 % of the time, with single stalls up to 22 s. On a
 * separate thread none of that reaches the UI, whatever the corpus looks like.
 *
 * This file is loaded from the COMPILED package (`dist/indexer/worker.js`):
 * pi runs the extension's TypeScript through jiti, which a Worker cannot
 * import. offload.ts locates it and falls back to the calling thread when it
 * is missing or older than the sources.
 */
import { parentPort } from "node:worker_threads";
import { indexStorageBase, runIndexing } from "./pipeline.js";
import { LocalBackend } from "../storage/local-backend.js";
import { serializeError, type IndexWorkerMessage, type IndexWorkerRequest } from "./worker-protocol.js";

function post(message: IndexWorkerMessage): void {
	parentPort?.postMessage(message);
}

async function serve(request: IndexWorkerRequest): Promise<void> {
	post({ type: "started" });
	try {
		const result = await runIndexing(request.config, request.projectDir, {
			...request.options,
			callbacks: {
				log: (message) => post({ type: "log", message }),
				phase: (message) => post({ type: "phase", message }),
				progress: (current, total) => post({ type: "progress", current, total }),
			},
		});
		// End-of-run work the engine does on its own thread for in-process runs.
		// runIndexing closed the backend it built, so open one for these two.
		const backend = new LocalBackend(indexStorageBase(request.config, request.projectDir));
		try {
			backend.recomputePriors();
			backend.checkpointWals();
		} finally {
			backend.close();
		}
		post({ type: "done", result });
	} catch (err) {
		post({ type: "error", error: serializeError(err) });
	}
}

parentPort?.on("message", (request: IndexWorkerRequest) => {
	void serve(request);
});
