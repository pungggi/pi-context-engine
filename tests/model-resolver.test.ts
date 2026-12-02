/**
 * Issue #53: project-aware local embedding model resolution.
 *
 * Unit-level: the profile is a pure function over paths, the resolver maps
 * config + profile to one model id, and the bge query instruction applies
 * to queries only. Integration behaviour (migration on model change, manifest
 * persistence) lives in model-identity-migration.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
	classifyRelPath,
	computeProjectProfile,
	resolveLocalModel,
	type ProjectProfile,
} from "../src/indexer/model-resolver.js";
import {
	BGE_QUERY_INSTRUCTION,
	DEFAULT_CODE_MODEL,
	DEFAULT_LOCAL_MODEL,
	DEFAULT_PROSE_MODEL,
	queryPrefixForModel,
} from "../src/indexer/embedder.js";
import { defaultConfig, loadConfig } from "../src/config.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function profileOf(paths: string[], threshold?: number): ProjectProfile {
	return computeProjectProfile(paths, threshold);
}

const TS_TREE = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"];
const MD_TREE = ["docs/a.md", "docs/b.md", "docs/c.md", "docs/d.md", "docs/e.md"];

describe("computeProjectProfile (pure, over relative paths)", () => {
	it("classifies a .ts-only tree as code", () => {
		const p = profileOf(TS_TREE);
		expect(p.kind).toBe("code");
		expect(p.codeFiles).toBe(5);
		expect(p.proseFiles).toBe(0);
		expect(p.codeRatio).toBe(1);
	});

	it("classifies an .md-only tree as prose", () => {
		const p = profileOf(MD_TREE);
		expect(p.kind).toBe("prose");
		expect(p.codeFiles).toBe(0);
		expect(p.proseFiles).toBe(5);
		expect(p.codeRatio).toBe(0);
	});

	it("16% code files is prose at the default 40% threshold", () => {
		// 4 code of 25 total files = 16%
		const paths = [...Array.from({ length: 4 }, (_, i) => `src/f${i}.ts`), ...MD_TREE.slice(0, 1), ...Array.from({ length: 20 }, (_, i) => `notes/n${i}.txt`)];
		const p = profileOf(paths);
		expect(p.codeRatio).toBeCloseTo(0.16, 5);
		expect(p.kind).toBe("prose");
	});

	it("55% code files is code at the default 40% threshold", () => {
		// 11 code of 20 total files = 55%
		const paths = [
			...Array.from({ length: 11 }, (_, i) => `src/f${i}.ts`),
			...Array.from({ length: 9 }, (_, i) => `notes/n${i}.md`),
		];
		const p = profileOf(paths);
		expect(p.codeRatio).toBeCloseTo(0.55, 5);
		expect(p.kind).toBe("code");
	});

	it("threshold override moves the verdict (embedding.code_ratio)", () => {
		// 35% code: prose at 0.4, code at 0.3
		const paths = [
			...Array.from({ length: 7 }, (_, i) => `src/f${i}.ts`),
			...Array.from({ length: 13 }, (_, i) => `notes/n${i}.md`),
		];
		expect(paths.length).toBe(20);
		expect(profileOf(paths).codeRatio).toBeCloseTo(0.35, 5);
		expect(profileOf(paths, 0.4).kind).toBe("prose");
		expect(profileOf(paths, 0.3).kind).toBe("code");
	});

	it("counts ratio over ALL files (json/yaml are neither, but still indexed)", () => {
		const p = profileOf(["a.ts", "b.ts", "c.json", "d.yaml"]);
		expect(p.codeFiles).toBe(2);
		expect(p.proseFiles).toBe(0);
		expect(p.codeRatio).toBeCloseTo(0.5, 5); // 2 of 4 total, not 2 of 2 classified
		expect(p.kind).toBe("code");
	});

	it("unknown extensions and extensionless files are prose (plaintext path)", () => {
		const p = profileOf(["README", "notes.txt"]);
		expect(p.proseFiles).toBe(2);
		expect(p.codeFiles).toBe(0);
		expect(p.kind).toBe("prose");
	});

	// Issue #56: "code" must not depend on which grammars the chunker ships.
	it("mapped languages without a tree-sitter wasm count as code (.al, .rb, .sh, .swift, .kt, .cs)", () => {
		for (const f of ["src/Page Customer.al", "lib/x.rb", "scripts/build.sh", "IOS/App.swift", "k/Main.kt", "c/Program.cs"]) {
			expect(classifyRelPath(f), f).toBe("code");
		}
		const p = profileOf(["src/Page Customer.al", "src/Codeunit Post.al", "README.md"]);
		expect(p.codeFiles).toBe(2);
		expect(p.proseFiles).toBe(1);
		expect(p.kind).toBe("code");
	});

	it("data/config formats are neither code nor prose, but stay in the denominator", () => {
		for (const f of ["app.json", "ci.yml", "pyproject.toml", "pom.xml", "api.proto"]) {
			expect(classifyRelPath(f), f).toBe("other");
		}
		const p = profileOf(["a.ts", "b.ts", "c.json", "d.yaml"]);
		expect(p.codeFiles).toBe(2);
		expect(p.codeRatio).toBeCloseTo(0.5, 5);
	});

	it("an empty project resolves to prose with ratio 0", () => {
		const p = profileOf([]);
		expect(p.kind).toBe("prose");
		expect(p.codeRatio).toBe(0);
	});
});

describe("resolveLocalModel (one resolver, both call sites)", () => {
	it("explicit embedding.model wins over the profile", () => {
		const out = resolveLocalModel({ config: { ...defaultConfig(), embeddingModel: "Xenova/gte-small" }, profile: profileOf(MD_TREE) });
		expect(out).toEqual({ model: "Xenova/gte-small", reason: "config", codeRatio: out.codeRatio });
		expect(out.reason).toBe("config");
	});

	it("legacy value 'local' keeps meaning all-MiniLM-L6-v2", () => {
		const out = resolveLocalModel({ config: { ...defaultConfig(), embeddingModel: "local" }, profile: profileOf(TS_TREE) });
		expect(out.model).toBe(DEFAULT_LOCAL_MODEL);
		expect(out.reason).toBe("config");
	});

	it("auto picks the code model on a code profile", () => {
		const out = resolveLocalModel({ config: defaultConfig(), profile: profileOf(TS_TREE) });
		expect(out.model).toBe(DEFAULT_CODE_MODEL);
		expect(out.reason).toBe("code");
		expect(out.codeRatio).toBe(1);
	});

	it("auto picks the prose model on a prose profile", () => {
		const out = resolveLocalModel({ config: defaultConfig(), profile: profileOf(MD_TREE) });
		expect(out.model).toBe(DEFAULT_PROSE_MODEL);
		expect(out.reason).toBe("prose");
	});

	it("auto with an unknown profile falls back to the prose default", () => {
		const out = resolveLocalModel({ config: defaultConfig(), profile: null });
		expect(out.model).toBe(DEFAULT_PROSE_MODEL);
		expect(out.reason).toBe("prose");
	});

	it("embedding.code_model / embedding.prose_model override the auto picks", () => {
		const config = { ...defaultConfig(), embeddingCodeModel: "my/code-model", embeddingProseModel: "my/prose-model" };
		expect(resolveLocalModel({ config, profile: profileOf(TS_TREE) }).model).toBe("my/code-model");
		expect(resolveLocalModel({ config, profile: profileOf(MD_TREE) }).model).toBe("my/prose-model");
	});
});

describe("bge query instruction", () => {
	it("is the model-card string, applied to bge v1.5 models only", () => {
		expect(BGE_QUERY_INSTRUCTION).toBe("Represent this sentence for searching relevant passages: ");
		expect(queryPrefixForModel("Xenova/bge-small-en-v1.5")).toBe(BGE_QUERY_INSTRUCTION);
		expect(queryPrefixForModel("Xenova/bge-base-en-v1.5")).toBe(BGE_QUERY_INSTRUCTION);
	});

	it("MiniLM, jina and gte need no query prefix", () => {
		expect(queryPrefixForModel(DEFAULT_LOCAL_MODEL)).toBe("");
		expect(queryPrefixForModel(DEFAULT_CODE_MODEL)).toBe("");
		expect(queryPrefixForModel("Xenova/gte-small")).toBe("");
		expect(queryPrefixForModel("thenlper/gte-small")).toBe("");
	});
});

describe("config keys", () => {
	it("defaults: model auto, ratio 0.4, per-kind models", () => {
		const c = defaultConfig();
		expect(c.embeddingModel).toBe("auto");
		expect(c.embeddingCodeRatio).toBe(0.4);
		expect(c.embeddingProseModel).toBe(DEFAULT_PROSE_MODEL);
		expect(c.embeddingCodeModel).toBe(DEFAULT_CODE_MODEL);
	});

	it("embedding.* keys parse from yaml", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pce-cfg-"));
		try {
			const file = path.join(dir, "cfg.yaml");
			fs.writeFileSync(
				file,
				["embedding:", "  model: auto", "  code_model: my/code", "  prose_model: my/prose", "  code_ratio: 0.25"].join("\n"),
			);
			const c = loadConfig(path.join(dir, "missing.yaml"), file);
			expect(c.embeddingModel).toBe("auto");
			expect(c.embeddingCodeModel).toBe("my/code");
			expect(c.embeddingProseModel).toBe("my/prose");
			expect(c.embeddingCodeRatio).toBe(0.25);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("embedding.code_ratio rejects values outside 0..1", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pce-cfgbad-"));
		try {
			for (const bad of ["1.5", "-0.1", '"0.4"']) {
				const file = path.join(dir, "cfg.yaml");
				fs.writeFileSync(file, `embedding:\n  code_ratio: ${bad}\n`);
				expect(() => loadConfig(path.join(dir, "missing.yaml"), file), `code_ratio: ${bad}`).toThrow(/between 0 and 1/);
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("embedding.model must be a non-empty string", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pce-cfgbad2-"));
		try {
			const file = path.join(dir, "cfg.yaml");
			fs.writeFileSync(file, "embedding:\n  model: 42\n");
			expect(() => loadConfig(path.join(dir, "missing.yaml"), file)).toThrow(/non-empty string/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
