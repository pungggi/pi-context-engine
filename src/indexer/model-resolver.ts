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
import type { Config } from "../config.js";
import { DEFAULT_CODE_MODEL, DEFAULT_LOCAL_MODEL, DEFAULT_PROSE_MODEL } from "./embedder.js";
import { DATA_EXTENSIONS, LANGUAGE_MAP, languageForExtension } from "./languages.js";
import { isAstLanguage } from "./chunker.js";
import { isProseLanguage } from "./prose-chunker.js";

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
