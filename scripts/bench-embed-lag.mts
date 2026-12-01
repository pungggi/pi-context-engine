/**
 * Main-thread blocking of the local ONNX embedder (M1 of the "TUI freezes
 * while indexing" investigation, 2026-12-01).
 *
 * Question answered: while `LocalBackend.embedTexts()` runs one sub-batch, is
 * the event loop free (inference on a worker thread) or blocked (main thread)?
 * And what does capping ORT's intra-op thread pool cost in throughput?
 *
 * Run:  npx tsx scripts/bench-embed-lag.mts [textsPerBatch=16] [rounds=6]
 */
import os from "node:os";
import { LocalBackend, DEFAULT_LOCAL_MODEL } from "../src/indexer/embedder.ts";

const BATCH = Number(process.argv[2] ?? 16);
const ROUNDS = Number(process.argv[3] ?? 6);
const SAMPLE_MS = 5;

/** Prose-ish text of ~n chars: words of varied length so WordPiece has work. */
function makeText(n: number, seed: number): string {
	const words = [
		"procedure", "SalesHeader", "Validate", "Customer", "Quantity", "Amount", "rec", "FieldClass",
		"FlowField", "CalcFields", "trigger", "OnAfterValidate", "begin", "end", "Codeunit", "Page",
		"table", "Option", "Caption", "Editable", "SourceTable", "PushAction", "RunObject", "locking",
		"modification", "interface", "implementation", "uses", "var", "if", "then", "error", "exit",
	];
	const parts: string[] = [];
	let len = 0;
	let i = seed;
	while (len < n) {
		const w = words[(i * 7 + 3) % words.length]!;
		parts.push(w);
		len += w.length + 1;
		i++;
	}
	return parts.join(" ").slice(0, n);
}

interface Lag {
	lags: number[];
}

function startSampler(): Lag & { stop: () => void } {
	const lag: Lag = { lags: [] };
	let expected = Date.now() + SAMPLE_MS;
	const timer = setInterval(() => {
		const now = Date.now();
		lag.lags.push(now - expected);
		expected = now + SAMPLE_MS;
	}, SAMPLE_MS);
	return { ...lag, stop: () => clearInterval(timer) };
}

function stats(lags: number[]): { max: number; p95: number; over50: number; over100: number } {
	const s = [...lags].sort((a, b) => a - b);
	return {
		max: Math.round(s[s.length - 1] ?? 0),
		p95: Math.round(s[Math.floor(s.length * 0.95)] ?? 0),
		over50: s.filter((l) => l > 50).length,
		over100: s.filter((l) => l > 100).length,
	};
}

async function measure(label: string, sessionOptions: Record<string, unknown> | null): Promise<void> {
	const backend = new LocalBackend(DEFAULT_LOCAL_MODEL, async () => {
		const mod = (await import("@huggingface/transformers")) as unknown as Record<string, unknown>;
		const inner = mod.pipeline as (task: string, model: string, opts?: Record<string, unknown>) => Promise<unknown>;
		return {
			...mod,
			pipeline: (task: string, model: string, opts?: Record<string, unknown>) =>
				inner(task, model, { ...opts, ...(sessionOptions ? { session_options: sessionOptions } : {}) }),
		} as never;
	});
	await backend.init();

	// Warm the model so graph optimisation / thread pool spin-up is excluded.
	await backend.embedTexts([makeText(1200, 1)]);

	const texts = Array.from({ length: BATCH }, (_, i) => makeText(1200, i + 2));
	const perCall: number[] = [];
	const sampler = startSampler();
	const cpu0 = process.cpuUsage();
	const t0 = performance.now();
	for (let r = 0; r < ROUNDS; r++) {
		const c0 = performance.now();
		await backend.embedTexts(texts);
		perCall.push(Math.round(performance.now() - c0));
		await new Promise((res) => setTimeout(res, 60)); // breather between sub-batches
	}
	const wall = performance.now() - t0;
	const cpu = process.cpuUsage(cpu0);
	sampler.stop();
	const st = stats(sampler.lags);
	console.log(
		JSON.stringify({
			label,
			cores: `${os.cpus().length} logical`,
			batch: BATCH,
			perCallMs: perCall,
			wallMs: Math.round(wall),
			cpuSecondsPerCall: Number(((cpu.user + cpu.system) / 1000 / ROUNDS).toFixed(2)),
			samples: sampler.lags.length,
			lag: st,
		}),
	);
}

async function main(): Promise<void> {
	await measure("default-threads", null);
	await measure("intraOp=4", { intraOpNumThreads: 4 });
	await measure("intraOp=2", { intraOpNumThreads: 2 });
	process.exit(0);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
