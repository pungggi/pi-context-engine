/**
 * Project-aware local embedding model resolution (issue #53).
 *
 * One resolver, two call sites: engine.getEmbedder() (query side) and
 * pipeline ensureEmbedder() (index side) both call resolveLocalModel with
 * the same project profile, so they can never pick different models.
 *
 * The profile is a pure function over a list of project-relative paths —
 * no filesystem access — so it is trivially unit-testable and can be
 * recomputed from the walk the pipeline already does.
 */
import path from "node:path";
import type { Config, EmbeddingPartition } from "../config.js";
import { DEFAULT_CODE_MODEL, DEFAULT_LOCAL_MODEL, DEFAULT_PROSE_MODEL } from "./embedder.js";
import { DATA_EXTENSIONS, LANGUAGE_MAP, languageForExtension } from "./languages.js";
import { isAstLanguage } from "./chunker.js";
import { isProseLanguage } from "./prose-chunker.js";
import { sha256Hex } from "../utils.js";

/** Files whose ratio decides the auto model. Threshold from embedding.code_ratio. */
export const DEFAULT_CODE_RATIO = 0.4;

/** What the index/query pipeline knows about a project's file mix. */
export interface ProjectProfile {
	/** Files whose extension maps to an AST (tree-sitter) language. */
	codeFiles: number;
	/** Files whose extension maps to a prose language (markdown/plaintext). */
	proseFiles: number;
	/** codeFiles / total files (0 when the project is empty). */
	codeRatio: number;
	/** `code` when codeRatio >= threshold, else `prose`. */
	kind: "code" | "prose";
}

/** Which local model a run resolved to, and why. */
export interface ResolvedLocalModel {
	/** Concrete transformers.js model id (never "auto"/"local"). */
	model: string;
	/** `config`: explicit embedding.model (incl. legacy "local"); `code`/`prose`: auto pick. */
	reason: "config" | "code" | "prose";
	/** Profile code ratio at decision time (0 when unknown). */
	codeRatio: number;
}

/**
 * Classify one project-relative path for the auto embedding-model profile.
 * Code = any extension LANGUAGE_MAP knows that is not a data format (issue
 * #56: this deliberately does NOT depend on `isAstLanguage`, which only
 * covers the grammars the chunker ships). Prose = markdown or unmapped
 * (plaintext). Data/config formats count toward neither bucket but stay in
 * the ratio denominator — they are still indexed files.
 */
export function classifyRelPath(relPath: string): "code" | "prose" | "other" {
	const ext = path.extname(relPath).toLowerCase();
	const language = languageForExtension(ext);
	if (isProseLanguage(language)) return "prose";
	if (DATA_EXTENSIONS.has(ext)) return "other";
	if (isAstLanguage(language) || ext in LANGUAGE_MAP) return "code";
	return "other";
}

/**
 * Compute the project profile from project-relative paths. Pure: no I/O, no
 * config reads beyond the threshold. Recomputed on every full walk by the
 * pipeline (the walk is already paid for) and persisted in the manifest for
 * the query side.
 */
export function computeProjectProfile(relPaths: string[], codeRatioThreshold = DEFAULT_CODE_RATIO): ProjectProfile {
	let codeFiles = 0;
	let proseFiles = 0;
	for (const rel of relPaths) {
		const kind = classifyRelPath(rel);
		if (kind === "code") codeFiles += 1;
		else if (kind === "prose") proseFiles += 1;
	}
	const total = relPaths.length;
	const codeRatio = total > 0 ? codeFiles / total : 0;
	return {
		codeFiles,
		proseFiles,
		codeRatio,
		kind: codeRatio >= codeRatioThreshold ? "code" : "prose",
	};
}

/**
 * Resolve the LOCAL embedding model. `embedding.model` in config always
 * wins: an explicit model id passes through, the legacy value "local" keeps
 * meaning all-MiniLM-L6-v2. "auto" (the default) picks the code or prose
 * model from the project profile. A null profile (never indexed, unreadable)
 * resolves to the prose default.
 */
