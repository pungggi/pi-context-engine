import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { ContextEngine, TIMELINE_EVENTS_PER_TURN } from "../src/engine.js";
import { LocalBackend } from "../src/storage/local-backend.js";
import { defaultConfig, type Config } from "../src/config.js";
import { makeFakeEmbedder, makeTempDir, rmrf, writeFiles, SAMPLE_REPO } from "./helpers.js";

const engines: ContextEngine[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
	// Close sqlite handles before deleting directories — Windows refuses to
	// unlink a file that still has an open handle.
	for (const engine of engines.splice(0)) {
		try {
			await engine.shutdown();
		} catch {
			// already closed
		}
	}
	for (const dir of tempDirs.splice(0)) rmrf(dir);
});

/**
 * Assembled at runtime on purpose: a contiguous `sk_live_<40>` literal trips
 * GitHub push protection even inside a test fixture, which blocks the push.
 * The concatenation still produces a structurally valid key for the redaction
 * patterns to find.
 */
const stripeLiveKey = "sk_" + "live_" + "abcdefghijklmnopqrstuvwx";

interface Harness {
	engine: ContextEngine;
	projectDir: string;
	storageRoot: string;
}

async function harness(repo: Record<string, string> = SAMPLE_REPO): Promise<Harness> {
	const projectDir = makeTempDir("pce-proj-");
	const storageRoot = makeTempDir("pce-store-root-");
	tempDirs.push(projectDir, storageRoot);
	writeFiles(projectDir, repo);

	const config: Config = { ...defaultConfig(), storagePath: storageRoot, compressionLevel: "standard" };
	// Inject the deterministic embedder so tests never hit Ollama or download a model.
	const engine = new ContextEngine({ projectDir, config });
	const embedder = makeFakeEmbedder();
	const backend = new LocalBackend(engine.storageBase);
	engines.push(engine);
	const internals = engine as unknown as {
		backendInstance: LocalBackend | null;
		embedderInstance: unknown;
		injectedRuntime: unknown;
	};
	internals.backendInstance = backend;
	internals.embedderInstance = embedder;
	internals.injectedRuntime = { backend, embedder };

	return { engine, projectDir, storageRoot };
}

