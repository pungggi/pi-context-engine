/**
 * Read-only JSON snapshots for the web dashboard.
 *
 * Every function here is a pure reader over the engine's stores: no writes,
 * no savings accounting, no embedder/model initialization (a dashboard
 * refresh must never trigger a model download). Dollar estimates use the
 * static/cached pricing table only — resolvePricing(config, false).
 */
import path from "node:path";
import type { ContextEngine } from "../engine.js";
import { resolvePricing } from "../pricing.js";
import { Manifest } from "../indexer/manifest.js";
import { DEFAULT_VEC_TABLE, partitionTableName } from "../indexer/model-resolver.js";

export interface ExtDashboardState {
	/** True while a background (auto/watcher) index run is in flight. */
	indexing: boolean;
}

const num = (n: number): number => Math.max(0, Math.floor(n || 0));

/** Cheap overview: index size, config summary and savings aggregates. No
 * pricing resolution, no model init — polled every few seconds. */
export function statusPayload(eng: ContextEngine, ext: ExtDashboardState) {
	const stats = eng.getStats();
	let fileCounts: Record<string, number> = {};
	try {
		fileCounts = eng.backend.fileChunkCounts();
	} catch {
		// index stores may not exist yet
	}
	const saved = num(stats.rawTokens - stats.servedTokens);
	const fullSaved = num(stats.fullFileTokens - stats.servedTokens);
	// Issue #53: what the index ACTUALLY embeds with, read from the manifest
	// (pure JSON read — a dashboard refresh must never init the embedder).
	// Resolved = the model the last run used; reason = explicit config or the
	// persisted project-profile verdict.
	const manifest = new Manifest(path.join(eng.storageBase, "manifest.json"));
	const embeddingReason =
		eng.config.embeddingModel !== "auto" ? "config" : (manifest.embeddingProfile?.kind ?? null);
	// Issue #55: partition models + vector counts, read from the manifest and
	// the store (no embedder init). file_models tells which model each file
	// used; the per-table COUNT says how many vectors each partition holds.
	const partitions: { table: string; model: string; vectors: number; files: number }[] = [];
	try {
		const counts = eng.backend.vecPartitionCounts();
		const filesByModel = new Map<string, number>();
		for (const model of Object.values(manifest.fileModelsReadonly)) {
			if (model !== manifest.embeddingModel) filesByModel.set(model, (filesByModel.get(model) ?? 0) + 1);
		}
		for (const [model, files] of filesByModel) {
			const table = partitionTableName(model);
			partitions.push({ table, model, vectors: counts[table] ?? 0, files });
		}
		for (const table of eng.backend.vecPartitionTables()) {
			if (table === DEFAULT_VEC_TABLE || partitions.some((p) => p.table === table)) continue;
			// A table whose model no longer appears in file_models (partition
			// removed from config): still report it so the orphan is visible.
			partitions.push({ table, model: "(removed partition)", vectors: counts[table] ?? 0, files: 0 });
		}
	} catch {
		// index stores may not exist yet
	}
	return {
		project: eng.projectName,
		projectDir: eng.projectDir,
		storageDir: eng.storageBase,
		sessionId: eng.sessionId,
		chunks: eng.chunkCount(),
		files: Object.keys(fileCounts).length,
		indexing: ext.indexing,
		config: {
			embeddingModel: eng.config.embeddingModel,
			embeddingResolved: manifest.embeddingModel,
			embeddingReason,
			/** Issue #55: extra embedding partitions with live vector counts (empty = feature off). */
			embeddingPartitions: partitions,
			/** Issue #55: partitions currently configured (glob + model), as written. */
			embeddingPartitionConfig: eng.config.embeddingPartitions,
			topK: eng.config.retrievalTopK,
			rerank: eng.config.retrievalRerank,
			chunking: eng.config.indexerChunking,
			autoIndex: eng.config.indexerAutoIndex,
			watch: eng.config.indexerWatch,
			compression: eng.config.compressionLevel,
		},
		stats: {
			queries: stats.queries,
			rawTokens: stats.rawTokens,
			servedTokens: stats.servedTokens,
			fullFileTokens: stats.fullFileTokens,
			tokensSaved: saved,
			fullFileTokensSaved: fullSaved,
			savingsPct: stats.fullFileTokens > 0 ? Math.floor((fullSaved / stats.fullFileTokens) * 100) : null,
		},
	};
}

