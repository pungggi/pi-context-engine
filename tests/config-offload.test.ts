// Config surface of the off-thread indexing work (2026-12-01):
// `indexer.offload`, `indexer.embed_threads`, the thread cap actually
// reaching the transformers.js pipeline options, and where a project's
// values come from (global, root file, .pi/context-engine.yaml).
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { defaultConfig, defaultEmbedThreads, loadConfig, loadConfigForProject } from "../src/config.js";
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

describe("config: where a project's values come from", () => {
	function project(files: Record<string, string>): { dir: string; globalPath: string } {
		const dir = makeTempDir("pce-cfg-layers-");
		const globalPath = path.join(makeTempDir("pce-cfg-layers-global-"), "config.yaml");
		dirs.push(dir, path.dirname(globalPath));
		for (const [rel, content] of Object.entries(files)) {
			const full = path.join(dir, rel);
			fs.mkdirSync(path.dirname(full), { recursive: true });
			fs.writeFileSync(full, content);
		}
		return { dir, globalPath };
	}

	it("reads no project file at all as plain defaults", () => {
		const { dir, globalPath } = project({});
		const config = loadConfigForProject(dir, globalPath);
		expect(config).toEqual({ ...defaultConfig(), storagePath: config.storagePath });
		expect(loadConfig(globalPath).indexerEmbedThreads).toBe(defaultEmbedThreads());
	});

	it("layers global, then the root file, then .pi/context-engine.yaml, per key", () => {
		const { dir, globalPath } = project({
			".context-engine.yaml": "indexer:\n  embed_threads: 2\n  offload: false\n",
			".pi/context-engine.yaml": "indexer:\n  embed_threads: 12\n",
		});
		fs.writeFileSync(globalPath, "indexer:\n  embed_threads: 6\n  max_auto_files: 777\n");

		const config = loadConfigForProject(dir, globalPath);
		// .pi wins over the root file, the root file over global …
		expect(config.indexerEmbedThreads).toBe(12);
		// … while every other key keeps the value of the most specific file that set it.
		expect(config.indexerOffload).toBe(false);
		expect(config.indexerMaxAutoFiles).toBe(777);
		expect(config.indexerAutoIndex).toBe(true);

		// The root file alone still works, as before .pi/ existed.
		fs.rmSync(path.join(dir, ".pi"), { recursive: true, force: true });
		expect(loadConfigForProject(dir, globalPath).indexerEmbedThreads).toBe(2);
	});

	it("a broken .pi/context-engine.yaml fails loudly and names the file", () => {
		const { dir } = project({ ".pi/context-engine.yaml": "indexer: [unclosed\n" });
		expect(() => loadConfigForProject(dir)).toThrow(/failed to parse .*\.pi[\\/]context-engine\.yaml/);
	});
});
