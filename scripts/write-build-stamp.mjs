// Last step of `npm run build` (and of the test suite's build): stamp the
// compiled `dist/` with a content hash of `src/`, so the runtime can tell a
// fresh build from a stale one WITHOUT mtimes. See src/indexer/build-stamp.ts
// for why mtimes cannot work for installed packages.
//
// Run after tsc: it imports the compiled helper, so there is exactly one
// implementation of the hash (the one the runtime uses).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const helper = path.join(root, "dist", "indexer", "build-stamp.js");
if (!fs.existsSync(helper)) {
	console.error("write-build-stamp: dist/indexer/build-stamp.js is missing — run the TypeScript build first");
	process.exit(1);
}

const { writeBuildStamp } = await import(pathToFileURL(helper).href);
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf-8"));
const stamp = writeBuildStamp({ distDir: path.join(root, "dist"), srcDir: path.join(root, "src"), version: pkg.version });
console.log(`dist/build-stamp.json  src ${stamp.srcHash.slice(0, 12)}  version ${stamp.version ?? "?"}`);