/** Bucket ledger + dollar estimates + per-day trend. Never fetches live
 * pricing: the dashboard must stay offline-safe. */
export async function savingsPayload(eng: ContextEngine) {
	const { label, pricing } = await resolvePricing(eng.config, false);
	const buckets: Record<string, { baseline: number; served: number; calls: number }> = eng.aggregateSavings() ?? {};
	const toUsd = (tokens: number): number => (tokens / 1e6) * pricing.input;
	const rows = Object.entries(buckets)
		.map(([bucket, v]) => ({
			bucket,
			calls: v.calls,
			baseline: v.baseline,
			served: v.served,
			saved: num(v.baseline - v.served),
			savedUsd: toUsd(num(v.baseline - v.served)),
		}))
		.sort((a, b) => b.saved - a.saved);
	let memory = null;
	try {
		memory = eng.getMemory();
	} catch {
		memory = null;
	}
	const byDay = (memory?.savingsByDay(30) ?? []).map((d) => ({
		day: d.day,
		saved: num(d.baseline - d.served),
	}));
	const stats = eng.getStats();
	const fullSaved = num(stats.fullFileTokens - stats.servedTokens);
	return {
		pricing: { model: label, inputUsdPer1M: pricing.input, outputUsdPer1M: pricing.output },
		totals: {
			savedTokens: fullSaved,
			savedUsd: toUsd(fullSaved),
			savingsPct: stats.fullFileTokens > 0 ? Math.floor((fullSaved / stats.fullFileTokens) * 100) : null,
		},
		buckets: rows,
		byDay,
	};
}

/** Indexed files with chunk counts, largest first. `offset` + `limit`
 * window into the sorted list — the Files tab pages through with a
 * "show more" control instead of a hard cap. */
export function filesPayload(eng: ContextEngine, limit = 500, offset = 0) {
	let counts: Record<string, number> = {};
	try {
		counts = eng.backend.fileChunkCounts();
	} catch {
		// no index yet
	}
	const rows = Object.entries(counts)
		.map(([filePath, chunks]) => ({ filePath, chunks }))
		.sort((a, b) => b.chunks - a.chunks || a.filePath.localeCompare(b.filePath));
	const start = Math.max(0, Math.min(Math.floor(offset) || 0, rows.length));
	const size = Math.max(1, Math.min(Math.floor(limit) || 500, 5000));
	return {
		total: rows.length,
		chunks: rows.reduce((acc, r) => acc + r.chunks, 0),
		offset: start,
		files: rows.slice(start, start + size),
	};
}

export function sessionsPayload(eng: ContextEngine, limit = 50) {
	const memory = eng.getMemory();
	return {
		sessions: memory ? memory.listSessions(limit) : [],
		// JSON snapshots (SessionCapture) survive memory-db failures and carry
		// decisions/code areas even when SQLite is unavailable.
		activeSessionId: eng.sessionId,
	};
}

export function timelinePayload(eng: ContextEngine, sessionId: string) {
	const memory = eng.getMemory();
	if (!memory) return { session: null, turns: [], events: [] };
	const meta = memory.listSessions(500).find((s) => s.id === sessionId) ?? null;
	const detail = memory.sessionDetail(sessionId);
	return { session: meta, turns: detail.turns, events: detail.events };
}

export function decisionsPayload(eng: ContextEngine, limit = 100) {
	const memory = eng.getMemory();
	return {
		decisions: memory?.listDecisions(limit) ?? [],
		codeAreas: memory?.listCodeAreas(limit) ?? [],
		consolidated: eng.sessionCapture.loadConsolidatedDecisions().slice(0, limit),
	};
}

/** Everything, for /api/export. Session timelines are included so the
 * download really is "all of the above" (review finding on #24). */
export async function exportPayload(eng: ContextEngine, ext: ExtDashboardState) {
	const sessions = sessionsPayload(eng);
	const timelines: Awaited<ReturnType<typeof timelinePayload>>[] = [];
	for (const s of sessions.sessions) {
		timelines.push(timelinePayload(eng, s.id));
	}
	return {
		generatedAt: new Date().toISOString(),
		status: statusPayload(eng, ext),
		savings: await savingsPayload(eng),
		files: filesPayload(eng, 5000),
		sessions,
		timelines,
		decisions: decisionsPayload(eng),
	};
}
