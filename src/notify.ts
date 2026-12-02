/**
 * Notification helpers shared by the index kicks (src/extension.ts): a readable
 * digest of a run's per-file errors, and a repeat guard for warnings that can
 * refire on every watcher tick.
 *
 * Both exist because of one incident. A watcher run re-indexes the files the
 * previous run could not finish, so while the cause persists every edit
 * produced the same toast: "watcher reindex hit 505 error(s)", five times in a
 * row. The count said how much went wrong, the repetition buried the session,
 * and neither said WHAT: the reason was in `result.errors`, which nothing
 * showed.
 */

/** An unchanged watcher warning is shown again after this long, not on every tick. */
export const WATCH_WARNING_REPEAT_MS = 10 * 60_000;

/** Longest first-error excerpt kept in a digest. */
const DIGEST_MAX_CHARS = 200;

/**
 * `3 error(s); first: Chunking failed for src/a.ts: …` — the count plus the
 * reason, on one line, whitespace-collapsed and bounded.
 */
export function summarizeErrors(errors: readonly string[]): string {
	const count = errors.length;
	const first = (errors[0] ?? "").replace(/\s+/g, " ").trim();
	const shown = first.length > DIGEST_MAX_CHARS ? `${first.slice(0, DIGEST_MAX_CHARS)}…` : first;
	if (shown === "") return `${count} error(s)`;
	return count > 1 ? `${count} error(s); first: ${shown}` : `1 error: ${shown}`;
}

export interface RepeatGuard {
	/** True when `text` should be shown now; false when it is an unchanged repeat inside the cooldown. */
	(text: string): boolean;
	/** Forget the last shown text (new session). */
	reset(): void;
}

/**
 * Lets a text through, then swallows identical texts until `cooldownMs` has
 * passed. A different text always passes, so a new cause is never hidden
 * behind an old one.
 */
export function createRepeatGuard(cooldownMs: number): RepeatGuard {
	let last: { text: string; at: number } | null = null;
	const guard = (text: string): boolean => {
		const now = Date.now();
		if (last && last.text === text && now - last.at < cooldownMs) return false;
		last = { text, at: now };
		return true;
	};
	guard.reset = (): void => {
		last = null;
	};
	return guard;
}
