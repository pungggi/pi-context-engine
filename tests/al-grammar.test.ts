/**
 * AL in the chunker (#56, part B): the vendored tree-sitter-al grammar under
 * web-tree-sitter 0.25.
 *
 * Three things are proved here. The vendored wasm is what actually loads
 * (tree-sitter-wasms has no AL, so a parse can only come from our file). AL
 * chunks the way TypeScript and Python do: one class chunk per object, one
 * function chunk per procedure or trigger, named `Object.Procedure`. And the
 * runtime upgrade did not cost anything elsewhere: every grammar still loads,
 * and the fault paths treat `.al` like any other AST file.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Chunker, isAstLanguage, isParserRuntimeFault, resolveGrammarPath, warmupLanguages } from "../src/indexer/chunker.js";
import type { Chunk } from "../src/types.js";
import { languageForExtension } from "../src/indexer/languages.js";
import { ContextEngine } from "../src/engine.js";
import { CURRENT_SCHEMA_VERSION } from "../src/indexer/manifest.js";
import { defaultConfig, type Config } from "../src/config.js";
import { LocalBackend } from "../src/storage/local-backend.js";
import { makeFakeEmbedder, makeTempDir, rmrf, writeFiles } from "./helpers.js";

const fixture = (name: string): string => fs.readFileSync(new URL(`./fixtures/al/${name}`, import.meta.url), "utf8");

const TABLE = fixture("BonusHeader.Table.al");
const CODEUNIT = fixture("BonusCalculator.Codeunit.al");
const PAGE_EXT = fixture("CustomerCardBonus.PageExt.al");
const INTERFACE = fixture("IBonusCalculator.Interface.al");
const BROKEN = fixture("Broken.Codeunit.al");

/** Every grammar WASM_BY_LANGUAGE lists, with a snippet that defines one function or class. */
const EVERY_GRAMMAR: Record<string, string> = {
	python: "def f():\n    pass\n",
	javascript: "function f() {}\n",
	typescript: "function f(): void {}\n",
	tsx: "function C() {\n  return <a />;\n}\n",
	php: "<?php\nfunction f() {}\n",
	go: "package main\n\nfunc f() {}\n",
	rust: "fn f() {}\n",
	java: "class A {}\n",
	csharp: "class A {}\n",
	al: 'codeunit 50100 "A"\n{\n    procedure P()\n    begin\n    end;\n}\n',
};

/** `metadata.unit` of every chunk of one type, in document order. */
const units = (chunks: Chunk[], type: Chunk["chunkType"]): (string | undefined)[] =>
	chunks.filter((c) => c.chunkType === type).map((c) => (typeof c.metadata["unit"] === "string" ? c.metadata["unit"] : undefined));

