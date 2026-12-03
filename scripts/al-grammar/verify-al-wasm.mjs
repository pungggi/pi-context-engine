/**
 * Load a tree-sitter AL wasm under THIS repo's web-tree-sitter and prove it is
 * usable by the chunker (#56).
 *
 * Run by scripts/al-grammar/build-al-wasm.sh (CI and local) before a wasm is
 * packaged for vendoring. It is a throwaway script, not a test: it needs the
 * freshly built file, which is not in the repo.
 *
 *   node scripts/al-grammar/verify-al-wasm.mjs <wasm> [--compare <other.wasm>] [--fixture <file.al>]
 *
 * - Loads the wasm with the web-tree-sitter declared in package.json (the
 *   repo's own install when present, otherwise a temporary install of the
 *   declared range), so the check is against the runtime the chunker runs on.
 * - Requires the language's ABI to sit inside the runtime's compatible range,
 *   the language name to be "al", and the fixture to parse without ERROR.
 * - With --compare, a second wasm must produce the identical parse tree (the
 *   rebuild cross-check in build-al-wasm.sh).
 *
 * Exit code 0 = usable, 1 = not usable (reason on stderr).
 */
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");

const args = process.argv.slice(2);
const positional = [];
let compareWith = null;
let fixture = join(here, "fixtures", "verify.al");
for (let i = 0; i < args.length; i++) {
	const a = args[i];
	if (a === "--compare") compareWith = args[++i];
	else if (a === "--fixture") fixture = args[++i];
	else if (a === "-h" || a === "--help") {
		console.log("usage: verify-al-wasm.mjs <wasm> [--compare <other.wasm>] [--fixture <file.al>]");
		process.exit(0);
	} else positional.push(a);
}
const wasmPath = positional[0];
if (!wasmPath) {
	console.error("usage: verify-al-wasm.mjs <wasm> [--compare <other.wasm>] [--fixture <file.al>]");
	process.exit(2);
}

/** Resolve web-tree-sitter as the chunker does: the repo's declared dependency. */
function loadRuntime() {
	const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
	const range = pkg.dependencies?.["web-tree-sitter"];
	if (!range) throw new Error("web-tree-sitter is not a dependency of this repo");

	// Preferred: the repo's own install (exactly what the chunker loads).
	try {
		const req = createRequire(join(repoRoot, "package.json"));
		const fromRepo = req.resolve("web-tree-sitter");
		const mod = req(fromRepo);
		return { mod, source: `repo install (${fromRepo})`, req };
	} catch {
		// Not installed here: install the declared range into a scratch dir.
	}

	const scratch = mkdtempSync(join(tmpdir(), "pce-wts-"));
	const npm = process.platform === "win32" ? "npm.cmd" : "npm";
	execFileSync(npm, ["install", "--silent", "--no-audit", "--no-fund", "--prefix", scratch, `web-tree-sitter@${range}`], {
		cwd: scratch,
		stdio: ["ignore", "ignore", "inherit"],
	});
	const req = createRequire(join(scratch, "package.json"));
	const mod = req("web-tree-sitter");
	return { mod, source: `temporary install of web-tree-sitter@${range}`, req, cleanup: () => rmSync(scratch, { recursive: true, force: true }) };
}

/**
 * web-tree-sitter >= 0.25 exports { Parser, Language } as named exports. 0.22
 * exported the Parser class itself (UMD `module.exports = TreeSitter`) and hung
 * `Language` off it once the runtime initialised.
 */
function runtimeClasses(mod) {
	const Parser = typeof mod === "function" && typeof mod.init === "function" ? mod : mod?.Parser;
	return { Parser, Language: mod?.Language ?? Parser?.Language ?? null };
}

const { mod, source, cleanup } = loadRuntime();
try {
	const { Parser } = runtimeClasses(mod);
	if (!Parser) throw new Error(`this web-tree-sitter exposes no Parser (exports: ${Object.keys(mod ?? {}).join(", ")})`);
	await Parser.init();
	const Language = runtimeClasses(mod).Language;
	if (!Language) throw new Error(`this web-tree-sitter exposes no Language class (exports: ${Object.keys(mod ?? {}).join(", ")})`);

	const minCompatible = mod.MIN_COMPATIBLE_VERSION;
	const maxCompatible = mod.LANGUAGE_VERSION;

	const sourceText = readFileSync(fixture, "utf8");
	const trees = [];
	for (const path of [wasmPath, ...(compareWith ? [compareWith] : [])]) {
		const bytes = readFileSync(path);
		const lang = await Language.load(bytes);
		const abi = lang.abiVersion ?? lang.version;
		const name = lang.name ?? null;
		console.log(`${path}`);
		console.log(`  size=${bytes.length} language name=${name} abi=${abi} nodeTypes=${lang.nodeTypeCount ?? lang.types?.length}`);
		if (name !== null && name !== "al") throw new Error(`language name is ${JSON.stringify(name)}, expected "al"`);
		// A pre-0.25 runtime reports no compatible range at all; it cannot load
		// ABI 15 grammars, which is the whole reason the runtime was upgraded.
		if (maxCompatible === undefined || minCompatible === undefined) {
			throw new Error(`this web-tree-sitter publishes no ABI range (LANGUAGE_VERSION/MIN_COMPATIBLE_VERSION); it predates the 0.25 runtime and cannot load an ABI ${abi} grammar`);
		}
		if (abi < minCompatible || abi > maxCompatible) {
			throw new Error(`grammar ABI ${abi} is outside the runtime's compatible range [${minCompatible}, ${maxCompatible}]`);
		}
		const parser = new Parser();
		parser.setLanguage(lang);
		const tree = parser.parse(sourceText);
		if (!tree) throw new Error("parse returned null");
		const root = tree.rootNode;
		const sexp = root.toString();
		if (root.hasError) {
			console.error(sexp);
			throw new Error(`fixture ${fixture} parses with ERROR nodes under ${path}`);
		}
		console.log(`  fixture parses clean: ${sexp.length} chars of s-expression`);
		trees.push(sexp);
		tree.delete();
		parser.delete();
	}

	if (compareWith && trees[0] !== trees[1]) {
		throw new Error(`rebuilt wasm and committed wasm parse ${fixture} differently`);
	}
	if (compareWith) console.log(`  identical parse trees from ${wasmPath} and ${compareWith}`);

	console.log(`OK: wasm loads under web-tree-sitter from ${source}`);
	console.log(`    runtime ABI range [${minCompatible}, ${maxCompatible}]`);
} catch (err) {
	console.error(`FAIL: ${err instanceof Error ? err.message : String(err)}`);
	process.exitCode = 1;
} finally {
	cleanup?.();
}