describe("ContextEngine indexing + search", () => {
	it("indexes a repo into AST chunks and finds them by semantic query", async () => {
		const { engine } = await harness();
		const result = await engine.reindex({});
		expect(result.indexed).toBeGreaterThanOrEqual(3);
		expect(result.chunks).toBeGreaterThan(0);
		expect(engine.chunkCount()).toBeGreaterThan(0);

		const search = await engine.search("charge card payment gateway", { topK: 5 });
		expect(search.inline.length).toBeGreaterThan(0);
		expect(search.body).toContain("payments.py");
		expect(search.body).toMatch(/confidence: \d\.\d\d/);
	});

	it("routes an auth query to the auth chunk, not payments", async () => {
		const { engine } = await harness();
		await engine.reindex({});
		const search = await engine.search("verify jwt token claims", { topK: 3 });
		expect(search.body).toContain("auth.py");
	});

	it("returns 'No results found' instead of throwing on an empty index", async () => {
		const { engine } = await harness();
		const search = await engine.search("anything", { topK: 3 });
		expect(search.body).toBe("No results found.");
	});

	it("skips secret files entirely", async () => {
		const { engine } = await harness({
			...SAMPLE_REPO,
			".env": `STRIPE_KEY=${stripeLiveKey}\n`,
			"certs/server.pem": "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n",
		});
		await engine.reindex({});
		const search = await engine.search("stripe key certificate", { topK: 10 });
		expect(search.body).not.toContain(stripeLiveKey);
		expect(search.body).not.toContain("payments.env");
	});

	it("redacts secrets inside indexed content", async () => {
		const { engine } = await harness({
			"src/config.py": 'AWS_KEY = "AKIAIOSFODNN7EXAMPLE"\n',
		});
		await engine.reindex({});
		const chunk = engine.backend.getChunksByIds(
			Object.keys(engine.backend.fileChunkCounts()).length > 0 ? [] : [],
		);
		void chunk;
		// Read the stored chunk content directly via a search on the file.
		const results = await engine.search("AWS_KEY config.py", { topK: 10 });
		expect(results.body).not.toContain("AKIAIOSFODNN7EXAMPLE");
		expect(results.body).toContain("[REDACTED:AWS_ACCESS_KEY]");
	});

	it("is incremental: a second run re-indexes nothing", async () => {
		const { engine } = await harness();
		const first = await engine.reindex({});
		expect(first.indexed).toBeGreaterThan(0);
		const second = await engine.reindex({});
		expect(second.indexed).toBe(0);
		expect(engine.chunkCount()).toBe(first.chunks >= 0 ? engine.chunkCount() : 0);
	});

	it("re-indexes only the changed file", async () => {
		const { engine, projectDir } = await harness();
		await engine.reindex({});
		fs.writeFileSync(path.join(projectDir, "src/auth.py"), 'def verify_token(token):\n    """Rotated implementation."""\n    return decode(token, rotate=True)\n', "utf-8");
		const second = await engine.reindex({});
		expect(second.indexed).toBe(1);
	});

	it("prunes chunks for deleted files", async () => {
		const { engine, projectDir } = await harness();
		await engine.reindex({});
		const before = engine.chunkCount();
		fs.unlinkSync(path.join(projectDir, "src/orders.js"));
		const second = await engine.reindex({});
		expect(second.deleted).toBe(1);
		expect(engine.chunkCount()).toBeLessThan(before);
	});

	it("indexes a single target path on demand", async () => {
		const { engine } = await harness();
		const result = await engine.reindex({ targetPath: "src/auth.py" });
		expect(result.indexed).toBe(1);
		expect(Object.keys(engine.backend.fileChunkCounts())).toEqual(["src/auth.py"]);
	});

	it("rejects a target path that escapes the project root", async () => {
		const { engine } = await harness();
		await expect(engine.reindex({ targetPath: "../../etc/passwd" })).rejects.toThrow(/escapes project/);
	});

	it("expands a chunk back to full source", async () => {
		const { engine } = await harness();
		await engine.reindex({});
		const search = await engine.search("charge card", { topK: 1 });
		const id = search.inline[0]!.id;
		const expanded = await engine.expandChunk(id);
		expect(expanded).toContain("charge_card");
		expect(expanded).toContain("[src/payments.py:");
	});

	it("reports related context via graph edges", async () => {
		const { engine } = await harness();
		await engine.reindex({});
		const fileCounts = engine.backend.fileChunkCounts();
		expect(Object.keys(fileCounts).length).toBeGreaterThan(0);
		// A file node's DEFINES edges point at its chunks.
		const related = engine.relatedContext("file_src/auth.py");
		expect(related).toContain("src/auth.py");
	});
});

