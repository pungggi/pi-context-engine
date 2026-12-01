import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		include: ["tests/**/*.test.ts"],
		testTimeout: 30_000,
		hookTimeout: 30_000,
		pool: "forks",
		poolOptions: {
			forks: {
				// better-sqlite3 is native; single fork avoids loading the
				// binding concurrently in many workers on slow disks.
				maxForks: 4,
				minForks: 1,
			},
		},
		// Tests that inject a fake embedder index on the calling thread by
		// construction. An engine built WITHOUT one would otherwise reach for
		// the compiled index worker as soon as dist/ is fresh, and download a
		// model. tests/offload.test.ts is the one place that opts in.
		env: { PCE_INDEX_WORKER: "0" },
		// Compile dist/ once, before any file runs (see the file for why not in a test).
		globalSetup: ["tests/global-setup.build.ts"],
	},
});
