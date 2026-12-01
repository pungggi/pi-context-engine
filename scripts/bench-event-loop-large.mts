/**
 * Event-loop lag of a LARGE indexing run (M2 of the "TUI freezes while
 * indexing" investigation, 2026-12-01; the BusinessCentral repo indexes
 * 10,939 files, 10,087 of them `.al`).
 *
 * Uses the instant fake embedder on purpose: whatever stalls remain are the
 * pipeline's OWN synchronous work (sqlite ingest, the two end-of-run graph
 * passes, PageRank), not the embedder. In-process by construction (injected
 * runtime), so it measures the calling thread — the path the worker moved
 * that work off, and the one a package without dist/ still takes.
 *
 * Three runs on the same 10k-file index, as they happen in a real session:
 *   1. full        — the first /context-index
 *   2. incremental — nothing changed (the session-start auto-index)
 *   3. targeted    — one file edited (what the watcher does on every save)
 *
 * Run:  npx tsx scripts/bench-event-loop-large.mts [fileCount=10000] [--keep]
 *       npx tsx scripts/bench-event-loop-large.mts --reuse <projectDir> <storageRoot>
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ContextEngine } from "../src/engine.ts";
import { defaultConfig } from "../src/config.ts";
import { LocalBackend } from "../src/storage/local-backend.ts";
import { Embedder } from "../src/indexer/embedder.ts";
import { makeFakeEmbedder } from "../tests/helpers.ts";

const ARGS = process.argv.slice(2);
const FILE_COUNT = Number(ARGS.find((a) => /^\d+$/.test(a)) ?? 10_000);
const KEEP = ARGS.includes("--keep");
const REUSE_AT = ARGS.indexOf("--reuse");
const REUSE: [string, string] | null =
	REUSE_AT >= 0 && ARGS[REUSE_AT + 1] && ARGS[REUSE_AT + 2] ? [ARGS[REUSE_AT + 1]!, ARGS[REUSE_AT + 2]!] : null;
const SAMPLE_MS = 10;

const WORDS = [
	"procedure", "SalesHeader", "Validate", "Customer", "Quantity", "Amount", "rec", "FieldClass", "FlowField",
	"CalcFields", "trigger", "OnAfterValidate", "begin", "end", "Codeunit", "Page", "table", "Option", "Caption",
	"Editable", "SourceTable", "PushAction", "RunObject", "locking", "modification", "interface", "implementation",
];

function prose(seed: number, bytes: number): string {
	const out: string[] = [];
	let len = 0;
	let i = seed;
	while (len < bytes) {
		const sentence: string[] = [];
		for (let k = 0; k < 12; k++) {
			sentence.push(WORDS[(i * 7 + k * 3) % WORDS.length]!);
			i++;
		}
		const para = sentence.join(" ") + ".";
		out.push(para);
		len += para.length + 2;
	}
	return out.join("\n\n");
}

function makeRepo(dir: string, n: number): string {
	fs.mkdirSync(path.join(dir, "src"), { recursive: true });
	let al = 0;
	let ts = 0;
	let md = 0;
	for (let i = 0; i < n; i++) {
		const kind = i % 25 < 22 ? "al" : i % 25 < 24 ? "ts" : "md";
		if (kind === "al") {
			al++;
			fs.writeFileSync(path.join(dir, "src", `obj_${i}.al`), prose(i, 3600));
		} else if (kind === "ts") {
			ts++;
			const fns: string[] = [];
			for (let j = 0; j < 8; j++) {
				fns.push(
					`export function worker_${i}_${j}(input: number, label: string): number {\n` +
						`\tconst acc = input * ${j + 1} + ${i};\n` +
						`\tlet total = acc;\n` +
						`\tfor (let k = 0; k < ${j + 3}; k++) {\n\t\ttotal += Math.sqrt(Math.abs(total + k * acc));\n\t}\n` +
						`\treturn helper_${(i + 1) % n}_${j}(total) + label.length;\n}`,
				);
			}
			fs.writeFileSync(path.join(dir, "src", `mod_${i}.ts`), fns.join("\n\n") + "\n");
		} else {
			md++;
			fs.writeFileSync(path.join(dir, "src", `note_${i}.md`), `# Note ${i}\n\n${prose(i, 1800)}\n\n## Details\n\n${prose(i + 99, 1200)}\n`);
		}
	}
	return `{ al: ${al}, ts: ${ts}, md: ${md} }`;
}

interface Marker {
	t: number;
	label: string;
}

function timedBackend(inner: LocalBackend, markers: Marker[], slowMs = 100): LocalBackend {
	return new Proxy(inner, {
		get(target, prop, receiver) {
			const value = Reflect.get(target, prop, receiver) as unknown;
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				const t0 = performance.now();
				const out = (value as (...a: unknown[]) => unknown).apply(target, args);
				const ms = performance.now() - t0;
				if (ms >= slowMs) markers.push({ t: t0, label: `${String(prop)} ${Math.round(ms)}ms` });
				return out;
			};
		},
	}) as LocalBackend;
}

function percentile(sorted: number[], p: number): number {
	return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
}

async function measuredRun(
	label: string,
	engine: ContextEngine,
	backend: LocalBackend,
	run: (hooks: { onProgress: (msg: string) => void; onLog: (msg: string) => void }) => Promise<{ indexed: number; chunks: number; errors: string[] }>,
): Promise<void> {
	const markers: Marker[] = [];
	const lags: number[] = [];
	const stalls: { t: number; lag: number }[] = [];
	let expected = Date.now() + SAMPLE_MS;
	const timer = setInterval(() => {
		const now = Date.now();
		const lag = now - expected;
		lags.push(lag);
		if (lag > 100) stalls.push({ t: expected, lag });
		expected = now + SAMPLE_MS;
	}, SAMPLE_MS);

	const cpu0 = process.cpuUsage();
	const t0 = performance.now();
	const trace = (msg: string) => {
		if (!/^(Scanning batch|Embedding)/.test(msg)) markers.push({ t: performance.now(), label: msg });
	};
	const proxy = timedBackend(backend, markers);
	// Swap the timed proxy in for this run only, on both handles the engine uses
	// (the pipeline reads injectedRuntime.backend, reindex's tail reads `backend`).
	const internals = engine as unknown as { backendInstance: LocalBackend; injectedRuntime: { backend: LocalBackend } };
	internals.injectedRuntime.backend = proxy;
	internals.backendInstance = proxy;
	const result = await run({ onProgress: trace, onLog: trace });
	// A run ends inside one long synchronous tail (graph passes, PageRank, save).
	// The overdue sampler tick only fires once that tail returns to the loop, so
	// give it a turn BEFORE stopping the timer or the tail never gets measured.
	await new Promise<void>((resolve) => setImmediate(() => setTimeout(resolve, 0)));
	const wall = performance.now() - t0;
	const cpu = process.cpuUsage(cpu0);
	clearInterval(timer);
	internals.injectedRuntime.backend = backend;
	internals.backendInstance = backend;

	const sorted = [...lags].sort((a, b) => a - b);
	const blocked = stalls.reduce((acc, s) => acc + s.lag, 0);
	const big = stalls.filter((s) => s.lag > 1000);
	const phases = markers.filter((m) => !/^(ingest|deleteByFiles|chunksByFile|recomputePriors|checkpointWals)/.test(m.label)).map((m) => `${Math.round(m.t - t0)}ms ${m.label}`);
	console.log(
		JSON.stringify({
			label,
			indexed: result.indexed,
			chunks: result.chunks,
			errors: result.errors.length,
			wallMs: Math.round(wall),
			cpuMs: Math.round((cpu.user + cpu.system) / 1000),
			samples: lags.length,
			blockedMsOver100: Math.round(blocked),
			lagMs: { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), max: sorted[sorted.length - 1] ?? 0 },
			stallsOver100ms: stalls.length,
			stallsOver1s: big.length,
			topStalls: [...stalls].sort((a, b) => b.lag - a.lag).slice(0, 5).map((s) => ({ at: Math.round(s.t - t0), lag: Math.round(s.lag) })),
			phases,
			slowStoreCalls: markers.filter((m) => /^(recomputePriors|checkpointWals)/.test(m.label)).map((m) => `${Math.round(m.t - t0)}ms ${m.label}`),
		}),
	);
}

async function main(): Promise<void> {
	let projectDir: string;
	let storageRoot: string;
	if (REUSE) {
		projectDir = REUSE[0];
		storageRoot = REUSE[1];
	} else {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "pce-bench-large-repo-"));
		storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pce-bench-large-store-"));
		const mix = makeRepo(projectDir, FILE_COUNT);
		console.log(JSON.stringify({ files: FILE_COUNT, mix }));
	}
	if (KEEP) console.log(JSON.stringify({ projectDir, storageRoot }));

	const config = { ...defaultConfig(), storagePath: storageRoot, ollamaUrl: "http://127.0.0.1:1" };
	const embedder: Embedder = makeFakeEmbedder(384) as Embedder;
	const backend = new LocalBackend(storageRoot);
	const engine = new ContextEngine({ projectDir, config, runtime: { backend, embedder } } as never);

	if (!REUSE) await measuredRun("1-full", engine, backend, (h) => engine.reindex({ full: true, ...h }));
	await measuredRun("2-incremental-noop", engine, backend, (h) => engine.reindex(h));
	fs.appendFileSync(path.join(projectDir, "src", "obj_0.al"), "\n\n// edited\n");
	await measuredRun("3-targeted-one-file", engine, backend, (h) => engine.reindex({ targetPath: "src/obj_0.al", ...h }));

	await engine.shutdown().catch(() => undefined);
	if (!KEEP) {
		fs.rmSync(projectDir, { recursive: true, force: true });
		fs.rmSync(storageRoot, { recursive: true, force: true });
	}
	process.exit(0);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
