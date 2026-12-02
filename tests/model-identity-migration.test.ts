/**
 * Issue #53: embedding MODEL identity in the manifest.
 *
 * Regression for the same-dim model-swap bug: all-MiniLM-L6-v2, gte-small
 * and bge-small-en-v1.5 are all 384-dim, so a model swap between them used
 * to leave the previous model's vectors in vectors.db for every unchanged
 * file (content hash matches → file skipped) while EmbeddingCache, salted
 * by backend:model, correctly missed. A mixed-model index with silently
 * degraded retrieval. The fix persists the model id in the manifest and
 * forces a full reindex when it changes — the same code path as the
 * dimension migration.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ContextEngine } from "../src/engine.js";
import { Embedder } from "../src/indexer/embedder.js";
import { defaultConfig, type Config } from "../src/config.js";
import { LocalBackend } from "../src/storage/local-backend.js";
import { computeProjectProfile } from "../src/indexer/model-resolver.js";
import { projectStorageDir } from "../src/utils.js";
import { makeFakeEmbedder, makeTempDir, rmrf, writeFiles, FakeEmbeddingBackend } from "./helpers.js";

const dirs: string[] = [];
const engines: ContextEngine[] = [];

afterAll(async () => {
	await Promise.all(engines.map((e) => e.shutdown().catch(() => undefined)));
	for (const d of dirs.splice(0)) rmrf(d);
});

const FILES = {
	"src/a.ts": "export function alphaOne(x: number): number {\n  return x + 1;\n}\n",
	"src/b.ts": "export function betaTwo(x: number): number {\n  return x + 2;\n}\n",
	"src/c.ts": "export function gammaThree(x: number): number {\n  return x + 3;\n}\n",
};

const DOCS = {
	"docs/a.md": "# Alpha\n\nAlpha is the first letter.\n",
	"docs/b.md": "# Beta\n\nBeta is the second letter.\n",
	"docs/c.md": "# Gamma\n\nGamma is the third letter.\n",
};

function fakeEmbedder(modelName: string, dim = 32): Embedder {
	return new Embedder(new FakeEmbeddingBackend(dim, modelName));
}

/** Same-dim pair: only the model identity differs (the bug's exact shape). */
const MODEL_A = "org/model-a-384";
const MODEL_B = "org/model-b-384";

interface Setup {
	projectDir: string;
	storageRoot: string;
	config: Config;
	manifestPath: () => string;
}

function setup(files: Record<string, string> = FILES): Setup {
	const projectDir = makeTempDir("pce-m53-");
	dirs.push(projectDir);
	writeFiles(projectDir, files);
	const storageRoot = makeTempDir("pce-m53store-");
	dirs.push(storageRoot);
	const config: Config = { ...defaultConfig(), storagePath: storageRoot };
	return { projectDir, storageRoot, config, manifestPath: () => path.join(projectStorageDir(storageRoot, projectDir), "manifest.json") };
}

function makeEngine(s: Setup, embedder: Embedder): ContextEngine {
	const backend = new LocalBackend(s.storageRoot);
	const engine = new ContextEngine({ projectDir: s.projectDir, config: s.config, runtime: { backend, embedder } });
	engines.push(engine);
	return engine;
}

function readManifest(s: Setup): Record<string, unknown> {
	return JSON.parse(fs.readFileSync(s.manifestPath(), "utf-8")) as Record<string, unknown>;
}

describe("issue #53: same-dim model swap forces a full reindex", () => {
	it("re-indexes everything when ONLY the model identity changes (dims equal)", async () => {
		const s = setup();
		const engine1 = makeEngine(s, fakeEmbedder(MODEL_A));
		const first = await engine1.reindex({ full: true });
		expect(first.indexed).toBe(3);
		await engine1.shutdown();

		// Same files, unchanged content, SAME dimension, DIFFERENT model: the
		// second run must not skip everything as "unchanged" — the stored
		// vectors live in the wrong model space.
		const engine2 = makeEngine(s, fakeEmbedder(MODEL_B));
		const second = await engine2.reindex({});
		expect(second.errors).toHaveLength(0);
		expect(second.indexed).toBe(3); // full reindex, not 0
		await engine2.shutdown();

		// The manifest now records the new model, so a third run is incremental.
		const engine3 = makeEngine(s, fakeEmbedder(MODEL_B));
		const third = await engine3.reindex({});
		expect(third.indexed).toBe(0);
	});

	it("persisted model identity makes the run observable", async () => {
		const s = setup();
		const engine = makeEngine(s, fakeEmbedder(MODEL_A));
		await engine.reindex({ full: true });
		const manifest = readManifest(s);
		expect(manifest.embedding_model).toBe(MODEL_A);
		expect(manifest.embedding_dim).toBe(32);
	});

	it("a legacy manifest (no embedding_model) reads as the local default", async () => {
		const s = setup();
		// First run under the legacy default model (MiniLM, 64-dim fake).
		const engine1 = makeEngine(s, fakeEmbedder("Xenova/all-MiniLM-L6-v2", 64));
		await engine1.reindex({ full: true });
		await engine1.shutdown();

		// Strip model identity exactly like a 0.13.3 manifest: no
		// embedding_model, no file_models, no embedding_profile.
		const manifestPath = s.manifestPath();
		const raw = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as Record<string, unknown>;
		delete raw.embedding_model;
		delete raw.file_models;
		delete raw.embedding_profile;
		fs.writeFileSync(manifestPath, JSON.stringify(raw));

		// Same legacy model: no migration, nothing re-indexed.
		const engine2 = makeEngine(s, fakeEmbedder("Xenova/all-MiniLM-L6-v2", 64));
		const same = await engine2.reindex({});
		expect(same.indexed).toBe(0);
		await engine2.shutdown();

		// Different model: the legacy null must resolve to the legacy default
		// (MiniLM), differ from the new model, and force the reindex.
		const engine3 = makeEngine(s, fakeEmbedder(MODEL_B, 64));
		const swapped = await engine3.reindex({});
		expect(swapped.indexed).toBe(3);
	});
});

