/**
 * Build stamp: ties the compiled index worker to the exact sources it was
 * built from, by content.
 *
 * Why not mtimes: an npm install stamps every file with its EXTRACTION time,
 * in tarball order, and `dist/` is unpacked before `src/`. So in every
 * installed package `dist/indexer/worker.js` ends up a few hundred ms older
 * than the newest `src/*.ts`, and an mtime comparison reports "stale" on a
 * perfectly fresh build. That downgraded every install to in-process indexing
 * (the TUI stalls the worker thread exists to avoid) and told users to run a
 * build they do not need.
 *
 * `npm run build` writes `dist/build-stamp.json` with a hash over the sorted
 * TypeScript sources under `src/` (line endings normalized, so a checkout's
 * CRLF/LF setting cannot break the comparison). The runtime recomputes the same
 * hash and compares. Packages built before the stamp existed, or with a bare
 * `tsc` call, fall back to the old mtime rule.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteText } from "../utils.js";

export const BUILD_STAMP_FILE = "build-stamp.json";

export interface BuildStamp {
	schema: 1;
	/** `sourceTreeHash()` of the `src/` tree the build was made from. */
	srcHash: string;
	/** package.json version at build time (diagnostics only; not compared). */
	version?: string;
	/** ISO timestamp of the build (diagnostics only; not compared). */
	builtAt?: string;
}

function sourceFiles(dir: string, out: string[]): void {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) sourceFiles(full, out);
		else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
	}
}

/** Content hash over every `.ts` file under `srcDir`, sorted by path. Returns
 * null when there is no such directory (nothing to compare against). */
export function sourceTreeHash(srcDir: string): string | null {
	if (!fs.existsSync(srcDir)) return null;
	const files: string[] = [];
	sourceFiles(srcDir, files);
	files.sort();
	const hash = createHash("sha256");
	for (const full of files) {
		const rel = path.relative(srcDir, full).replace(/\\/g, "/");
		let content: string;
		try {
			content = fs.readFileSync(full, "utf-8");
		} catch {
			content = `\0unreadable:${rel}`;
		}
		hash.update(rel);
		hash.update("\0");
		hash.update(content.replace(/\r\n/g, "\n"));
		hash.update("\0");
	}
	return hash.digest("hex");
}

/** The stamp next to a compiled `dist/`, or null when absent or unreadable. */
export function readBuildStamp(stampFile: string): BuildStamp | null {
	let raw: string;
	try {
		raw = fs.readFileSync(stampFile, "utf-8");
	} catch {
		return null;
	}
	try {
		const parsed = JSON.parse(raw) as Partial<BuildStamp>;
		if (parsed.schema !== 1 || typeof parsed.srcHash !== "string" || parsed.srcHash.length === 0) return null;
		return { schema: 1, srcHash: parsed.srcHash, version: parsed.version, builtAt: parsed.builtAt };
	} catch {
		return null;
	}
}

/** Write `dist/build-stamp.json` for the given `src/` tree (the build's last step). */
export function writeBuildStamp(input: { distDir: string; srcDir: string; version?: string }): BuildStamp {
	const srcHash = sourceTreeHash(input.srcDir);
	if (srcHash === null) throw new Error(`no sources to stamp at ${input.srcDir}`);
	const stamp: BuildStamp = { schema: 1, srcHash, version: input.version, builtAt: new Date().toISOString() };
	atomicWriteText(path.join(input.distDir, BUILD_STAMP_FILE), `${JSON.stringify(stamp, null, 2)}\n`);
	return stamp;
}