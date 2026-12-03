/**
 * AST-aware code chunking via web-tree-sitter — port of upstream
 * `indexer/chunker.py` (MIT). Grammars are prebuilt WASM, so no C toolchain is
 * needed on user machines: tree-sitter-wasms for the bundled languages and a
 * vendored build for AL (`src/indexer/grammars/`, ABI 15 — the reason the
 * runtime is web-tree-sitter >= 0.25).
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "../utils.js";
import { makeChunk, type Chunk, type ChunkType } from "../types.js";

// web-tree-sitter is CJS; loaded through require so the same code path works
// under jiti (pi) and vitest.
const require = createRequire(import.meta.url);

// web-tree-sitter >= 0.25 exports a plain object with named exports
// ({ Parser, Language, Tree, Node, … }). Two poisons can hand us a bad shape
// instead, both observed in the field with the 0.22 build:
//   1. `{}` — a loader evaluating the module in a non-CJS context never runs
//      its export statement, so require() returns an empty object with no
//      SyntaxError.
//   2. the Emscripten Module (`HEAP8|HEAP16|…`) — web-tree-sitter 0.22.6
//      reassigned `module.exports = Module` INSIDE `init()`, mutating node's
//      require cache; a later re-evaluated chunker module re-required and
//      received the Module instead of the classes. 0.25 no longer does this,
//      but a stash filled before an engine swap can still carry one.
// Resolve lazily, recover via a global stash (survives a poisoned re-require),
// drop a poisoned require-cache entry once before failing with a fingerprint
// that identifies which shape we got.
//
// The stash lives on globalThis under a well-known symbol so a chunker module
// that is re-evaluated (engine swap on session_start, jiti re-instantiation)
// recovers the good binding even when its own require() hits a poisoned cache.
const PARSER_STASH = Symbol.for("pce.web-tree-sitter.Parser");

/** The two web-tree-sitter classes the chunker uses, whichever way they were exported. */
interface TreeSitterRuntime {
	/** `Parser.init()` and `new Parser()`. */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	Parser: any;
	/** `Language.load()`. */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	Language: any;
}

let cachedRuntime: TreeSitterRuntime | undefined;
// Cache a permanent resolution failure so a broken evaluation context does not
// re-require + throw on every watcher tick (that is the toast-spam from the
// incident). Cleared only by a successful resolve below, or when the bounded
// retry budget (below) allows a fresh attempt after the cache healed.
let cachedParserError: Error | undefined;
// The stash usually self-heals a later load, but if it stays empty while the
// require cache gets repaired out-of-band, retry a bounded number of times
// instead of throwing the cached error forever. Keeps the no-spam guarantee
// (at most PARSE_RETRY_LIMIT attempts per process) while not bricking a
// session whose cache healed after the first failure.
//
// Budget is TIME-WINDOWED, not a per-process total: a persistent poison must
// not re-run the full resolve cycle on every watcher tick (spam), but a require
// cache repaired out-of-band (no stash filled) must still be able to recover
// after the window rolls over. So we allow at most PARSER_RESOLVE_RETRY_LIMIT
// attempts per PARSER_RESOLVE_RETRY_WINDOW_MS; once the window has elapsed the
// budget resets automatically.
let parserResolveRetries = 0;
let parserResolveWindowStart = 0;
const PARSER_RESOLVE_RETRY_LIMIT = 3;
const PARSER_RESOLVE_RETRY_WINDOW_MS = 30_000;

/** Roll the window forward when it has elapsed, keeping the retry budget in sync. */
function rollWindowIfStale(now: number): void {
	if (now - parserResolveWindowStart >= PARSER_RESOLVE_RETRY_WINDOW_MS) {
		parserResolveRetries = 0;
		parserResolveWindowStart = now;
	}
}

/** True while the current window still has budget for another resolve attempt. */
function retryBudgetAllows(): boolean {
	const now = Date.now();
	rollWindowIfStale(now);
	return parserResolveRetries < PARSER_RESOLVE_RETRY_LIMIT;
}

/** Record one failed resolve cycle against the current window's budget. */
function noteResolveFailure(): void {
	const now = Date.now();
	rollWindowIfStale(now);
	parserResolveRetries++;
}

/** Mark a fresh success/heal: clear the cached error and reset the budget. */
function noteResolveSuccess(): void {
	parserResolveRetries = 0;
	parserResolveWindowStart = Date.now();
}

function stashRuntime(runtime: TreeSitterRuntime): TreeSitterRuntime {
        const g = globalThis as Record<PropertyKey, unknown>;
        g[PARSER_STASH] ??= runtime;
        return g[PARSER_STASH] as TreeSitterRuntime;
}

function unwrapRuntime(mod: unknown): TreeSitterRuntime | undefined {
        // The clean export carries two CLASSES: Parser (a function with a static
        // init) and Language (a function with a static load). The Emscripten
        // Module poison is a plain OBJECT with HEAP8/HEAP16… and no Parser, so
        // the class check accepts the real module and rejects the Module. Both
        // statics are class members and exist before init() runs — unlike
        // 0.22, where `Language` was only assigned in onRuntimeInitialized —
        // so they can be required here without a pre-init false negative.
        // ESM-interop shapes ({ default: { Parser, Language } }) unwrap too.
        const pick = (m: unknown): TreeSitterRuntime | undefined => {
                const candidate = m as { Parser?: unknown; Language?: unknown } | undefined;
                const { Parser, Language } = candidate ?? {};
                if (typeof Parser !== "function" || typeof (Parser as { init?: unknown }).init !== "function") return undefined;
                if (typeof Language !== "function" || typeof (Language as { load?: unknown }).load !== "function") return undefined;
                return { Parser, Language } as TreeSitterRuntime;
        };
        const m = mod as { default?: unknown } | undefined;
        return pick(mod) ?? pick(m?.default);
}

