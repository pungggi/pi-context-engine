import { describe, expect, it } from "vitest";
import { LocalBackend, type TransformersLoader } from "../src/indexer/embedder.js";

/** Fake transformers loader that records every text the pipeline received. */
function recordingLoader(dim = 3): { loader: TransformersLoader; seen: string[] } {
	const seen: string[] = [];
	return {
		seen,
		loader: async () => ({
			pipeline: async () =>
				async (inputs: string | string[]) => {
					if (typeof inputs === "string") seen.push(inputs);
					else seen.push(...inputs);
					const count = Array.isArray(inputs) ? inputs.length : 1;
					return { data: new Float32Array(count * dim), dims: [count, dim] };
				},
			env: {},
		}),
	};
}

function moduleNotFoundError(target = "@huggingface/transformers"): Error {
	// Node raises ERR_MODULE_NOT_FOUND for ESM dynamic imports and
	// MODULE_NOT_FOUND for CJS require; older runtimes only set the message.
	return Object.assign(new Error(`Cannot find module '${target}'`), { code: "ERR_MODULE_NOT_FOUND" });
}

function fakeTransformers(dim = 3): TransformersLoader {
	return async () => ({
		pipeline: async () => async (inputs: string | string[]) => {
			const count = Array.isArray(inputs) ? inputs.length : 1;
			return { data: new Float32Array(count * dim), dims: [count, dim] };
		},
		env: {},
	});
}

describe("LocalBackend missing transformers module", () => {
	it("replaces the bare module error with an actionable message", async () => {
		const backend = new LocalBackend("test-model", async () => {
			throw moduleNotFoundError();
		});
		await expect(backend.init()).rejects.toThrow(/@huggingface\/transformers is not installed/);
		await expect(backend.init()).rejects.toThrow(/PCE_EMBED_BACKEND=ollama/);
	});

	it("allows a retry after the module becomes available", async () => {
		let installed = false;
		const backend = new LocalBackend("test-model", async () => {
			if (!installed) throw moduleNotFoundError();
			return fakeTransformers(4)();
		});

		await expect(backend.init()).rejects.toThrow(/not installed/);
		installed = true;
		await backend.init();
		expect(backend.dimension).toBe(4);
	});

	it("passes unrelated load errors through unchanged", async () => {
		const backend = new LocalBackend("test-model", async () => {
			throw new Error("boom");
		});
		await expect(backend.init()).rejects.toThrow(/^boom$/);
	});

	it("detects package-level not-found without a code property", async () => {
		const backend = new LocalBackend("test-model", async () => {
			throw new Error("Cannot find package 'onnxruntime-node'");
		});
		await expect(backend.init()).rejects.toThrow(/not installed/);
	});
});

describe("issue #53: bge query instruction (queries only)", () => {
	it("prepends the instruction to QUERIES for bge-small-en-v1.5", async () => {
		const { loader, seen } = recordingLoader();
		const backend = new LocalBackend("Xenova/bge-small-en-v1.5", loader);
		await backend.embedQuery("What is a panda?");
		expect(seen).toEqual(["Represent this sentence for searching relevant passages: What is a panda?"]);
	});

	it("does NOT prepend the instruction to documents (embedTexts)", async () => {
		const { loader, seen } = recordingLoader();
		const backend = new LocalBackend("Xenova/bge-small-en-v1.5", loader);
		await backend.embedTexts(["The giant panda is a bear species.", "I love pandas."]);
		expect(seen).toEqual(["The giant panda is a bear species.", "I love pandas."]);
	});

	it("applies no prefix for MiniLM and jina-code, on either side", async () => {
		for (const model of ["Xenova/all-MiniLM-L6-v2", "michaelfeil/jina-embeddings-v2-base-code"]) {
			const { loader, seen } = recordingLoader();
			const backend = new LocalBackend(model, loader);
			await backend.embedQuery("find the auth function");
			await backend.embedTexts(["export function auth() {}"]);
			expect(seen, model).toEqual(["find the auth function", "export function auth() {}"]);
		}
	});
});