export function resolveLocalModel(opts: {
	config: Pick<Config, "embeddingModel" | "embeddingCodeModel" | "embeddingProseModel">;
	profile: ProjectProfile | null;
}): ResolvedLocalModel {
	const wanted = opts.config.embeddingModel.trim();
	if (wanted !== "" && wanted !== "auto") {
		return {
			model: wanted === "local" ? DEFAULT_LOCAL_MODEL : wanted,
			reason: "config",
			codeRatio: opts.profile?.codeRatio ?? 0,
		};
	}
	const profile = opts.profile;
	if (profile && profile.kind === "code") {
		return {
			model: opts.config.embeddingCodeModel.trim() || DEFAULT_CODE_MODEL,
			reason: "code",
			codeRatio: profile.codeRatio,
		};
	}
	return {
		model: opts.config.embeddingProseModel.trim() || DEFAULT_PROSE_MODEL,
		reason: "prose",
		codeRatio: profile?.codeRatio ?? 0,
	};
}

// ── Issue #55: per-folder partitions ─────────────────────────────────────────

/** The default-partition vector table (unchanged name: zero migration). */
export const DEFAULT_VEC_TABLE = "chunks_vec";

/**
 * Vector table name for an embedding model. The default partition keeps the
 * historical `chunks_vec`; every other model gets its own table, keyed by the
 * first 8 hex of the model id's SHA-256 so the name is a valid, stable SQLite
 * identifier regardless of the characters in the model id.
 */
export function partitionTableName(model: string): string {
	return `chunks_vec_p_${sha256Hex(model).slice(0, 8)}`;
}

const globCache = new Map<string, (relPath: string) => boolean>();

/**
 * Minimal `**` / `*` / `?` glob → predicate over project-relative posix
 * paths. Rules, chosen to be consistent with how the index policy reads
 * globs (`.cceignore`: a pattern with a `/` is anchored at the project root):
 *
 * - `**` spans any number of path segments (including none).
 * - a single `*` matches within one segment; `?` matches one character.
 * - a glob with no `/` is matched against the whole path OR any suffix of
 *   segments, so `*.py` and `tools` behave like gitignore's unanchored
 *   patterns.
 * - otherwise the glob is anchored at the project root.
 *
 * Deliberately no new dependency: minimatch is only in the tree
 * transitively (a dev dependency of pi), so the runtime package cannot rely
 * on it. Compiled predicates are memoized per glob.
 */
export function compilePartitionGlob(glob: string): (relPath: string) => boolean {
	const cached = globCache.get(glob);
	if (cached) return cached;
	const normalized = glob.trim().replace(/\\/g, "/").replace(/^\.\//, "");
	const unanchored = !normalized.includes("/");
	const source = globToRegExpSource(normalized);
	const fullRe = new RegExp(`^(?:${source})$`);
	const suffixRe = unanchored ? new RegExp(`^(?:[^/]+/)*${source}$`) : null;
	const predicate = (relPath: string): boolean => {
		const rel = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
		return fullRe.test(rel) || (suffixRe !== null && suffixRe.test(rel));
	};
	if (globCache.size > 512) globCache.clear();
	globCache.set(glob, predicate);
	return predicate;
}

function globToRegExpSource(glob: string): string {
	let out = "";
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i]!;
		if (ch === "*") {
			if (glob[i + 1] === "*") {
				if (glob[i + 2] === "/") {
					// `**/` in the middle: any number of whole segments (incl. none),
					// so `a/**/b` also matches `a/b`.
					out += "(?:[^/]+/)*";
					i += 2;
				} else {
					// `**` at the end of a segment: everything below, so `tools/**`
					// matches `tools/build.py` and `tools/a/b/c.py` alike.
					out += ".*";
					i += 1;
				}
			} else {
				out += "[^/]*";
			}
		} else if (ch === "?") {
			out += "[^/]";
		} else if ("/+?(){}.!|\\^$[]".includes(ch)) {
			out += `\\${ch}`;
		} else {
			out += ch;
		}
	}
	return out;
}

/**
 * Model a file is embedded with: the FIRST partition whose glob matches the
 * project-relative path wins; with no match the default model applies.
 * Pure — the pipeline (index side) and the engine (query side) share it, so
 * both agree on which table a file's vectors live in.
 */
export function resolveModelForFile(relPath: string, partitions: EmbeddingPartition[], defaultModel: string): string {
	for (const partition of partitions) {
		if (compilePartitionGlob(partition.glob)(relPath)) return partition.model;
	}
	return defaultModel;
}

/** Distinct models the partitions name, in config order. */
export function partitionModels(partitions: EmbeddingPartition[]): string[] {
	const out: string[] = [];
	for (const p of partitions) if (!out.includes(p.model)) out.push(p.model);
	return out;
}