function getRuntime(): TreeSitterRuntime {
        if (cachedRuntime) return cachedRuntime;
        // Recover from a prior clean load first — the only source guaranteed to be a
        // good binding — before touching a possibly-poisoned require cache.
        // Checked BEFORE the cached error too: a later successful load (another
        // module instance, engine swap) may have populated the stash since the
        // failure, and we must self-heal instead of throwing forever.
        const g = globalThis as Record<PropertyKey, unknown>;
        // Validate the stash through unwrapRuntime before trusting it: the symbol is
        // global and could hold a bad shape (the Emscripten Module itself, or a
        // half-formed object from another module instance). A blind truthy check
        // would cement that poison forever and the cache-drop retry would never
        // run. An invalid stash is ignored and we fall through to the require path.
        const stashed = unwrapRuntime(g[PARSER_STASH]);
        if (stashed) {
                cachedRuntime = stashRuntime(stashed);
                cachedParserError = undefined;
                // Deliberately NOT noteResolveSuccess() here: a stash-heal is cheap (no
                // require cycle) and must not refill the budget, or a process that
                // ping-pongs between stash-heals and require-failures would reset the
                // counter every tick and re-run full resolve cycles indefinitely.
                return cachedRuntime;
        }
        if (cachedParserError) {
                // Only keep throwing the cached error while the windowed budget is
                // exhausted; once the window rolls over, retryBudgetAllows() resets it so
                // an out-of-band-repaired cache recovers instead of staying dead. The
                // budget is spent by noteResolveFailure() at the failure site (below), so
                // the FIRST failed cycle counts too — this branch only gates retries.
                if (!retryBudgetAllows()) throw cachedParserError;
                cachedParserError = undefined;
        }
        const resolved = require.resolve("web-tree-sitter");
        const firstMod: unknown = require(resolved);
        let runtime = unwrapRuntime(firstMod);
        let secondMod: unknown = firstMod;
        if (!runtime) {
                // Poisoned require-cache entry (empty `{}` from a non-CJS eval, or the
                // Emscripten Module left behind by 0.22's init()). Drop it and
                // re-require once through a clean native load.
                try {
                        delete require.cache[resolved];
                } catch {
                        // best effort — fall through to the diagnostic below
                }
                secondMod = require(resolved);
                runtime = unwrapRuntime(secondMod);
        }
        if (!runtime) {
                // Permanent for this context (the re-require was poisoned too): cache the
                // failure so watcher ticks do not repeat the full cycle, then throw a
                // fingerprint that splits the hypotheses on the next occurrence. Every
                // diagnostic require() stays inside try/catch — a throwing third require
                // must not discard the fingerprint we are building. The resolve path is
                // shortened to its last two segments: a deep Windows node_modules path
                // would push the keys=[…] diagnosis past the 240-char toast limit.
                let keys = "<unavailable>";
                let shape = "<unavailable>";
                // Diagnose from the ALREADY-LOADED module (secondMod, the post-drop
                // result) instead of a third require(): re-executing the poisoned module
                // a third time can run side effects (e.g. init() mutating the cache) for
                // no diagnostic benefit — the shape we care about is what the drop
                // produced. Only fall back to a fresh require if even that threw.
                try {
                        const diag = secondMod ?? require(resolved);
                        keys = Object.keys(diag ?? {}).join(",");
                        shape = typeof diag;
                } catch (diagErr) {
                        keys = `<require threw: ${diagErr instanceof Error ? diagErr.message : String(diagErr)}>`;
                        shape = "<require threw>";
                }
                const shortPath = resolved.split(/[\\/]/).slice(-2).join("/");
                cachedParserError = new Error(
                        `web-tree-sitter malformed: keys=[${keys}] typeof=${shape} ` +
                        `node=${process.version} resolve=${shortPath}`,
                );
                // Count this failed cycle against the windowed budget HERE — including the
                // first failure, which never passes through the cachedParserError gate — so
                // PARSER_RESOLVE_RETRY_LIMIT caps the per-window work exactly (the gate only
                // limits RETRIES; every failure, first or repeat, spends budget).
                noteResolveFailure();
                throw cachedParserError;
        }
        cachedRuntime = stashRuntime(runtime);
        cachedParserError = undefined;
        noteResolveSuccess();
        return cachedRuntime;
}

