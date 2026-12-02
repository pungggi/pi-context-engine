/**
 * Every tree-sitter parse tree is released (regression test).
 *
 * web-tree-sitter 0.22 keeps each Tree on its own WASM heap and never frees it
 * from JS: an undeleted tree leaks about fifty times the source size (a 1.5 MB
 * bundle cost ~75 MB per parse against the module's 2 GB ceiling). Before the
 * fix a run over a few hundred bundles exhausted the heap mid-run, tree-sitter
 * aborted, and every later parse failed — on one VS Code extension project
 * that left all of `src/` unindexed behind a "watcher reindex hit 505
 * error(s)" toast.
 *
 * The leak itself cannot be observed from the public API (the module does not
 * expose its heap), so this asserts the contract that prevents it directly:
 * every tree a parse produces is deleted, on all three parse paths.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { Chunker, warmupLanguages } from "../src/indexer/chunker.js";

const TS = `import { helper } from "./util.js";

export const CONFIG = { retries: 3 };

export function alpha(x: number): number {
  return x + 1;
}

export class Widget {
  render(): string {
    return "w";
  }
}
`;

/** Count the trees the chunker's parsers produce and the ones it releases. */
function trackTrees(chunker: Chunker): { parsed: number; deleted: number } {
	const counts = { parsed: 0, deleted: 0 };
	const internals = chunker as unknown as { acquireParser(): unknown };
	const acquire = internals.acquireParser.bind(chunker);
	internals.acquireParser = (): unknown => {
		const parser = acquire() as { parse(source: string): unknown; tracked?: boolean };
		if (parser.tracked) return parser;
		parser.tracked = true;
		const parse = parser.parse.bind(parser);
		// defineProperty, not assignment: web-tree-sitter freezes its prototype
		// methods (non-writable), which blocks shadowing through [[Set]].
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
	return counts;
}

describe("Chunker releases every parse tree", () => {
	beforeAll(async () => {
		await warmupLanguages(["typescript"]);
	});

	it("deletes both trees of a legacy chunk + imports pass", () => {
		const chunker = new Chunker();
		const counts = trackTrees(chunker);
		const out = chunker.chunkWithImports(TS, "src/a.ts", "typescript");
		expect(out.chunks.length).toBeGreaterThan(1);
		expect(out.importSpecs).toEqual(["./util.js"]);
		// One parse for the chunks, one for the imports.
		expect(counts.parsed).toBeGreaterThanOrEqual(2);
		expect(counts.deleted).toBe(counts.parsed);
	});

	it("deletes both trees of an ast-density chunk + imports pass", () => {
		const chunker = new Chunker();
		const counts = trackTrees(chunker);
		const out = chunker.chunkWithImports(TS, "src/a.ts", "typescript", { chunking: "ast-density", budgetChars: 200 });
		expect(out.chunks.length).toBeGreaterThan(0);
		expect(counts.parsed).toBeGreaterThanOrEqual(2);
		expect(counts.deleted).toBe(counts.parsed);
	});

	it("keeps chunk content intact after the tree is gone", () => {
		const out = new Chunker().chunkWithImports(TS, "src/a.ts", "typescript");
		const alpha = out.chunks.find((c) => c.chunkType === "function");
		expect(alpha?.content).toContain("return x + 1;");
		const widget = out.chunks.find((c) => c.chunkType === "class");
		expect(widget?.content).toContain("class Widget");
	});
});
