// Document-reference edges between runs (src/indexer/pipeline.ts, WP3 pass).
//
// The pass follows each prose file's text on disk. Re-reading every one of
// them on every run was the largest single cost of a re-index on a large
// workspace (6–13 s at 10k files), so a file is now skipped when its edges
// were derived from exactly the content the manifest holds, it was not
// re-indexed, and the file set did not change. These tests pin when that
// skip is safe and when the pass must run again.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { ContextEngine } from "../src/engine.js";
import { defaultConfig, type Config } from "../src/config.js";
import { LocalBackend } from "../src/storage/local-backend.js";
import { makeFakeEmbedder, makeTempDir, rmrf, writeFiles } from "./helpers.js";

const dirs: string[] = [];
const engines: ContextEngine[] = [];
afterEach(async () => {
	for (const e of engines.splice(0)) await e.shutdown().catch(() => undefined);
	for (const d of dirs.splice(0)) rmrf(d);
});

interface Harness {
	engine: ContextEngine;
	backend: LocalBackend;
	projectDir: string;
	/** One reindex, returning the pass's own log line about it. */
	run(options?: { targetPath?: string; full?: boolean }): Promise<{ indexed: number; docPass: string[] }>;
}

async function harness(files: Record<string, string>): Promise<Harness> {
	const projectDir = makeTempDir("pce-docinc-");
	const storageRoot = makeTempDir("pce-docinc-store-");
	dirs.push(projectDir, storageRoot);
	writeFiles(projectDir, files);
	const config: Config = { ...defaultConfig(), storagePath: storageRoot, indexerChunkBudgetChars: 500 };
	const backend = new LocalBackend(storageRoot);
	const engine = new ContextEngine({ projectDir, config, runtime: { backend, embedder: makeFakeEmbedder() } });
	engines.push(engine);
	return {
		engine,
		backend,
		projectDir,
		run: async (options = {}) => {
			const docPass: string[] = [];
			const result = await engine.reindex({
				full: options.full,
				targetPath: options.targetPath,
				onLog: (msg) => {
					if (msg.includes("doc reference edge(s)")) docPass.push(msg);
				},
			});
			return { indexed: result.indexed, docPass };
		},
	};
}

describe("document-reference pass between runs", () => {
	it("re-reads no prose file on an unchanged repo, and keeps its edges", async () => {
		const h = await harness({
			"docs/a.md": "# A\n\nLink to [b](./b.md).\n",
			"docs/b.md": "# B\n\nTarget B.\n",
			"src/code.ts": "export const alpha = 1;\n",
		});
		await h.run();
		expect(h.backend.getRelatedFilePaths(["docs/a.md"])).toContain("docs/b.md");

		const noop = await h.run();
		expect(noop.indexed).toBe(0);
		expect(noop.docPass).toHaveLength(1);
		expect(noop.docPass[0]).toMatch(/from no file needed re-reading/);
		expect(h.backend.getRelatedFilePaths(["docs/a.md"])).toContain("docs/b.md");

		// A code edit changes nothing a link depends on: still no re-read.
		fs.appendFileSync(path.join(h.projectDir, "src", "code.ts"), "export const beta = 2;\n");
		const codeEdit = await h.run();
		expect(codeEdit.indexed).toBe(1);
		expect(codeEdit.docPass[0]).toMatch(/from no file needed re-reading/);
	});

	it("re-reads a changed document, and re-derives everything once a file appears", async () => {
		const h = await harness({
			"docs/a.md": "# A\n\nLink to [missing](./later.md) and [b](./b.md).\n",
			"docs/b.md": "# B\n\nTarget B.\n",
			"docs/c.md": "# C\n\nLink to [b](./b.md).\n",
		});
		await h.run();
		// The missing target contributes no edge; the existing one does.
		expect(h.backend.getRelatedFilePaths(["docs/a.md"])).toEqual(["docs/b.md"]);
		expect(h.backend.getRelatedFilePaths(["docs/c.md"])).toEqual(["docs/b.md"]);

		// The target appears: every prose file is re-read (the file set changed)
		// and the dangling link self-heals without a.md being touched.
		writeFiles(h.projectDir, { "docs/later.md": "# Later\n\nNow I exist.\n" });
		const healed = await h.run();
		expect(healed.indexed).toBe(1);
		expect(healed.docPass[0]).toMatch(/from 4 file\(s\)/); // a, b, c and the new target itself
		expect([...h.backend.getRelatedFilePaths(["docs/a.md"])].sort()).toEqual(["docs/b.md", "docs/later.md"]);

		// A document edit re-reads that document only.
		fs.writeFileSync(path.join(h.projectDir, "docs", "c.md"), "# C\n\nLink to [a](./a.md).\n");
		const edited = await h.run();
		expect(edited.docPass[0]).toMatch(/from 1 file\(s\)/);
		expect(h.backend.getRelatedFilePaths(["docs/c.md"])).toEqual(["docs/a.md"]);
		// Unrelated documents kept their edges.
		expect([...h.backend.getRelatedFilePaths(["docs/a.md"])].sort()).toEqual(["docs/b.md", "docs/later.md"]);
	});

	it("re-derives after a full re-index even when the content hash is unchanged", async () => {
		// A full run re-chunks every file. Chunk ids are content-derived, so they
		// happen to survive here — but with a changed chunking setting they would
		// not, and the edges hang off those ids. Re-indexed files are therefore
		// never skipped.
		const h = await harness({
			"docs/a.md": "# A\n\nLink to [b](./b.md).\n",
			"docs/b.md": "# B\n\nTarget B.\n",
		});
		await h.run();
		const full = await h.run({ full: true });
		expect(full.docPass[0]).toMatch(/from 2 file\(s\)/);
		expect(h.backend.getRelatedFilePaths(["docs/a.md"])).toEqual(["docs/b.md"]);
	});

	it("drops a reference to a deleted file on the next run", async () => {
		const h = await harness({
			"docs/a.md": "# A\n\nLink to [b](./b.md).\n",
			"docs/b.md": "# B\n\nTarget B.\n",
		});
		await h.run();
		expect(h.backend.getRelatedFilePaths(["docs/a.md"])).toEqual(["docs/b.md"]);

		fs.rmSync(path.join(h.projectDir, "docs", "b.md"));
		const afterDelete = await h.run();
		expect(afterDelete.docPass[0]).toMatch(/from 1 file\(s\)/);
		expect(h.backend.getRelatedFilePaths(["docs/a.md"])).toEqual([]);
	});
});