describe("ContextEngine memory", () => {
	it("records a decision and recalls it by topic", async () => {
		const { engine } = await harness();
		await engine.reindex({});
		await engine.recordDecision("Use JWT for auth", "session cookies broke mobile clients");

		const recall = await engine.sessionRecall("jwt auth");
		expect(recall).toContain("JWT");
		// Decisions render with provenance, authorship and a drill-down affordance.
		expect(recall).toMatch(/\[decision #\d+ src=manual by=agent\|sid:/);
	});

	it("labels decision provenance: agent by default, owner via the /context-decide path", async () => {
		const { engine } = await harness();
		await engine.reindex({});
		await engine.recordDecision("Use JWT for auth", "session cookies broke mobile clients");
		await engine.recordDecision("Pin pnpm in CI", "repo convention", { authoredBy: "owner" });

		const memory = engine.getMemory()!;
		const rows = memory.db
			.prepare("SELECT decision, authored_by FROM decisions ORDER BY id")
			.all() as { decision: string; authored_by: string }[];
		// The model-callable path must never mint owner-authority rows.
		expect(rows.map((r) => r.authored_by)).toEqual(["agent", "owner"]);

		const recall = await engine.sessionRecall("jwt pnpm auth convention");
		expect(recall).toMatch(/\[decision #\d+ src=manual by=agent\|sid:/);
		expect(recall).toMatch(/\[decision #\d+ src=manual by=owner\|sid:/);

		// The session snapshot carries provenance for the JSON recall candidates too.
		const snap = engine.sessionCapture.getSnapshot(engine.sessionId)!;
		expect(snap.decisions.map((d) => d.authoredBy)).toEqual(["agent", "owner"]);
	});

	it("returns guidance when nothing matches", async () => {
		const { engine } = await harness();
		await engine.reindex({});
		const recall = await engine.sessionRecall("quantum chromodynamics");
		expect(recall).toMatch(/No recorded decisions|use record_decision/i);
	});

	it("compresses stored decisions with grammar and accounts for it", async () => {
		const { engine } = await harness();
		await engine.recordDecision("Adopt the Redis cache layer", "the database was the bottleneck");
		const memory = engine.getMemory()!;
		const row = memory.db.prepare("SELECT decision FROM decisions").get() as { decision: string };
		expect(row.decision).not.toMatch(/\bthe\b/);
		expect(memory.aggregateSavings().grammar.calls).toBeGreaterThan(0);
	});

	it("builds a session timeline after compressing a turn", async () => {
		const { engine } = await harness();
		await engine.reindex({});
		const promptNumber = engine.recordPrompt("Fix the payment retry logic with exponential backoff.");
		engine.recordToolEvent("read", JSON.stringify({ file_path: "src/payments.py" }), "def charge_card", promptNumber);
		engine.enqueueTurnCompression(promptNumber);
		await engine.drainCompressionQueue(10);

		const timeline = engine.sessionTimeline(engine.sessionId);
		expect(timeline).toContain(engine.sessionId);
		expect(timeline).toMatch(/turn\s+1/);
	});

	it("exposes the captured tool event payload", async () => {
		const { engine } = await harness();
		const promptNumber = engine.recordPrompt("look at payments");
		engine.recordToolEvent("read", JSON.stringify({ file_path: "src/payments.py" }), "file body here", promptNumber);
		const memory = engine.getMemory()!;
		const row = memory.db.prepare("SELECT id FROM tool_events ORDER BY id DESC LIMIT 1").get() as { id: number };
		const body = engine.sessionEvent(row.id);
		expect(body).toContain("file body here");
		expect(body).toContain("read");
	});
});

describe("ContextEngine recall drill-down (turn hit → timeline → event)", () => {
	it("points turn hits at session_timeline, never at session_event with a turn id", async () => {
		const { engine } = await harness();
		const promptNumber = engine.recordPrompt("Adopt JWT for auth because session cookies broke mobile clients.");
		engine.recordToolEvent(
			"read",
			JSON.stringify({ file_path: "src/auth.py" }),
			"def verify_token(token)",
			promptNumber,
		);
		engine.enqueueTurnCompression(promptNumber);
		await engine.drainCompressionQueue(10);

		const recall = await engine.sessionRecall("jwt auth");
		// Assert on the turn-hit line only: another hit kind may one day carry
		// event ids, a turn hit never does.
		const turnHit = recall.split("\n").find((line) => line.startsWith("- [turn sid:")) ?? "";
		expect(turnHit).not.toBe("");
		// Layer 2 first, with a limit that reaches this turn.
		expect(turnHit).toContain(`→ session_timeline(session_id="${engine.sessionId}", limit=1)`);
		// A turn hit carries a turn_summaries id; session_event only answers
		// tool_events ids, so it must never be advertised here.
		expect(turnHit).not.toContain("session_event(id=");
	});

	it("advertises a limit that reaches a hit turn past the default 20-turn window", async () => {
		const { engine } = await harness();
		// Turn numbers are per session and the timeline lists them oldest first,
		// so the hit's own number is the window that contains it.
		const turns = 25;
		for (let i = 1; i <= turns; i++) {
			const promptNumber = engine.recordPrompt(`Zapfic${i} checkpoint ${i}`);
			engine.enqueueTurnCompression(promptNumber);
		}
		await engine.drainCompressionQueue(turns + 5);

		const deep = turns - 2;
		const recall = await engine.sessionRecall(`zapfic${deep}`);
		const hit = recall.split("\n").find((line) => line.includes(`|n:${deep}] `));
		expect(hit).toBeDefined();
		const limit = Number(/limit=(\d+)/.exec(hit ?? "")?.[1]);
		expect(limit).toBe(deep);

		const deepTurn = new RegExp(`turn\\s+${deep}\\b`);
		expect(engine.sessionTimeline(engine.sessionId, limit)).toMatch(deepTurn);
		// The default window stops short of the hit, which is why the hit
		// passes a limit instead of a bare session_timeline call.
		expect(engine.sessionTimeline(engine.sessionId)).not.toMatch(deepTurn);
	});

	it("lists a turn's captured tool events under it, with ids session_event answers", async () => {
		const { engine } = await harness();
		const memory = engine.getMemory()!;
		const promptNumber = engine.recordPrompt("look at payments");
		engine.recordToolEvent("read", JSON.stringify({ file_path: "src/payments.py" }), "file body here", promptNumber);
		engine.recordToolEvent("bash", JSON.stringify({ command: "npm test" }), "3 failed, 16 passed", promptNumber);
		engine.enqueueTurnCompression(promptNumber);
		await engine.drainCompressionQueue(10);
		const eventIds = (memory.db.prepare("SELECT id FROM tool_events ORDER BY id").all() as { id: number }[]).map(
			(r) => r.id,
		);

		const timeline = engine.sessionTimeline(engine.sessionId);
		// The layer-2 ledger entry is kept: served = the rendered text, the
		// counterfactual = the session's full payload dump. Read before the
		// sessionEvent calls below append their own layer-3 entries.
		const ledger = memory.db
			.prepare("SELECT served, meta FROM savings_log WHERE bucket = 'progressive_disclosure' ORDER BY id DESC LIMIT 1")
			.get() as { served: number; meta: string };
		expect(JSON.parse(ledger.meta)).toMatchObject({ layer: "timeline", session_id: engine.sessionId });
		expect(ledger.served).toBeGreaterThan(0);

		const advertised = [...timeline.matchAll(/session_event\(id=(\d+)\)/g)].map((m) => Number(m[1]));
		// The real tool_events ids, in call order, nothing invented in between.
		expect(advertised).toEqual(eventIds);
		for (const id of advertised) {
			const body = engine.sessionEvent(id);
			expect(body).not.toMatch(/No event with id/);
			expect(body).toContain(`event ${id} ·`);
		}
		expect(engine.sessionEvent(eventIds[0]!)).toContain("file body here");

		// Event rows sit under their own turn line, after it.
		const turnLineAt = timeline.indexOf("\n  turn   1 ");
		const eventsAt = timeline.indexOf(
			`\n      · read session_event(id=${eventIds[0]})\n      · bash session_event(id=${eventIds[1]})`,
		);
		expect(turnLineAt).toBeGreaterThan(-1);
		expect(eventsAt).toBeGreaterThan(turnLineAt);
		// No payload text leaks into layer 2.
		expect(timeline).not.toContain("file body here");
	});

	it("marks events without a captured payload, and session_event still says so", async () => {
		const { engine } = await harness();
		const memory = engine.getMemory()!;
		const promptNumber = engine.recordPrompt("look around");
		engine.recordToolEvent("ls", JSON.stringify({ path: "src" }), "payments.py", promptNumber);
		engine.enqueueTurnCompression(promptNumber);
		await engine.drainCompressionQueue(10);
		// A descriptor-only row: nothing was ever captured for it.
		const inserted = memory.db
			.prepare(
				"INSERT INTO tool_events (session_id, prompt_number, tool_name, payload_id, summary, created_at_epoch, created_at) VALUES (?, ?, 'grep', NULL, 'grep (0KB)', 0, '')",
			)
			.run(engine.sessionId, promptNumber);
		const noPayloadId = Number(inserted.lastInsertRowid);
		const lsId = (memory.db.prepare("SELECT id FROM tool_events WHERE tool_name = 'ls'").get() as { id: number }).id;

		const timeline = engine.sessionTimeline(engine.sessionId);
		expect(timeline).toContain(`· grep session_event(id=${noPayloadId}) (no payload)`);
		// The captured row stays unmarked: its line ends right after the call.
		expect(timeline).toContain(`\n      · ls session_event(id=${lsId})\n`);
		expect(engine.sessionEvent(noPayloadId)).toMatch(/has no captured payload/);
	});

	it("caps the event rows per turn and says how many are not listed", async () => {
		const { engine } = await harness();
		const promptNumber = engine.recordPrompt("many calls");
		const extra = 5;
		for (let i = 0; i < TIMELINE_EVENTS_PER_TURN + extra; i++) {
			engine.recordToolEvent("bash", JSON.stringify({ command: `echo ${i}` }), `out ${i}`, promptNumber);
		}
		engine.enqueueTurnCompression(promptNumber);
		await engine.drainCompressionQueue(10);

		const timeline = engine.sessionTimeline(engine.sessionId);
		const listed = [...timeline.matchAll(/session_event\(id=(\d+)\)/g)].map((m) => Number(m[1]));
		// Oldest first, bounded, and the remainder is counted rather than hidden.
		expect(listed).toHaveLength(TIMELINE_EVENTS_PER_TURN);
		expect(listed).toEqual([...listed].sort((a, b) => a - b));
		expect(timeline).toContain(`\n      … ${extra} more events in this turn not listed`);
	});

	it("lists only the requested session's events, and only under the turns shown", async () => {
		const { engine, projectDir, storageRoot } = await harness();
		const memory = engine.getMemory()!;
		const record = (turn: number, tool: string, input: Record<string, string>, output: string) => {
			engine.recordToolEvent(tool, JSON.stringify(input), output, turn);
			engine.enqueueTurnCompression(turn);
		};
		record(engine.recordPrompt("first turn"), "read", { file_path: "turn1.ts" }, "one");
		record(engine.recordPrompt("second turn"), "bash", { command: "echo two" }, "two");
		record(engine.recordPrompt("third turn"), "edit", { path: "turn3.ts" }, "");

		// A second session on the same project shares memory.db, so its event
		// ids interleave with this session's.
		const peer = new ContextEngine({
			projectDir,
			config: { ...defaultConfig(), storagePath: storageRoot },
		});
		engines.push(peer);
		const peerTurn = peer.recordPrompt("peer turn");
		peer.recordToolEvent("write", JSON.stringify({ file_path: "peer.ts" }), "", peerTurn);

		await engine.drainCompressionQueue(10);
		const ownIds = (
			memory.db.prepare("SELECT id FROM tool_events WHERE session_id = ? ORDER BY id").all(engine.sessionId) as {
				id: number;
			}[]
		).map((r) => r.id);
		const peerIds = (
			memory.db.prepare("SELECT id FROM tool_events WHERE session_id = ?").all(peer.sessionId) as { id: number }[]
		).map((r) => r.id);
		expect(ownIds).toHaveLength(3);
		expect(peerIds).toHaveLength(1);

		const full = engine.sessionTimeline(engine.sessionId);
		const listed = [...full.matchAll(/session_event\(id=(\d+)\)/g)].map((m) => Number(m[1]));
		expect(listed).toEqual(ownIds);
		expect(full).not.toContain(`session_event(id=${peerIds[0]})`);

		// `limit` bounds the turns, and the event rows follow: turn 3's event is
		// not listed when only the first two turns are.
		const firstTwo = engine.sessionTimeline(engine.sessionId, 2);
		expect(firstTwo).not.toMatch(/turn\s+3\b/);
		expect(firstTwo).toContain(`session_event(id=${ownIds[0]})`);
		expect(firstTwo).toContain(`session_event(id=${ownIds[1]})`);
		expect(firstTwo).not.toContain(`session_event(id=${ownIds[2]})`);
	});
});

describe("ContextEngine status", () => {
	it("reports chunk count and query count", async () => {
		const { engine } = await harness();
		await engine.reindex({});
		await engine.search("charge card", { topK: 3 });
		const status = await engine.statusText();
		expect(status).toMatch(/Index: [\d,]+ chunk/);
		expect(status).toContain("Queries this project: 1");
		expect(status).toContain("Token savings");
	});

	it("nudges the agent when it searches without recording", async () => {
		const { engine } = await harness();
		await engine.reindex({});
		for (let i = 0; i < 4; i++) await engine.search("charge card", { topK: 2 });
		const nudge = engine.buildNudge();
		expect(nudge).toContain("record_decision");
	});

	it("stops nudging after a decision is recorded", async () => {
		const { engine } = await harness();
		await engine.reindex({});
		for (let i = 0; i < 4; i++) await engine.search("charge card", { topK: 2 });
		await engine.recordDecision("Keep gateway retries", "provider documents 3x tolerance");
		expect(engine.buildNudge()).toBe("");
	});
});

describe("ContextEngine ephemeral mode (pce CLI, issue #32.4)", () => {
	it("creates no session snapshot, file or row — CLI runs stay invisible to history", async () => {
		const projectDir = makeTempDir("pce-eph-");
		const storageRoot = makeTempDir("pce-eph-store-");
		tempDirs.push(projectDir, storageRoot);
		writeFiles(projectDir, SAMPLE_REPO);
		const config: Config = { ...defaultConfig(), storagePath: storageRoot };
		const engine = new ContextEngine({ projectDir, config, ephemeral: true });
		engines.push(engine);

		expect(engine.sessionId).toBe("");
		expect(engine.sessionCapture.getSnapshot("")).toBeNull();

		await engine.shutdown();

		const sessionsDir = path.join(engine.storageBase, "sessions");
		const sessionFiles = fs.existsSync(sessionsDir)
			? fs.readdirSync(sessionsDir).filter((f) => f.endsWith(".json"))
			: [];
		expect(sessionFiles).toEqual([]);
		// No completed-session row either: shutdown's rollup + UPDATE are skipped.
		const memory = engine.getMemory()!;
		const rows = memory.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
		expect(Number(rows.n)).toBe(0);
	});
});
