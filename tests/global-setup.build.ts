// Runs once before any test file (vitest.config.ts `globalSetup`): compile the
// package so the shipped index worker exists and is not older than src/.
//
// In globalSetup rather than inside tests/offload.test.ts on purpose: a build
// is several seconds of full CPU, and while it ran in parallel with other test
// files their localhost HTTP stubs missed the embedder's 1.5 s reachability
// probe. Before the suite starts it delays everything by the same few seconds
// and races nothing.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

export default function setup(): void {
	try {
		execFileSync(process.execPath, [createRequire(import.meta.url).resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json"], {
			stdio: "ignore",
			timeout: 180_000,
		});
	} catch {
		// Without a compiler (or on a failed build) the real-worker integration
		// test skips: resolveIndexWorker reports the missing/stale dist itself.
	}
}