const FUNCTION_TYPES = new Set([
	"function_definition", "function_declaration", "generator_function_declaration",
	"method_definition", "method_declaration", "generator_method",
	"arrow_function", "function_expression",
	"function_item", "local_function_statement",
	// Constructors: a Java/C# class's constructor is a definition users search
	// for by name; missing it left holes exactly like the generator gap.
	"constructor_declaration", "compact_constructor_declaration",
	// AL (tree-sitter-al; node types from its src/node-types.json): procedures
	// and triggers are the routines users search for by name (`CalcBonus`,
	// `OnRun`). `procedure` is the named rule — the bare keyword is an
	// ANONYMOUS leaf with the same type name, which is why walk() and
	// walkImports() only classify named nodes.
	"procedure", "trigger_declaration", "interface_procedure",
	// A routine whose header (and var region) sits in `#if` arms, with the
	// shared body after `#endif`: the grammar wraps the whole thing.
	"preproc_split_procedure", "preproc_split_procedure_preamble",
	"preproc_split_trigger_preamble",
]);
const CLASS_TYPES = new Set([
	"class_definition", "class_declaration",
	"struct_declaration", "interface_declaration",
	"record_declaration", "enum_declaration",
	"type_declaration",
	"struct_item", "impl_item", "enum_item",
	// AL objects (every member of the grammar's `_object` rule): each is one
	// top-level declaration, chunked like a class so its procedures nest in it
	// as `"Object Name".Procedure`. `type_declaration` above also matches AL's
	// dotnet `type(...)` alias inside a controladdin, which is a type declaration
	// too, so the shared name is fine. Not included: `field_declaration`,
	// `enum_value_declaration`, page/view sections — members of an object, not
	// definitions of their own, and they stay inside the object's chunk.
	"table_declaration", "tableextension_declaration",
	"page_declaration", "pageextension_declaration", "pagecustomization_declaration",
	"codeunit_declaration",
	"report_declaration", "reportextension_declaration",
	"query_declaration", "xmlport_declaration",
	"enum_declaration", "enumextension_declaration", "interface_declaration",
	"controladdin_declaration", "dotnet_declaration",
	"profile_declaration", "profileextension_declaration",
	"permissionset_declaration", "permissionsetextension_declaration",
	"entitlement_declaration",
	// An object whose header sits in `#if` arms, body shared after `#endif`.
	"preproc_split_declaration",
]);
const IMPORT_TYPES = new Set([
	"import_statement", "import_from_statement",
	"import_declaration",
	"use_declaration",
	"using_directive",
	// AL: `using Microsoft.Bonus.Setup;` (a namespace, not a path: it feeds the
	// context header, never an R7 file edge) and `implements IFoo, IBar` (the
	// interfaces an object depends on).
	"using_statement", "implements_clause",
]);

/** Child node types that carry a symbol name (any language we parse). */
const NAME_TYPES = new Set([
	"identifier", "property_identifier", "type_identifier",
	"field_identifier", "name",
	"quoted_identifier",
]);

/**
 * Grammar file stems, keyed by our language id. Resolved by resolveGrammarPath():
 * a vendored grammar first (`src/indexer/grammars/<stem>.wasm`), then
 * tree-sitter-wasms/out/<stem>.wasm.
 */
const WASM_BY_LANGUAGE: Record<string, string> = {
	python: "tree-sitter-python",
	javascript: "tree-sitter-javascript",
	typescript: "tree-sitter-typescript",
	tsx: "tree-sitter-tsx",
	php: "tree-sitter-php",
	go: "tree-sitter-go",
	rust: "tree-sitter-rust",
	java: "tree-sitter-java",
	csharp: "tree-sitter-c_sharp",
	// Vendored, not in tree-sitter-wasms: ABI 15, which needs web-tree-sitter
	// >= 0.25. Provenance + rebuild: src/indexer/grammars/README.md.
	al: "tree-sitter-al",
};

/** Vendored grammar builds, relative to the package root (in the tarball: `files` ships `src`). */
const VENDORED_GRAMMARS_DIR = "src/indexer/grammars";

/**
 * The wasm file to load for a grammar stem: the vendored build when we ship
 * one, else tree-sitter-wasms'. Throws (MODULE_NOT_FOUND) when neither has it.
 *
 * Vendored grammars are looked up from the package root, not next to this
 * module: the chunker runs from `src/` (pi loads the extension's TypeScript
 * through jiti) and from `dist/` (CLI, index worker), and `src/` ships either
 * way, so one copy of a 16 MB binary serves both without a build copy step.
 */
export function resolveGrammarPath(stem: string): string {
	const moduleDir = path.dirname(fileURLToPath(import.meta.url)); // <root>/src/indexer | <root>/dist/indexer
	const vendored = path.resolve(moduleDir, "..", "..", VENDORED_GRAMMARS_DIR, `${stem}.wasm`);
	if (fs.existsSync(vendored)) return vendored;
	return require.resolve(`tree-sitter-wasms/out/${stem}.wasm`);
}

interface TsNode {
	type: string;
	/** False for anonymous nodes: punctuation and keyword leaves. Only named nodes are declarations. */
	isNamed: boolean;
	startIndex: number;
	endIndex: number;
	startPosition: { row: number; column: number };
	endPosition: { row: number; column: number };
	/** web-tree-sitter 0.25 types this as `(Node | null)[]`; use kids() to read it. */
	children: (TsNode | null)[];
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	child(i: number): any;
	namedChildCount: number;
	text: string;
}

/** Children without the null placeholders `Node.children` can contain. */
function kids(node: TsNode): TsNode[] {
	return node.children.filter((c): c is TsNode => c !== null);
}

/** What `Parser.parse()` returns in web-tree-sitter 0.25 (null when the parser
 * has no language or a progress callback cancelled). `delete` is optional only
 * for forward compatibility: every released version needs it called. */
