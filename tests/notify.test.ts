/**
 * Notification helpers (src/notify.ts): error digests that name the cause, and
 * the repeat guard that kept "watcher reindex hit 505 error(s)" from landing
 * five times in a row.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRepeatGuard, summarizeErrors, WATCH_WARNING_REPEAT_MS } from "../src/notify.js";

describe("summarizeErrors", () => {
	it("names a single error", () => {
		expect(summarizeErrors(["Chunking failed for src/a.ts: boom"])).toBe("1 error: Chunking failed for src/a.ts: boom");
	});

	it("gives the count and the first reason", () => {
		const digest = summarizeErrors(["first", "second", "third"]);
		expect(digest).toBe("3 error(s); first: first");
	});

	it("collapses whitespace and bounds the excerpt", () => {
		const long = `Chunking failed for a.ts: ${"x".repeat(400)}`;
		const digest = summarizeErrors([`  ${long}\n\n  `, "second"]);
		expect(digest.startsWith("2 error(s); first: ")).toBe(true);
		expect(digest.length).toBeLessThan("2 error(s); first: ".length + 202);
		expect(digest.endsWith("…")).toBe(true);
		expect(digest).not.toMatch(/\s\s/);
	});

	it("survives an empty or blank first error", () => {
		expect(summarizeErrors([])).toBe("0 error(s)");
		expect(summarizeErrors(["   "])).toBe("1 error(s)");
	});
});

describe("createRepeatGuard", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("lets a warning through once, then swallows identical repeats", () => {
		const guard = createRepeatGuard(WATCH_WARNING_REPEAT_MS);
		expect(guard("same")).toBe(true);
		expect(guard("same")).toBe(false);
		expect(guard("same")).toBe(false);
	});

	it("always lets a different warning through", () => {
		const guard = createRepeatGuard(WATCH_WARNING_REPEAT_MS);
		expect(guard("cause a")).toBe(true);
		expect(guard("cause b")).toBe(true);
		expect(guard("cause a")).toBe(true);
	});

	it("shows an unchanged warning again after the cooldown", () => {
		const guard = createRepeatGuard(WATCH_WARNING_REPEAT_MS);
		expect(guard("same")).toBe(true);
		vi.advanceTimersByTime(WATCH_WARNING_REPEAT_MS - 1);
		expect(guard("same")).toBe(false);
		vi.advanceTimersByTime(1);
		expect(guard("same")).toBe(true);
	});

	it("forgets the last warning on reset", () => {
		const guard = createRepeatGuard(WATCH_WARNING_REPEAT_MS);
		expect(guard("same")).toBe(true);
		guard.reset();
		expect(guard("same")).toBe(true);
	});
});
