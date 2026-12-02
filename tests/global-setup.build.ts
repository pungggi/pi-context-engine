// Runs once before any test file (vitest.config.ts `globalSetup`): compile the
// package so the shipped index worker exists and matches src/.
//
// Same two steps as `npm run build`: tsc, then the build stamp. A bare tsc
// would leave either no stamp or the one from an older `npm run build`, and
// resolveIndexWorker then reports the freshly built worker as stale.
//
// In globalSetup rather than inside tests/offload.test.ts on purpose: a build
// is several seconds of full CPU, and while it ran in parallel with other test
// files their localhost HTTP stubs missed the embedder's 1.5 s reachability
// probe. Before the suite starts it delays everything by the same few seconds
// and races nothing.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function run(args: string[]): void {
        execFileSync(process.execPath, args, { cwd: root, stdio: "ignore", timeout: 180_000 });
}

export default function setup(): void {
        try {
                run([createRequire(import.meta.url).resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json"]);
                run([path.join(root, "scripts", "write-build-stamp.mjs")]);
        } catch {
                // Without a compiler (or on a failed build) the real-worker integration
                // test skips: resolveIndexWorker reports the missing/stale dist itself.
        }
}