interface ParsedTree {
	rootNode: TsNode;
	delete?(): void;
}

/** Budget for the R6 module chunk: embed/FTS cap is 5000 chars, leave room for the header. */
const MODULE_CHUNK_BUDGET_CHARS = 3000;

/** R12: default non-whitespace budget per ast-density chunk (cAST-style ~1200). */
export const DEFAULT_CHUNK_BUDGET_CHARS = 1200;

export interface ChunkingOptions {
	/** R12: `legacy` (default) walks function/class nodes; `ast-density` tiles the file into budgeted, self-contained chunks. */
	chunking?: "legacy" | "ast-density";
	/** R12: non-whitespace char budget for `ast-density`. */
	budgetChars?: number;
}

/** Internal build unit for ast-density tiling. */
interface DensityUnit {
	start: number;
	end: number;
	text: string;
	kind: ChunkType;
	unit: string | null;
	parent: string | null;
	segment: number;
}

let parserInitPromise: Promise<void> | undefined;
const languageCache = new Map<string, Promise<unknown>>();

function ensureParserInit(): Promise<void> {
	if (!parserInitPromise) {
		// Capture the promise in a local first so the rejection handler can tell
		// whether it is still the active one before clearing. getParser() can throw
		// synchronously (cachedParserError); keep the function's Promise-returning
		// contract by converting that into a rejection.
		let self: Promise<void>;
		try {
			self = getRuntime()
				.Parser.init()
				.then(() => undefined, (err: unknown) => {
					// Never cache a rejection: a transient failure (model/wasm load,
					// poisoned module) must not brick the watcher for the whole
					// session — drop the promise so the next reindex retries. Only
					// clear it if it is still this promise (a concurrent caller may
					// already have replaced it), so we never clobber a newer attempt.
					if (parserInitPromise === self) parserInitPromise = undefined;
					throw err;
				});
		} catch (err) {
			return Promise.reject(err);
		}
		parserInitPromise = self;
	}
	return parserInitPromise as Promise<void>;
}

function loadLanguage(language: string): Promise<unknown> | null {
	const stem = WASM_BY_LANGUAGE[language];
	if (!stem) return null;
	let p = languageCache.get(language);
	if (!p) {
		p = (async () => {
			await ensureParserInit();
			// Vendored first: that is the grammar we pin and ship. tree-sitter-wasms
			// is the fallback for every language it still covers.
			return getRuntime().Language.load(resolveGrammarPath(stem));
		})().catch((err: unknown) => {
			// Same rule as ensureParserInit: don't pin a rejected load forever.
			languageCache.delete(language);
			// Keep the language in the message: a watcher toast showing only
			// "web-tree-sitter malformed: …" does not say which grammar failed.
			const wrapped = new Error(
				`failed to load tree-sitter language "${language}": ${err instanceof Error ? err.message : String(err)}`,
			);
			wrapped.cause = err;
			throw wrapped;
		});
		languageCache.set(language, p);
	}
	return p;
}

export class Chunker {
	private parserPool: unknown[] = [];

	private acquireParser(): unknown {
		// Parsers are single-use-per-parse but reusable afterwards; keep a
		// small pool. tree-sitter wasm parsers are not safe to share across
		// concurrent parses, and ours are strictly synchronous, so one is
		// enough — the pool exists for future parallel workers.
		return this.parserPool.pop() ?? new (getRuntime().Parser as new () => unknown)();
	}

	private releaseParser(p: unknown): void {
		this.parserPool.push(p);
	}

	/**
	 * Run `use` on the root of one parse and release the tree before returning.
	 *
	 * web-tree-sitter keeps the C tree on its own WASM heap and never frees it
	 * from JS (0.25 has no FinalizationRegistry either: `delete` is the only
	 * free): an undeleted tree leaks roughly fifty times the source size (a
	 * 1.5 MB bundle cost ~75 MB per parse, measured against the module's 2 GB
	 * ceiling). Each AST file is parsed twice (chunks, then imports), so a run
	 * over a few hundred bundles exhausted the heap mid-run. tree-sitter then
	 * aborts, and every later parse fails too, which silently dropped the rest
	 * of the run from the index (on a VS Code extension project: all of `src/`).
	 */
	private withParsedTree<T>(parser: unknown, source: string, use: (root: TsNode) => T): T {
		const tree = (parser as { parse(s: string): ParsedTree | null }).parse(source);
		// 0.25 returns null instead of throwing when the parser has no language or a
		// progress callback cancelled. We set the language before every parse and
		// pass no callback, so this is a runtime state no per-file retry fixes.
		if (!tree) {
			const hasLanguage = Boolean((parser as { language?: unknown }).language);
			throw new Error(
				`tree-sitter returned no tree (${hasLanguage ? "parse cancelled" : "parser has no language"})`,
			);
		}
		try {
			return use(tree.rootNode);
		} finally {
			tree.delete?.();
		}
	}