describe("AL grammar: resolution and identity", () => {
	it("is an AST language whose grammar resolves to the vendored file", () => {
		expect(isAstLanguage("al")).toBe(true);
		const vendored = resolveGrammarPath("tree-sitter-al");
		expect(vendored.replace(/\\/g, "/")).toMatch(/src\/indexer\/grammars\/tree-sitter-al\.wasm$/);
	});

	it("falls back to tree-sitter-wasms for a stem we do not vendor, and fails when neither has it", () => {
		// "al" is the only vendored grammar: every other stem must still come
		// from the bundle, or the upgrade would have broken nine languages.
		expect(resolveGrammarPath("tree-sitter-python").replace(/\\/g, "/")).toMatch(/tree-sitter-wasms\/out\/tree-sitter-python\.wasm$/);
		expect(resolveGrammarPath("tree-sitter-c_sharp").replace(/\\/g, "/")).toMatch(/tree-sitter-wasms\//);
		// No vendored haskell and none in the bundle: a loud failure, not a
		// silent fallback to some other grammar.
		expect(() => resolveGrammarPath("tree-sitter-haskell")).toThrow();
	});

	it("loads the vendored wasm: language `al` at an ABI the 0.25 runtime accepts", async () => {
		// The legacy tree-sitter-wasms grammars report no language name (ABI 14
		// predates it); only our vendored ABI 15 build can say `al` here.
		const require = createRequire(import.meta.url);
		const wts = require("web-tree-sitter") as {
			Parser: { init(): Promise<void> };
			Language: new () => unknown;
			LANGUAGE_VERSION: number;
			MIN_COMPATIBLE_VERSION: number;
		};
		await wts.Parser.init();
		const Language = wts.Language as unknown as { load(input: string): Promise<{ name: string | null; abiVersion: number; nodeTypeCount: number }> };
		const al = await Language.load(resolveGrammarPath("tree-sitter-al"));
		expect(al.name).toBe("al");
		expect(al.abiVersion).toBe(15);
		expect(al.abiVersion).toBeGreaterThanOrEqual(wts.MIN_COMPATIBLE_VERSION);
		expect(al.abiVersion).toBeLessThanOrEqual(wts.LANGUAGE_VERSION);
		// Matches the grammar's node-types.json we ship next to it.
		expect(al.nodeTypeCount).toBeGreaterThan(1000);
	});

	it("detects .al files as the `al` language (part A's LANGUAGE_MAP entry)", () => {
		expect(languageForExtension(".al")).toBe("al");
	});
});

describe("AL grammar: chunking", () => {
	beforeAll(async () => {
		await warmupLanguages(["al"]);
	});

	it("chunks a table into one class and one function per procedure and trigger", () => {
		const { chunks, imports, importSpecs } = new Chunker().chunkWithImports(TABLE, "src/BonusHeader.Table.al", "al");

		expect(units(chunks, "class")).toEqual(["Bonus Header"]);
		// Triggers chunk like procedures: `OnInsert` is what users search for.
		expect(units(chunks, "function")).toEqual([
			"Bonus Header.GetBonusAmount",
			"Bonus Header.GetCustomer",
			"Bonus Header.OnInsert",
			"Bonus Header.OnDelete",
		]);
		// Fields and keys are members, not definitions: no chunk of their own.
		expect(chunks.filter((c) => c.chunkType === "function" || c.chunkType === "class")).toHaveLength(5);

		const table = chunks.find((c) => c.chunkType === "class")!;
		expect(table.content.startsWith('table 50100 "Bonus Header"')).toBe(true);
		expect(table.startLine).toBe(9);
		expect(table.endLine).toBe(77);
		const getCustomer = chunks.find((c) => c.metadata["unit"] === "Bonus Header.GetCustomer")!;
		expect(getCustomer.content).toContain("Customer.Get(\"Customer No.\")");
		expect(getCustomer.startLine).toBe(55);

		// `using Microsoft.Sales.Customer;` -> its root, like C#'s using.
		expect(imports).toEqual(["Microsoft"]);
		// AL has no path-like import, so nothing for R7 file edges.
		expect(importSpecs).toEqual([]);
	});

	it("names procedures after a quoted object name and lists implements as an import", () => {
		const { chunks, imports } = new Chunker().chunkWithImports(CODEUNIT, "src/BonusCalculator.Codeunit.al", "al");

		expect(units(chunks, "class")).toEqual(["Bonus Calculator"]);
		expect(units(chunks, "function")).toEqual([
			"Bonus Calculator.OnRun",
			"Bonus Calculator.Calculate",
			"Bonus Calculator.GetLabel",
			"Bonus Calculator.GetFactor",
			"Bonus Calculator.SetSetup",
		]);
		// Quotes are syntax, not part of the unit: the name is the one users type.
		expect(chunks.every((c) => c.metadata["unit"] !== '"Bonus Calculator"')).toBe(true);
		expect(imports).toEqual(["Microsoft", "IBonusCalculator"]);
	});

	it("nests a page extension's trigger under the extension, not the action", () => {
		const { chunks } = new Chunker().chunkWithImports(PAGE_EXT, "src/CustomerCardBonus.PageExt.al", "al");

		const ext = chunks.find((c) => c.chunkType === "class")!;
		expect(ext.metadata["unit"]).toBe("Customer Card Bonus");
		// The base object (`extends "Customer Card"`) is not the unit: the
		// extension's own name is, and it is the first name-bearing child.
		expect(ext.content).toContain('extends "Customer Card"');
		expect(units(chunks, "function")).toEqual(["Customer Card Bonus.OnAction"]);
	});

	it("chunks an interface's bodiless procedures as functions", () => {
		const { chunks, imports } = new Chunker().chunkWithImports(INTERFACE, "src/IBonusCalculator.Interface.al", "al");

		expect(units(chunks, "class")).toEqual(["IBonusCalculator"]);
		expect(units(chunks, "function")).toEqual(["IBonusCalculator.Calculate", "IBonusCalculator.GetLabel", "IBonusCalculator.SetSetup"]);
		expect(imports).toEqual(["Microsoft"]);
	});

	it("never emits a chunk for the anonymous `procedure` / `trigger` keyword leaves", () => {
		// The grammar aliases the bare keywords as anonymous nodes whose type
		// name equals the named rule (`procedure`). Only named nodes count.
		const all = [TABLE, CODEUNIT, PAGE_EXT, INTERFACE, BROKEN].flatMap((src) => new Chunker().chunkWithImports(src, "src/x.al", "al").chunks);
		const keywordOnly = all.filter((c) => /^(procedure|trigger|table|codeunit|interface|fields|keys)$/.test(c.content.trim()));
		expect(keywordOnly).toEqual([]);
	});

	it("produces deterministic ids and unique ids", () => {
		const a = new Chunker().chunkWithImports(CODEUNIT, "src/BonusCalculator.Codeunit.al", "al").chunks.map((c) => c.id);
		const b = new Chunker().chunkWithImports(CODEUNIT, "src/BonusCalculator.Codeunit.al", "al").chunks.map((c) => c.id);
		expect(a).toEqual(b);
		expect(new Set(a).size).toBe(a.length);
	});

	it("ast-density mode tiles an AL file back to the source byte-for-byte", () => {
		const { chunks } = new Chunker().chunkWithImports(CODEUNIT, "src/BonusCalculator.Codeunit.al", "al", { chunking: "ast-density", budgetChars: 200 });
		const tiles = chunks.filter((c) => c.chunkType !== "module");
		expect(tiles.map((c) => c.content).join("")).toBe(CODEUNIT);
		// Named units keep their identity instead of being merged into trivia.
		expect(tiles.some((c) => c.metadata["unit"] === "Bonus Calculator.Calculate")).toBe(true);
	});

	it("releases every parse tree on the AL path too", () => {
		// Same contract as tests/tree-release.test.ts: a tree a parse produces
		// is deleted before the next one. Counted on the chunker's own parsers.
		const chunker = new Chunker();
		const counts = { parsed: 0, deleted: 0 };
		const internals = chunker as unknown as { acquireParser(): unknown };
		const acquire = internals.acquireParser.bind(chunker);
		internals.acquireParser = (): unknown => {
			const parser = acquire() as { parse(source: string): unknown; tracked?: boolean };
			if (parser.tracked) return parser;
			parser.tracked = true;
			const parse = parser.parse.bind(parser);
			Object.defineProperty(parser, "parse", {
				configurable: true,
				value: (source: string): unknown => {
					const tree = parse(source) as { delete?(): void };
					counts.parsed += 1;
					const realDelete = tree.delete?.bind(tree);
					Object.defineProperty(tree, "delete", {
						configurable: true,
						value: () => {
							counts.deleted += 1;
							realDelete?.();
						},
					});
					return tree;
				},
			});
			return parser;
		};
		const out = chunker.chunkWithImports(CODEUNIT, "src/BonusCalculator.Codeunit.al", "al");
		expect(out.chunks.length).toBeGreaterThan(1);
		expect(counts.parsed).toBeGreaterThanOrEqual(2);
		expect(counts.deleted).toBe(counts.parsed);
	});
});

describe("AL grammar: a file with a syntax error", () => {
	beforeAll(async () => {
		await warmupLanguages(["al"]);
	});

	it("recovers instead of throwing: intact declarations still chunk and the broken text stays searchable", () => {
		const { chunks } = new Chunker().chunkWithImports(BROKEN, "src/Broken.Codeunit.al", "al");
		// The object and everything outside the broken procedure is intact.
		expect(units(chunks, "class")).toEqual(["Broken Calculator"]);
		expect(units(chunks, "function")).toEqual(["Broken Calculator.Intact", "Broken Calculator.OnRun"]);
		// The broken procedure is an ERROR node: no function chunk for it. Its
		// lines are still indexed, inside the object's chunk (the object spans
		// them), so nothing in the file is invisible to retrieval.
		expect(chunks.some((c) => c.metadata["unit"] === "Broken Calculator.Broken")).toBe(false);
		const object = chunks.find((c) => c.chunkType === "class")!;
		expect(object.content).toContain("procedure Broken(");
		// The module chunk is what lies outside the object, plus the defines list.
		const module = chunks.find((c) => c.chunkType === "module")!;
		expect(module.content).toContain("namespace BonusApp.Bonus;");
		expect(module.content).toContain("defines: Broken Calculator");
		expect(module.metadata["unit"]).toBe("Broken.Codeunit");
	});
});

describe("every grammar still loads under web-tree-sitter 0.25", () => {
	it("warms up and parses a definition in each of the ten languages", async () => {
		await warmupLanguages(Object.keys(EVERY_GRAMMAR));
		for (const [language, source] of Object.entries(EVERY_GRAMMAR)) {
			const chunks = new Chunker().chunkWithImports(source, `src/sample.${language}`, language);
			expect(chunks.chunks.length, language).toBeGreaterThan(1);
			expect(
				chunks.chunks.some((c) => c.chunkType === "function" || c.chunkType === "class"),
				`${language} should produce a definition chunk`,
			).toBe(true);
		}
	});
});

describe("indexing AL files after a tree-sitter runtime abort", () => {
	// Same seam and expectations as tests/runtime-fault.test.ts, on .al files:
	// one clear error, the remaining AST files skipped, all indexed next run.
	const dirs: string[] = [];
	const engines: ContextEngine[] = [];

	afterAll(async () => {
		await Promise.all(engines.map((engine) => engine.shutdown().catch(() => undefined)));
		for (const dir of dirs) rmrf(dir);
	});

	async function harness(repo: Record<string, string>): Promise<ContextEngine> {
		const projectDir = makeTempDir("pce-al-fault-");
		dirs.push(projectDir);
		writeFiles(projectDir, repo);
		const storageRoot = makeTempDir("pce-al-fault-store-");
		dirs.push(storageRoot);
		const config: Config = { ...defaultConfig(), storagePath: storageRoot, indexerWatch: false };
		const engine = new ContextEngine({ projectDir, config });
		const backend = new LocalBackend(engine.storageBase);
		engines.push(engine);
		const embedder = makeFakeEmbedder();
		const internals = engine as unknown as { backendInstance: LocalBackend | null; embedderInstance: unknown; injectedRuntime: unknown };
		internals.backendInstance = backend;
		internals.embedderInstance = embedder;
		internals.injectedRuntime = { backend, embedder };
		return engine;
	}

	/** `WebAssembly.RuntimeError`, reached through globalThis (this project's lib set types the namespace only). */
	const RuntimeError = (globalThis as unknown as { WebAssembly: { RuntimeError: new (message: string) => Error } }).WebAssembly.RuntimeError;
	const ABORT = "Aborted(). Build with -sASSERTIONS for more info.";

	it("reports one error, skips the later .al files, and indexes them on the next run", async () => {
		const engine = await harness({
			"src/a.al": EVERY_GRAMMAR["al"]!,
			"src/b.al": EVERY_GRAMMAR["al"]!,
			"docs/readme.md": "# Readme\n\nProse never touches tree-sitter.\n",
		});
		const spy = vi.spyOn(Chunker.prototype, "chunkWithImports").mockImplementation(() => {
			throw new RuntimeError(ABORT);
		});
		let first;
		try {
			first = await engine.reindex({});
		} finally {
			spy.mockRestore();
		}
		expect(first.errors).toHaveLength(1);
		expect(first.errors[0]).toMatch(/^Tree-sitter aborted while chunking src\/a\.al \(/);
		expect(first.errors[0]).toMatch(/1 later file\(s\) were skipped/);
		expect(Object.keys(engine.backend.fileChunkCounts())).toEqual(["docs/readme.md"]);

		const second = await engine.reindex({});
		expect(second.errors).toEqual([]);
		expect(Object.keys(engine.backend.fileChunkCounts()).sort()).toEqual(["docs/readme.md", "src/a.al", "src/b.al"]);
	});

	it("does not mistake an ordinary AL chunking failure for a dead runtime", () => {
		expect(isParserRuntimeFault(new Error("language al not warmed up — call await warmupLanguages() first"))).toBe(false);
	});
});

describe("index migration v4 -> v5: AL files are re-chunked in place", () => {
	// The manifest skips unchanged files by content hash, so a v4 index keeps
	// the fallback chunks its `.al` files were indexed with until something
	// forces them through the chunker again. Only they are forced: every other
	// language chunks byte-identically under the new runtime.
	const dirs: string[] = [];
	const engines: ContextEngine[] = [];

	afterAll(async () => {
		await Promise.all(engines.map((engine) => engine.shutdown().catch(() => undefined)));
		for (const dir of dirs) rmrf(dir);
	});

	async function harness(repo: Record<string, string>): Promise<{ engine: ContextEngine; storageRoot: string }> {
		const projectDir = makeTempDir("pce-al-migrate-");
		dirs.push(projectDir);
		writeFiles(projectDir, repo);
		const storageRoot = makeTempDir("pce-al-migrate-store-");
		dirs.push(storageRoot);
		const config: Config = { ...defaultConfig(), storagePath: storageRoot, indexerWatch: false };
		const engine = new ContextEngine({ projectDir, config });
		engines.push(engine);
		const backend = new LocalBackend(engine.storageBase);
		const embedder = makeFakeEmbedder();
		const internals = engine as unknown as { backendInstance: LocalBackend | null; embedderInstance: unknown; injectedRuntime: unknown };
		internals.backendInstance = backend;
		internals.embedderInstance = embedder;
		internals.injectedRuntime = { backend, embedder };
		return { engine, storageRoot };
	}

	const manifestPath = (engine: ContextEngine): string => path.join(engine.storageBase, "manifest.json");
	const manifestVersion = (engine: ContextEngine): number | undefined =>
		(JSON.parse(fs.readFileSync(manifestPath(engine), "utf8")) as { __schema_version?: number }).__schema_version;
	/** Rewind the on-disk manifest to v4: an index written before the AL grammar. */
	const rewindToV4 = (engine: ContextEngine): void => {
		const parsed = JSON.parse(fs.readFileSync(manifestPath(engine), "utf8")) as Record<string, unknown>;
		fs.writeFileSync(manifestPath(engine), JSON.stringify({ ...parsed, __schema_version: 4 }));
	};

	const REPO: Record<string, string> = {
		"src/a.al": EVERY_GRAMMAR["al"]!,
		"src/b.al": 'table 50101 "B"\n{\n    procedure Q()\n    begin\n    end;\n}\n',
		"src/keep.ts": "export function keep(): number {\n  return 1;\n}\n",
		"docs/readme.md": "# Readme\n\nProse.\n",
	};

	it("purges and re-indexes only the .al files, then stamps v5", async () => {
		const { engine } = await harness(REPO);
		expect((await engine.reindex({})).indexed).toBe(4);
		expect(manifestVersion(engine)).toBe(CURRENT_SCHEMA_VERSION);

		rewindToV4(engine);
		const logs: string[] = [];
		const second = await engine.reindex({ onLog: (msg) => logs.push(msg) });
		expect(second.errors).toEqual([]);
		expect(logs.join("\n")).toMatch(/index format v4 → v5 — re-chunking 2 AL file\(s\) through the tree-sitter grammar/);
		// Two AL files went through the chunker again; the TypeScript and the
		// prose file were skipped by hash, not re-embedded.
		expect(second.indexed).toBe(2);
		expect(Object.keys(engine.backend.fileChunkCounts()).sort()).toEqual(["docs/readme.md", "src/a.al", "src/b.al", "src/keep.ts"]);
		expect(manifestVersion(engine)).toBe(CURRENT_SCHEMA_VERSION);

		// Settled: the next run finds nothing to do.
		expect((await engine.reindex({})).indexed).toBe(0);
	});

	it("only stamps the version in a project without AL files", async () => {
		const { engine } = await harness({ "src/keep.ts": REPO["src/keep.ts"]!, "docs/readme.md": REPO["docs/readme.md"]! });
		await engine.reindex({});
		rewindToV4(engine);
		const logs: string[] = [];
		const result = await engine.reindex({ onLog: (msg) => logs.push(msg) });
		expect(result.indexed).toBe(0);
		expect(logs.join("\n")).not.toMatch(/re-chunking/);
		expect(manifestVersion(engine)).toBe(CURRENT_SCHEMA_VERSION);
	});

	it("turns a targeted run into a whole-project walk so every purged AL file comes back", async () => {
		const { engine } = await harness(REPO);
		await engine.reindex({});
		rewindToV4(engine);
		const logs: string[] = [];
		const result = await engine.reindex({ targetPath: "src/keep.ts", onLog: (msg) => logs.push(msg) });
		expect(logs.join("\n")).toMatch(/escalating targeted run to a full walk for the AL re-chunk/);
		expect(result.indexed).toBe(2);
		expect(Object.keys(engine.backend.fileChunkCounts()).sort()).toEqual(["docs/readme.md", "src/a.al", "src/b.al", "src/keep.ts"]);
	});
});
