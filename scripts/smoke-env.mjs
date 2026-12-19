/**
 * Environment smoke test — verifies the native capabilities the package
 * depends on, without touching the network:
 *
 *   1. web-tree-sitter + the grammars it loads (tree-sitter-wasms, plus the
 *      vendored AL grammar): every grammar inside the runtime's ABI range
 *   2. better-sqlite3 + the sqlite-vec extension (vec0 + FTS5)
 *   3. SQLite window functions, which bound the event rows per turn in the
 *      session timeline (COUNT(*) OVER / ROW_NUMBER() OVER)
 *
 *   node scripts/smoke-env.mjs
 *
 * Runs before the build in CI, so it reads src/ directly instead of the
 * compiled chunker.
 */
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const failures = [];

// ── 1. tree-sitter ─────────────────────────────────────────────────────────
// web-tree-sitter >= 0.25: named exports, Language.load() at top level. The
// ABI range constants are assigned by init(), so they are read after it.
const wts = require("web-tree-sitter");
const { Parser, Language } = wts;
await Parser.init();
const { LANGUAGE_VERSION, MIN_COMPATIBLE_VERSION } = wts;
if (!(Number.isInteger(LANGUAGE_VERSION) && Number.isInteger(MIN_COMPATIBLE_VERSION))) {
	console.error(`FAILED:\n  - web-tree-sitter publishes no ABI range (LANGUAGE_VERSION=${LANGUAGE_VERSION}); it predates the 0.25 runtime`);
	process.exit(1);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const vendored = path.resolve(here, "..", "src", "indexer", "grammars");

const grammars = [
	["tree-sitter-python", "def foo():\n    return 1\n"],
	["tree-sitter-javascript", "export function f() { return 1; }\n"],
	["tree-sitter-typescript", "export function f(): number { return 1; }\n"],
	["tree-sitter-tsx", "export const C = () => <div />;\n"],
	["tree-sitter-go", "package main\nfunc f() int { return 1 }\n"],
	["tree-sitter-rust", "fn f() -> i32 { 1 }\n"],
	["tree-sitter-java", "class A { int f() { return 1; } }\n"],
	["tree-sitter-php", "<?php function f() { return 1; }\n"],
	["tree-sitter-c_sharp", "class A { int F() { return 1; } }\n"],
	// Vendored (ABI 15): see src/indexer/grammars/README.md.
	["tree-sitter-al", 'codeunit 50100 "A"\n{\n    procedure P()\n    begin\n    end;\n}\n'],
];
for (const [name, source] of grammars) {
	try {
		const wasm = fs.existsSync(path.join(vendored, `${name}.wasm`))
			? path.join(vendored, `${name}.wasm`)
			: require.resolve(`tree-sitter-wasms/out/${name}.wasm`);
		const lang = await Language.load(wasm);
		const abi = lang.abiVersion;
		if (abi < MIN_COMPATIBLE_VERSION || abi > LANGUAGE_VERSION) {
			throw new Error(`grammar ABI ${abi} outside the runtime's range [${MIN_COMPATIBLE_VERSION}, ${LANGUAGE_VERSION}]`);
		}
		const parser = new Parser();
		parser.setLanguage(lang);
		const tree = parser.parse(source);
		const root = tree?.rootNode;
		if (!root) throw new Error("no root node");
		if (root.hasError) throw new Error(`sample parses with ERROR nodes: ${root.toString()}`);
		tree.delete();
		parser.delete();
	} catch (err) {
		failures.push(`grammar ${name}: ${err.message}`);
	}
}

// ── 2. sqlite + sqlite-vec ─────────────────────────────────────────────────
const Database = require("better-sqlite3");
const sqliteVec = require("sqlite-vec");
const dbFile = path.join(os.tmpdir(), `pce-smoke-${Date.now()}.db`);
try {
	const db = new Database(dbFile);
	db.pragma("journal_mode = WAL");
	db.loadExtension(sqliteVec.getLoadablePath());

	db.exec("CREATE VIRTUAL TABLE v USING vec0(embedding float[4] distance_metric=cosine)");
	const buf = (vals) => Buffer.from(new Float32Array(vals).buffer);
	db.prepare("INSERT INTO v(rowid, embedding) SELECT ?, ?").run(BigInt(1), buf([1, 0, 0, 0]));
	db.prepare("INSERT INTO v(rowid, embedding) SELECT ?, ?").run(BigInt(2), buf([0, 1, 0, 0]));
	const hits = db.prepare("SELECT rowid, distance FROM v WHERE embedding MATCH ? AND k = ? ORDER BY distance").all(buf([1, 0, 0, 0]), 2);
	if (Number(hits[0]?.rowid) !== 1) throw new Error(`vec search returned ${JSON.stringify(hits)}`);

	db.exec("CREATE VIRTUAL TABLE f USING fts5(id UNINDEXED, content)");
	db.prepare("INSERT INTO f(id, content) VALUES (?, ?)").run("a", "payment flow");
	if (db.prepare("SELECT id FROM f WHERE f MATCH ?").all('"payment"').length !== 1) {
		throw new Error("FTS5 match failed");
	}
	// Window functions (SQLite >= 3.25). better-sqlite3 bundles its own SQLite,
	// so only a dependency bump can lose them: fail here, not in
	// sessionTimeline at runtime.
	try {
		const windowed = db
			.prepare(
				"SELECT COUNT(*) OVER (PARTITION BY id) AS total, ROW_NUMBER() OVER (PARTITION BY id ORDER BY id) AS rn FROM f",
			)
			.all();
		if (windowed.length !== 1 || windowed[0].total !== 1 || windowed[0].rn !== 1) {
			throw new Error(`unexpected result ${JSON.stringify(windowed)}`);
		}
	} catch (err) {
		throw new Error(`window functions unavailable: ${err.message}`);
	}
	db.close();
	fs.rmSync(dbFile, { force: true });
} catch (err) {
	failures.push(`sqlite: ${err.message}`);
}

if (failures.length > 0) {
	console.error("FAILED:");
	for (const f of failures) console.error(`  - ${f}`);
	process.exit(1);
}
console.log(`OK: ${grammars.length} grammars parsed (ABI [${MIN_COMPATIBLE_VERSION}, ${LANGUAGE_VERSION}]) · sqlite-vec + FTS5 + window functions working`);