	/** Parse + chunk. Returns [] when the language is unsupported (caller falls back). */
	chunk(source: string, filePath: string, language: string): Chunk[] {
		const langPromise = loadLanguage(language);
		if (!langPromise) return [];
		// Languages are cached promises, but chunk() is sync. The caller
		// (pipeline) awaits `warmup(language)` on first use, so by the time
		// chunk() runs the Language object is in the sync cache below.
		const lang = syncLanguageCache.get(language);
		if (!lang) {
			throw new Error(`language ${language} not warmed up — call await warmupLanguages() first`);
		}

		const parser = this.acquireParser();
		try {
			(parser as { setLanguage(l: unknown): void }).setLanguage(lang);
			// Parse the JS string (not bytes): web-tree-sitter rejects a Uint8Array
			// here, and `node.text` slices UTF-8 correctly, so chunk content stays
			// intact across multi-byte characters.
			return this.withParsedTree(parser, source, (root) => {
				const found: Chunk[] = [];
				this.walk(root, source, filePath, language, found);
				return dedupeSpans(found);
			});
		} finally {
			this.releaseParser(parser);
		}
	}

	chunkWithImports(
		source: string,
		filePath: string,
		language: string,
		options: ChunkingOptions = {},
	): { chunks: Chunk[]; imports: string[]; importSpecs: string[] } {
		const chunks =
			options.chunking === "ast-density"
				? this.chunkAstDensity(source, filePath, language, options.budgetChars ?? DEFAULT_CHUNK_BUDGET_CHARS)
				: this.chunk(source, filePath, language);
		const extracted = this.extractImports(source, language);
		const imports = extracted.imports;
		const importSpecs = extracted.rawSpecs;
		// Always attempt the module chunk, even with zero children: a file of
		// pure top-level code (config tables, scripts) still needs a chunk, and
		// this makes the pipeline's whole-file fallback a rare safety net.
		const moduleChunk = this.buildModuleChunk(source, filePath, language, chunks);
		if (moduleChunk) chunks.push(moduleChunk);
		return { chunks, imports, importSpecs };
	}

	/**
	 * R6: one `module` chunk per AST file covering what the function/class walk
	 * leaves out — imports, top-level consts, type declarations, comments.
	 *
	 * Without it, module-level content (`DEFAULT_IGNORE = [...]`, config keys,
	 * prompt strings) was retrievable by NO path: eval queries about defaults
	 * scored exactly zero. Chunks carry `chunkType: "module"` which doubles as
	 * the parent marker: the retriever exempts module chunks from overlap
	 * dedupe (their span covers the whole file) and serves them as the
	 * small-to-big parent context of a hit.
	 */
	private buildModuleChunk(source: string, filePath: string, language: string, children: Chunk[]): Chunk | null {
		const lines = source.split("\n");
		const covered = new Array<boolean>(lines.length).fill(false);
		for (const c of children) {
			for (let i = Math.max(0, c.startLine - 1); i < Math.min(lines.length, c.endLine); i++) covered[i] = true;
		}
		const uncovered = lines
			.map((line, i) => ({ line, i }))
			.filter(({ line, i }) => !covered[i] && line.trim().length > 0)
			.map(({ line }) => line);

		const defines = children
			.map((c) => (typeof c.metadata["unit"] === "string" ? (c.metadata["unit"] as string) : null))
			.filter((u): u is string => !!u && !u.includes("."));
		const parts = [...uncovered];
		if (defines.length > 0) parts.push(`defines: ${[...new Set(defines)].slice(0, 30).join(", ")}`);
		if (parts.length === 0) return null;

		let body = parts.join("\n");
		if (body.length > MODULE_CHUNK_BUDGET_CHARS) {
			// Keep the head: imports and first declarations carry the module shape.
			let cut = 0;
			let used = 0;
			for (const part of parts) {
				if (used + part.length + 1 > MODULE_CHUNK_BUDGET_CHARS) break;
				used += part.length + 1;
				cut++;
			}
			body = `${parts.slice(0, Math.max(1, cut)).join("\n")}\n…[module context truncated]`;
		}

		const endLine = Math.max(1, lines.length - (lines[lines.length - 1] === "" ? 1 : 0));
		const id = sha256Hex(`${filePath}:module`).slice(0, 16);
		const base = filePath.split("/").pop()!.replace(/\.[^.]+$/, "");
		return makeChunk({
			id,
			content: body,
			chunkType: "module",
			filePath,
			startLine: 1,
			endLine,
			language,
			metadata: { unit: base, tier: "parent" },
		});
	}

	private walk(node: TsNode, source: string, filePath: string, language: string, chunks: Chunk[], ancestors: string[] = []): void {
		let unit: string | null = null;
		// Named nodes only: anonymous leaves carry keyword/punctuation text under
		// their own type name (AL has an anonymous `procedure` leaf under each
		// `procedure_keyword`), and a keyword is never a definition.
		if (node.isNamed && FUNCTION_TYPES.has(node.type)) {
			unit = nodeUnit(node, ancestors);
			chunks.push(this.nodeToChunk(node, source, filePath, language, "function", unit));
		} else if (node.isNamed && CLASS_TYPES.has(node.type)) {
			unit = nodeUnit(node, ancestors);
			chunks.push(this.nodeToChunk(node, source, filePath, language, "class", unit));
		}
		// Descendants inherit the enclosing chain: `PaymentGateway.refund`.
		const name = unit?.split(".").pop();
		const chain = name ? [...ancestors, name] : ancestors;
		for (const child of kids(node)) {
			this.walk(child, source, filePath, language, chunks, chain);
		}
	}