describe("issue #53: project profile persists and drives auto", () => {
	it("a .ts-only tree records a code profile; a .md-only tree a prose profile", async () => {
		for (const [files, kind] of [
			[FILES, "code"],
			[DOCS, "prose"],
		] as const) {
			const s = setup(files);
			const engine = makeEngine(s, makeFakeEmbedder());
			await engine.reindex({ full: true });
			const profile = readManifest(s).embedding_profile as Record<string, unknown>;
			expect(profile.kind, `${kind} tree`).toBe(kind);
			if (kind === "code") expect(profile.codeFiles).toBe(3);
			else expect(profile.proseFiles).toBe(3);
		}
	});

	it("per-file model identity is recorded alongside the content hash", async () => {
		const s = setup();
		const engine = makeEngine(s, fakeEmbedder(MODEL_A));
		await engine.reindex({ full: true });
		const fileModels = readManifest(s).file_models as Record<string, string>;
		expect(fileModels).toEqual({
			"src/a.ts": MODEL_A,
			"src/b.ts": MODEL_A,
			"src/c.ts": MODEL_A,
		});
	});

	it("the query side resolves the same model the index would pick (engine ↔ pipeline agreement)", async () => {
		// Pipeline side: index a .ts-only tree (with an injected fake embedder,
		// so no network), which persists the code profile in the manifest.
		const s = setup(FILES);
		const engine = makeEngine(s, makeFakeEmbedder());
		await engine.reindex({ full: true });

		// Query side: a second engine WITHOUT an injected embedder resolves
		// purely (manifest profile + the same resolveLocalModel the pipeline
		// uses). No backend init, no download — resolution only.
		const queryEngine = new ContextEngine({ projectDir: s.projectDir, config: s.config });
		engines.push(queryEngine);
		const resolved = await queryEngine.resolveEmbeddingModel();
		expect(resolved.model).toBe(s.config.embeddingCodeModel);
		expect(resolved.reason).toBe("code");
		expect(resolved.codeRatio).toBe(1);
	});

	it("a fresh project (no manifest) resolves from a live walk, matching the pipeline's own profile", async () => {
		const s = setup(FILES);
		const queryEngine = new ContextEngine({ projectDir: s.projectDir, config: s.config });
		engines.push(queryEngine);
		const resolved = await queryEngine.resolveEmbeddingModel();
		// The pipeline computes the profile from the same walk:
		expect(resolved.reason).toBe("code");
		const pipelineProfile = computeProjectProfile(Object.keys(FILES), s.config.embeddingCodeRatio);
		expect(pipelineProfile.kind).toBe("code");
		expect(resolved.model).toBe(s.config.embeddingCodeModel);
	});
});

describe("issue #53: targeted runs stay consistent on a model change", () => {
	it("wipes sibling rows when a targeted run migrates the model (no mixed index)", async () => {
		const s = setup();
		const engine1 = makeEngine(s, fakeEmbedder(MODEL_A));
		await engine1.reindex({ full: true });
		await engine1.shutdown();
		const backend1 = new LocalBackend(s.storageRoot);
		expect(backend1.fileChunkCounts()["src/b.ts"]).toBeGreaterThan(0);
		expect(backend1.fileChunkCounts()["src/c.ts"]).toBeGreaterThan(0);
		backend1.close();

		// A watcher-style targeted run (one file) after the model changed:
		// clearEntries alone would leave b.ts/c.ts's old-model vectors
		// searchable. The gate wipes them; a.ts re-indexes at the new model.
		const engine2 = makeEngine(s, fakeEmbedder(MODEL_B));
		const out = await engine2.reindex({ targetPath: "src/a.ts" });
		expect(out.errors).toHaveLength(0);
		expect(out.indexed).toBe(1);
		await engine2.shutdown();

		const backend2 = new LocalBackend(s.storageRoot);
		const counts = backend2.fileChunkCounts();
		expect(counts["src/a.ts"]).toBeGreaterThan(0); // re-indexed, new model
		expect(counts["src/b.ts"]).toBeUndefined(); // wiped, not left stale
		expect(counts["src/c.ts"]).toBeUndefined();
		backend2.close();

		// And a full run brings the siblings back at the new model (a.ts is
		// unchanged since the targeted run re-indexed it, so 2 of 3 re-index).
		const engine3 = makeEngine(s, fakeEmbedder(MODEL_B));
		const full = await engine3.reindex({});
		expect(full.errors).toHaveLength(0);
		expect(full.indexed).toBe(2);
		const backend3 = new LocalBackend(s.storageRoot);
		const counts3 = backend3.fileChunkCounts();
		for (const rel of Object.keys(FILES)) expect(counts3[rel]).toBeGreaterThan(0);
		backend3.close();
	});
});
