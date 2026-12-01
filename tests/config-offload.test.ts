// Config surface of the off-thread indexing work (2026-12-01):
// `indexer.offload`, `indexer.embed_threads`, and the thread cap actually
// reaching the transformers.js pipeline options.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { defaultConfig, defaultEmbedThreads, loadConfig } from "../src/config.js";
import { LocalBackend, resolveEmbedThreads, type TransformersLoader } from "../src/indexer/embedder.js";
import { makeTempDir, rmrf } from "./helpers.js";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmrf(d);
	delete process.env.PCE_EMBED_THREADS;
});

describe("config: indexer.offload / indexer.embed_threads", () => {
	it("defaults to off-thread indexing and a small thread pool", () => {
		const config = defaultConfig();
		expect(config.indexerOffload).toBe(true);
		// Small and positive: every physical core is the library default the
		// cap exists to avoid; zero is the explicit opt-out, not the default.
		expect(config.indexerEmbedThreads).toBe(defaultEmbedThreads());
		expect(config.indexerEmbedThreads).toBeGreaterThanOrEqual(1);
		expect(config.indexerEmbedThreads).toBeLessThanOrEqual(4);
	});

	it("maps the yaml keys from the global and the project file", () => {
		const globalPath = path.join(makeTempDir("pce-cfg-"), "config.yaml");
		const projectDir = makeTempDir("pce-cfg-proj-");
		dirs.push(path.dirname(globalPath), projectDir);
		fs.writeFileSync(globalPath, "indexer:\n  offload: false\n  embed_threads: 2\n");
		const config = loadConfig(globalPath, path.join(projectDir, ".context-engine.yaml"));
		expect(config.indexerOffload).toBe(false);
		expect(config.indexerEmbedThreads).toBe(2);

		// Project wins over global; 0 restores the library default.
		fs.writeFileSync(path.join(projectDir, ".context-engine.yaml"), "indexer:\n  embed_threads: 0\n");
		const merged = loadConfig(globalPath, path.join(projectDir, ".context-engine.yaml"));
		expect(merged.indexerEmbedThreads).toBe(0);
		expect(merged.indexerOffload).toBe(false);
	});

	it("rejects values that would silently disable or distort the settings", () => {
		const globalPath = path.join(makeTempDir("pce-cfg-"), "config.yaml");
		dirs.push(path.dirname(globalPath));
		fs.writeFileSync(globalPath, "indexer:\n  embed_threads: -1\n");
		expect(() => loadConfig(globalPath)).toThrow(/non-negative integer/);
		fs.writeFileSync(globalPath, "indexer:\n  offload: \"no\"\n");
		expect(() => loadConfig(globalPath)).toThrow(/true or false/);
	});

	it("caps ONNX intra-op threads through the transformers.js session options", async () => {
		const seen: Record<string, unknown>[] = [];
		const loader: TransformersLoader = async () => ({
			pipeline: async (_task: string, _model: string, options?: Record<string, unknown>) => {
				seen.push(options ?? {});
				return async (inputs: string | string[]) => {
					const count = Array.isArray(inputs) ? inputs.length : 1;
					return { data: new Float32Array(count * 3), dims: [count, 3] };
				};
			},
			env: {},
		});

		await new LocalBackend("m", loader, 4).init();
		await new LocalBackend("m", loader, 0).init();

		expect(seen[0]).toMatchObject({ pooling: "mean", normalize: true, session_options: { intraOpNumThreads: 4 } });
		// 0 = leave the library default alone: no session options at all.
		expect(seen[1]).toMatchObject({ pooling: "mean", normalize: true });
		expect("session_options" in seen[1]!).toBe(false);
	});

	it("resolves the effective thread count from config unless the env var overrides it", () => {
		delete process.env.PCE_EMBED_THREADS;
		expect(resolveEmbedThreads(3)).toBe(3);
		expect(resolveEmbedThreads(0)).toBe(0);
		process.env.PCE_EMBED_THREADS = "1";
		expect(resolveEmbedThreads(3)).toBe(1);
	});
});