	private nodeToChunk(node: TsNode, source: string, filePath: string, language: string, chunkType: ChunkType, unit: string | null = null): Chunk {
		// node.text is sliced correctly by the binding (UTF-8 aware).
		void source;
		const content = node.text;
		const startLine = node.startPosition.row + 1;
		const endLine = node.endPosition.row + 1;
		const id = sha256Hex(`${filePath}:${startLine}:${endLine}:${content.slice(0, 100)}`).slice(0, 16);
		return makeChunk({ id, content, chunkType, filePath, startLine, endLine, language, metadata: unit ? { unit } : {} });
	}

	/**
	 * R12: cAST-style split-merge. Tiles the file into top-level segments,
	 * splits oversized ones at syntactic children (line windows only at
	 * leaves), then greedily merges small adjacent siblings up to the budget.
	 * Concatenating the returned chunks in order (excluding the module chunk)
	 * reproduces the source byte-for-byte.
	 */
	private chunkAstDensity(source: string, filePath: string, language: string, budget: number): Chunk[] {
		const lang = syncLanguageCache.get(language);
		if (!lang) {
			throw new Error(`language ${language} not warmed up — call await warmupLanguages() first`);
		}
		const parser = this.acquireParser();
		try {
			(parser as { setLanguage(l: unknown): void }).setLanguage(lang);
			const units = this.withParsedTree(parser, source, (root) => splitNode(root, source, budget, 0, source.length, null));
			const merged = mergeUnits(units, source, budget);
			const chunks: Chunk[] = merged.map((u, i) => {
				const startLine = offsetToLine(source, u.start);
				const endLine = offsetToLine(source, Math.max(u.start, u.end - 1));
				const id = sha256Hex(`${filePath}:${u.start}:${u.end}:${i}:${u.text.slice(0, 100)}`).slice(0, 16);
				const metadata: Record<string, unknown> = {};
				if (u.unit) metadata["unit"] = u.unit;
				if (u.parent) metadata["parent"] = u.parent;
				if (u.segment > 0) metadata["segment"] = String(u.segment);
				return makeChunk({ id, content: u.text, chunkType: u.kind, filePath, startLine, endLine, language, metadata });
			});
			return dedupeSpans(chunks);
		} finally {
			this.releaseParser(parser);
		}
	}

	private extractImports(source: string, language: string): { imports: string[]; rawSpecs: string[] } {
		const lang = syncLanguageCache.get(language);
		if (!lang) return { imports: [], rawSpecs: [] };
		const parser = this.acquireParser();
		try {
			(parser as { setLanguage(l: unknown): void }).setLanguage(lang);
			const imports: string[] = [];
			const rawSpecs: string[] = [];
			this.withParsedTree(parser, source, (root) => this.walkImports(root, language, imports, rawSpecs));
			return { imports: [...new Set(imports)], rawSpecs: [...new Set(rawSpecs)] };
		} finally {
			this.releaseParser(parser);
		}
	}

	private walkImports(node: TsNode, language: string, imports: string[], rawSpecs: string[]): void {
		if (node.isNamed && IMPORT_TYPES.has(node.type)) {
			imports.push(...parseImportModules(node, language));
			const raw = parseImportModuleRaw(node);
			if (raw) rawSpecs.push(raw);
		}
		for (const child of kids(node)) {
			this.walkImports(child, language, imports, rawSpecs);
		}
	}
}

function firstChildOfType(node: TsNode, types: string[]): TsNode | null {
	for (const child of kids(node)) {
		if (types.includes(child.type)) return child;
	}
	return null;
}

/**
 * `Class.method` / `functionName` for a chunk, from the first name-bearing
 * child plus the enclosing chain. Used by the R1 context header and by the
 * symbol path in retrieval (exact identifier hits rank by name, not vibes).
 *
 * The name child is picked by TYPE priority, not document order: for a Java
 * method with a reference-type return (`Result compute()`), the return type
 * is a `type_identifier` that appears BEFORE the method name — picking the
 * first name-bearing child mislabeled the unit as `Result` and broke exact
 * symbol lookup. Field/property identifiers win, plain identifiers come
 * next, type identifiers only as a last resort.
 */
const NAME_TYPE_PRIORITY: Record<string, number> = {
	field_identifier: 0,
	property_identifier: 0,
	identifier: 1,
	name: 1,
	// AL names its objects and fields with quoted tokens (`"Bonus Header"`).
	quoted_identifier: 1,
	type_identifier: 2,
};

function nodeUnit(node: TsNode, ancestors: string[]): string | null {
	let best: { name: string; priority: number } | null = null;
	for (const child of kids(node)) {
		const priority = NAME_TYPE_PRIORITY[child.type];
		if (priority === undefined) continue;
		// Quotes are syntax, not part of the symbol: AL's `"Bonus Header"` is the
		// unit `Bonus Header`, so exact-name lookup and the `Object.Procedure`
		// chain work on the name users type.
		const text = child.type === "quoted_identifier" ? child.text.trim().replace(/^"|"$/g, "") : child.text?.trim();
		if (!text) continue;
		if (!best || priority < best.priority) best = { name: text, priority };
	}
	const name = best?.name;
	if (name && ancestors.length > 0) return [...ancestors, name].join(".");
	if (name) return name;
	if (ancestors.length > 0) return ancestors.join(".");
	return null;
}

