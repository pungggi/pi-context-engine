/**
 * Build stamp (src/indexer/build-stamp.ts): the worker freshness check must
 * compare CONTENT, not mtimes — npm stamps every installed file with its
 * extraction time, dist/ before src/, which made every install look stale.
 */
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { BUILD_STAMP_FILE, readBuildStamp, sourceTreeHash, writeBuildStamp } from "../src/indexer/build-stamp.js";
import { makeTempDir, rmrf } from "./helpers.js";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmrf(d);
});

function srcDir(files: Record<string, string>): string {
	const dir = makeTempDir("pce-stamp-src-");
	dirs.push(dir);
	for (const [rel, content] of Object.entries(files)) {
		const full = path.join(dir, rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content);
	}
	return dir;
}

describe("sourceTreeHash", () => {
	it("depends on file contents and paths, not on mtimes or write order", () => {
		const a = srcDir({ "indexer/a.ts": "export const a = 1;\n", "indexer/b.ts": "export const b = 2;\n" });
		const b = srcDir({ "indexer/b.ts": "export const b = 2;\n", "indexer/a.ts": "export const a = 1;\n" });
		const yesterday = new Date(Date.now() - 86_400_000);
		for (const rel of ["indexer/a.ts", "indexer/b.ts"]) fs.utimesSync(path.join(b, rel), yesterday, yesterday);
		expect(sourceTreeHash(b)).toBe(sourceTreeHash(a));

		fs.writeFileSync(path.join(b, "indexer/a.ts"), "export const a = 100;\n");
		fs.utimesSync(path.join(b, "indexer/a.ts"), yesterday, yesterday);
		expect(sourceTreeHash(b)).not.toBe(sourceTreeHash(a));
	});

	it("ignores line endings and non-TypeScript files", () => {
		const lf = srcDir({ "x.ts": "export const x = 1;\nexport const y = 2;\n", "README.md": "docs\n", "notes.txt": "x" });
		const crlf = srcDir({ "x.ts": "export const x = 1;\r\nexport const y = 2;\r\n", "README.md": "other docs\n" });
		expect(sourceTreeHash(crlf)).toBe(sourceTreeHash(lf));
	});

	it("is null without a source directory", () => {
		const empty = makeTempDir("pce-stamp-empty-");
		dirs.push(empty);
		expect(sourceTreeHash(path.join(empty, "missing"))).toBeNull();
	});
});

describe("build stamp file", () => {
	it("round-trips through write + read", () => {
		const dist = makeTempDir("pce-stamp-dist-");
		dirs.push(dist);
		const src = srcDir({ "a.ts": "export const a = 1;\n" });
		const written = writeBuildStamp({ distDir: dist, srcDir: src, version: "1.2.3" });
		expect(written.srcHash).toBe(sourceTreeHash(src));
		const read = readBuildStamp(path.join(dist, BUILD_STAMP_FILE));
		expect(read).toMatchObject({ schema: 1, srcHash: written.srcHash, version: "1.2.3" });
	});

	it("is null when absent, unreadable, or not a stamp", () => {
		const dist = makeTempDir("pce-stamp-dist-");
		dirs.push(dist);
		const file = path.join(dist, BUILD_STAMP_FILE);
		expect(readBuildStamp(file)).toBeNull();
		fs.writeFileSync(file, "not json");
		expect(readBuildStamp(file)).toBeNull();
		fs.writeFileSync(file, JSON.stringify({ schema: 2, srcHash: "abc" }));
		expect(readBuildStamp(file)).toBeNull();
		fs.writeFileSync(file, JSON.stringify({ schema: 1, srcHash: "" }));
		expect(readBuildStamp(file)).toBeNull();
	});

	it("refuses to stamp a package without sources", () => {
		const dist = makeTempDir("pce-stamp-dist-");
		dirs.push(dist);
		expect(() => writeBuildStamp({ distDir: dist, srcDir: path.join(dist, "no-src") })).toThrow(/no sources/);
	});
});
