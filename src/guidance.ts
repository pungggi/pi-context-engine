/**
 * System-prompt guidance for the package's own tools.
 *
 * Why this ships with the package: retrieval quality depends on how the
 * query is written, and the tool's `promptSnippet`/`promptGuidelines` only
 * say "use this instead of grep/read". Everything specific to *this*
 * package's semantics has to travel with the package, or it drifts the
 * moment a tool parameter changes.
 *
 * Why it is short: every request of every session with `context_search`
 * active pays for this section, so it carries only the rules a model cannot
 * infer from the tool description (about 120 tokens). The detail (examples,
 * query iteration, confidence hints, index lifecycle) lives in the bundled
 * `context-search` skill, which the model reads only when a search needs it.
 *
 * Injection is gated on two conditions so the section never lands where it
 * does not pay for itself:
 *  1. `context_search` must be in the run's selected tools
 *  2. `guidance.enabled` must be true in config (default true)
 *
 * Registered through `systemPromptOptions.sections` rather than a forced
 * `systemPrompt`: pi replays and diffs structured sections like any other, so
 * the transcript stays stable instead of freezing a whole-prompt override.
 */

export const CONTEXT_SEARCH_SECTION_KEY = "context_search_guidelines";

/** Name of the bundled skill (`skills/<name>/SKILL.md`) that carries the detail. */
export const CONTEXT_SEARCH_SKILL = "context-search";

/** Minimal shape of the mutable prompt options this module touches. */
export interface GuidanceTarget {
	selectedTools: string[];
	sections: Record<string, string>;
}

export const CONTEXT_SEARCH_GUIDELINES =
	"`context_search` semantically searches this project's index (tree-sitter chunks, vector + BM25, confidence-scored). " +
	"Use it before grep or read when exploring unfamiliar code. " +
	"Ask in plain words, naming files, symbols or behavior and the detail you want; vague queries score low. " +
	"Hits are compressed chunks: expand one from a codemode script if too short. " +
	"Read a file before editing it. " +
	`Full guidance: skill \`${CONTEXT_SEARCH_SKILL}\`.`;

/**
 * Apply the guidance section to mutable prompt options.
 * No-op (and safe to call on every run) when the tool is inactive or the
 * user turned guidance off. Returns whether it injected, for tests.
 */
export function applyContextSearchGuidance(options: GuidanceTarget, enabled: boolean): boolean {
	if (!enabled) return false;
	if (!options.selectedTools.includes("context_search")) return false;
	options.sections[CONTEXT_SEARCH_SECTION_KEY] = CONTEXT_SEARCH_GUIDELINES;
	return true;
}