function firstChild(node: TsNode): TsNode | null {
	return kids(node)[0] ?? null;
}

/** Drop chunks covering the exact same span twice (same id ⇒ same span). */
function dedupeSpans(chunks: Chunk[]): Chunk[] {
	const seen = new Set<string>();
	const out: Chunk[] = [];
	for (const chunk of chunks) {
		if (seen.has(chunk.id)) continue;
		seen.add(chunk.id);
		out.push(chunk);
	}
	return out;
}

// ── R12: ast-density helpers ─────────────────────────────────────────────────

function nonWsLength(text: string): number {
	let n = 0;
	for (const ch of text) if (!/\s/.test(ch)) n++;
	return n;
}

function offsetToLine(source: string, offset: number): number {
	let line = 1;
	for (let i = 0; i < offset && i < source.length; i++) if (source[i] === "\n") line++;
	return line;
}

function classifyNode(node: TsNode): ChunkType {
	// Named nodes only, like walk(): an anonymous keyword leaf is trivia.
	if (node.isNamed && FUNCTION_TYPES.has(node.type)) return "function";
	if (node.isNamed && CLASS_TYPES.has(node.type)) return "class";
	return "doc";
}

/**
 * Tile [rangeStart, rangeEnd) of `source` at node children boundaries: the
 * gap before each child is attached to that child (leading comments travel
 * with the declaration they precede), so the units cover the range with no
 * holes. Oversized children recurse; children without useful children fall
 * back to line windows. The cAST insight: syntax boundaries first, character
 * windows only where syntax runs out.
 */
function splitNode(node: TsNode, source: string, budget: number, rangeStart: number, rangeEnd: number, parentUnit: string | null): DensityUnit[] {
	const units: DensityUnit[] = [];
	const children = kids(node);
	if (children.length === 0 || rangeEnd <= rangeStart) {
		return splitByLines(source, rangeStart, rangeEnd, budget, parentUnit);
	}
	for (let i = 0; i < children.length; i++) {
		const kid = children[i]!;
		const segStart = i === 0 ? rangeStart : children[i - 1]!.endIndex;
		const segEnd = i === children.length - 1 ? rangeEnd : kid.endIndex;
		if (segEnd <= segStart) continue;
		const text = source.slice(segStart, segEnd);
		if (nonWsLength(text) <= budget) {
			const unit = nodeUnit(kid, parentUnit ? [parentUnit] : []);
			units.push({ start: segStart, end: segEnd, text, kind: classifyNode(kid), unit, parent: parentUnit, segment: 0 });
		} else {
			const ownName = nodeUnit(kid, []) ?? parentUnit;
			units.push(...splitNode(kid, source, budget, segStart, segEnd, ownName));
		}
	}
	// Re-number segments within this range so ids stay unique on sibling spans.
	let seg = 0;
	for (const u of units) {
		if (u.parent === parentUnit) u.segment = seg++;
	}
	return units;
}

/** Leaf fallback: budget-sized line windows over [start, end). */
function splitByLines(source: string, start: number, end: number, budget: number, parentUnit: string | null): DensityUnit[] {
	const units: DensityUnit[] = [];
	let unitStart = start;
	let used = 0;
	let pos = start;
	while (pos < end) {
		let nl = source.indexOf("\n", pos);
		if (nl === -1 || nl >= end) nl = end - 1;
		const lineEnd = nl + 1;
		const line = source.slice(pos, lineEnd);
		const lineNw = nonWsLength(line);
		if (used > 0 && used + lineNw > budget) {
			units.push({ start: unitStart, end: pos, text: source.slice(unitStart, pos), kind: "doc", unit: parentUnit, parent: parentUnit, segment: units.length });
			unitStart = pos;
			used = 0;
		}
		used += lineNw;
		pos = lineEnd;
	}
	if (pos > unitStart) {
		units.push({ start: unitStart, end: pos, text: source.slice(unitStart, pos), kind: "doc", unit: parentUnit, parent: parentUnit, segment: units.length });
	}
	return units;
}

/** Greedy-merge adjacent TRIVIA units while the combination stays within budget. Named units (functions/classes) never merge with siblings: the eval showed that gluing a small function into a budget-sized blob costs the symbol signal (metadata.unit) and dilutes the hash-embedding — R@10 dropped .936 → .772. Trivia (imports, comments, top-level statements) is what needs gluing to become self-contained. */
function mergeUnits(units: DensityUnit[], source: string, budget: number): DensityUnit[] {
	const isTrivia = (u: DensityUnit) => u.unit === null && u.kind === "doc";
	const out: DensityUnit[] = [];
	for (const u of units) {
		const last = out[out.length - 1];
		if (
			last &&
			last.end === u.start &&
			isTrivia(last) &&
			isTrivia(u) &&
			nonWsLength(last.text) + nonWsLength(u.text) <= budget
		) {
			last.end = u.end;
			last.text = source.slice(last.start, last.end);
		} else {
			out.push({ ...u });
		}
	}
	return out;
}

/**
 * Normalize a JS/TS module specifier to a stable root segment.
 *
 * Handles relative specifiers (`./http.js`, `../lib/db`) which upstream's
 * raw `split("/")[0]` reduces to just `.` or `..` — useless for graph
 * expansion, and relative imports are the common case in JS/TS projects.
 */
function normalizeModuleSpecifier(raw: string): string {
	let spec = raw.trim();
	while (spec.startsWith("./") || spec.startsWith("../")) {
		spec = spec.startsWith("./") ? spec.slice(2) : spec.slice(3);
	}
	if (!spec) return raw;
	const segments = spec.split("/");
	if (spec.startsWith("@")) return segments.slice(0, 2).join("/");
	return segments[0]!;
}

/**
 * Port of upstream `_parse_import_module`, returning every module an import
 * node names: one for most syntaxes, several for AL's `implements IFoo, IBar`.
 * Each is reduced to its root segment (first path part for JS/TS, first dotted
 * segment for Python/C#/AL namespaces, the crate for Rust).
 */
function parseImportModules(node: TsNode, _language: string): string[] {
	const textOf = (n: TsNode) => n.text;
	if (node.type === "import_statement") {
		// Python "import os" / aliased; also JS "import X from 'mod'" (string child).
		const stringChild = firstChildOfType(node, ["string"]);
		if (stringChild) return [normalizeModuleSpecifier(textOf(stringChild).replace(/^['"]|['"]$/g, ""))];
		const dotted = firstChildOfType(node, ["dotted_name", "aliased_import"]);
		if (dotted) {
			const name = textOf(dotted).split(" as ")[0]!.trim();
			return [name.split(".")[0]!];
		}
	} else if (node.type === "import_from_statement") {
		for (const child of kids(node)) {
			if (child.type === "dotted_name" || child.type === "relative_import") {
				const name = textOf(child).trim().replace(/^\.+/, "");
				if (name) return [name.split(".")[0]!];
			}
		}
	} else if (node.type === "using_directive") {
		const child = firstChildOfType(node, ["qualified_name", "identifier"]);
		if (child) return [textOf(child).trim().split(".")[0]!];
	} else if (node.type === "import_declaration") {
		const stringChild = firstChildOfType(node, ["string"]);
		if (stringChild) return [normalizeModuleSpecifier(textOf(stringChild).replace(/^['"]|['"]$/g, ""))];
	} else if (node.type === "use_declaration") {
		// Rust: use std::collections::HashMap; take the crate root.
		const child = firstChild(node);
		if (child) {
			const text = textOf(child).trim();
			const crateRoot = text.split("::")[0]!;
			const root = crateRoot.replace(/^crate::|^self::|^super::/, "");
			if (root) return [root];
		}
	} else if (node.type === "using_statement") {
		// AL: `using Microsoft.Bonus.Setup;` names a namespace, handled like C#'s
		// `using`: its root. Never a file path, so it gets no R7 edge, only the
		// context header.
		const child = firstChildOfType(node, ["namespace_name"]);
		if (child) return [textOf(child).trim().split(".")[0]!];
	} else if (node.type === "implements_clause") {
		// AL: `codeunit 50100 "X" implements IFoo, IBar` — one dependency per
		// interface; the first segment of a dotted name, like every other root.
		return kids(node)
			.filter((c) => c.type === "identifier" || c.type === "quoted_identifier")
			.map((c) => c.text.trim().replace(/^"|"$/g, "").split(".")[0]!)
			.filter((name) => name.length > 0);
	}
	return [];
}

/**
 * R7: the RAW specifier of a JS/TS string import (`./b.js`, not `b.js`).
 * Import resolution in the pipeline needs it; returns null for syntaxes
 * that carry no path-like specifier (Python dotted names, Rust paths).
 */
function parseImportModuleRaw(node: TsNode): string | null {
	if (node.type !== "import_statement" && node.type !== "import_declaration") return null;
	const stringChild = firstChildOfType(node, ["string"]);
	if (!stringChild) return null;
	return stringChild.text.replace(/^['"]|['"]$/g, "");
}

/** Sync cache of loaded Language objects (promises resolved during warmup). */
const syncLanguageCache = new Map<string, unknown>();

/** Await before first chunk so chunk() can stay synchronous. */
export async function warmupLanguages(languages: Iterable<string>): Promise<void> {
	for (const language of languages) {
		if (syncLanguageCache.has(language)) continue;
		const p = loadLanguage(language);
		if (p) syncLanguageCache.set(language, await p);
	}
}

export function isAstLanguage(language: string): boolean {
	return language in WASM_BY_LANGUAGE;
}

/**
 * True for a failure of the tree-sitter WASM runtime itself (an abort inside
 * the module, or a trap such as `table index is out of bounds`), as opposed
 * to a problem with one file. After one of these every later parse on the same
 * runtime fails too, which is why the pipeline stops chunking AST files for
 * the rest of the run instead of reporting each one.
 *
 * The web-tree-sitter release build carries no -sASSERTIONS, so an abort
 * carries no reason; the messages below are the shapes its runtime produces.
 */
export function isParserRuntimeFault(err: unknown): boolean {
	// `instanceof WebAssembly.RuntimeError`, spelled by class name because this
	// project's lib set has no DOM value for the `WebAssembly` global.
	if (err instanceof Error && err.constructor.name === "RuntimeError") return true;
	if (!(err instanceof Error)) return false;
	return /Aborted\(\)|out of bounds|\bunreachable\b|null function or function signature mismatch|stack overflow/i.test(err.message);
}
