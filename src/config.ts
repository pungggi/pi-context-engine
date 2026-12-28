/**
 * Configuration loading — port of upstream `context_engine/config.py` (MIT).
 * Global config lives in `~/.pi-context-engine/config.yaml`; per-project
 * overrides in `.context-engine.yaml` (same filename upstream uses, so the
 * two tools can coexist in one repo) and, more specific still, in
 * `.pi/context-engine.yaml` (pi's project-local directory, see below).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { DEFAULT_CODE_MODEL, DEFAULT_PROSE_MODEL } from "./indexer/embedder.js";
import { DEFAULT_CODE_RATIO } from "./indexer/model-resolver.js";

export const PCE_HOME = process.env.PCE_HOME ?? path.join(os.homedir(), ".pi-context-engine");
export const DEFAULT_GLOBAL_PATH = path.join(PCE_HOME, "config.yaml");
export const PROJECT_CONFIG_NAME = ".context-engine.yaml";
/**
 * Personal project config, inside pi's project-local `.pi/` directory. That
 * directory is git-ignored wherever pi keeps its session state, so it is where
 * a machine-specific value belongs (thread count, storage path, an Ollama URL)
 * rather than in the root file the whole team shares.
 */
export const PROJECT_LOCAL_CONFIG = path.join(".pi", "context-engine.yaml");

export const DEFAULT_IGNORE: string[] = [
	// Version control
	".git", ".svn", ".hg",
	// Dependencies (JS, PHP, Python, Ruby, Go, Rust, Java, .NET)
	"node_modules", "vendor", "bower_components",
	".pnpm-store", ".pnpm", ".yarn",
	".venv", "venv", ".env",
	".tox", ".nox", ".mypy_cache", ".pytest_cache",
	".ruff_cache", ".cache",
	"Pods",
	// Build output
	"dist", "build", "_build", "out", "target",
	"bin", "obj",
	".next", ".nuxt", ".output", ".vercel",
	".turbo", ".parcel-cache",
	// IDE / editor
	".idea", ".vscode", ".vs",
	// Coverage / test artifacts
	"coverage", ".coverage", "htmlcov", ".nyc_output",
	// Test-runner downloads: a complete VS Code build per version
	// (@vscode/test-electron). Thousands of bundled files that are not the
	// project's code; on one extension repo they were 98 % of the index.
	".vscode-test",
	// OS files
	".DS_Store",
	// Compiled / generated
	"__pycache__", ".sass-cache", ".gradle",
	// Infra
	".terraform", ".vagrant",
	// Package locks (huge, not useful)
	"package-lock.json", "yarn.lock", "pnpm-lock.yaml",
	"composer.lock", "poetry.lock",
];

/**
 * Automatic intra-op thread count for the local ONNX embedder
 * (`indexer.embed_threads` default). ONNX otherwise spans every physical core:
 * measured on a 16C/32T desktop, one 16-text sub-batch cost 5.8 CPU-seconds at
 * 16 threads against 1.4 at 4 — for only 38 % more wall time. An interactive
 * session should not hand a background index the whole machine, so the default
 * stays small; 0 in the config restores the library default.
 */
export function defaultEmbedThreads(): number {
	const logical = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
	if (logical >= 8) return 4;
	if (logical >= 4) return 2;
	return 1;
}

/**
 * Directory names that are ambiguous: equally plausible as junk at the project
 * root (`./storage`, `./logs`, `./tmp`) as they are as real source trees
 * nested below it (`src/storage/`, `app/logs/`). Matching them at any depth
 * silently hid whole source trees from the index — including this package's
 * own `src/storage/*.ts`. They are therefore ignored ONLY at the project root;
 * nested dirs with these names are indexed.
 */
export const ROOT_ONLY_IGNORE: string[] = ["storage", "logs", "tmp", "temp", "env"];

/**
 * Issue #55: one per-folder embedding partition. `glob` is matched against
 * the project-relative posix path (for example `tools/` followed by a
 * double-star, or a double-star before `*.py`).
 */
export interface EmbeddingPartition {
	glob: string;
	/** Concrete transformers.js model id for files under this partition. */
	model: string;
}

export interface Config {
	compressionLevel: "minimal" | "standard" | "full";
	compressionModel: string;
	/** R3: keep query-matching lines when truncating instead of the head. */
	compressionQueryAware: boolean;
	ollamaUrl: string;
	/** Issue #53: "auto" (default: pick by project file mix), "local"
	 * (legacy alias for all-MiniLM-L6-v2), or an explicit transformers.js
	 * model id. Explicit values always win over auto. */
	embeddingModel: string;
	/** Local model auto-picked for prose-heavy projects (embedding.model: auto). */
	embeddingProseModel: string;
	/** Local model auto-picked for code-heavy projects (embedding.model: auto). */
	embeddingCodeModel: string;
	/** Code-file share at/above which "auto" picks the code model (0..1). */
	embeddingCodeRatio: number;
	/**
	 * Issue #55: opt-in per-folder embedding partitions. Files whose
	 * project-relative path matches a glob (first match wins) are embedded
	 * with that partition's model; everything else uses the default model.
	 * Empty by default, which keeps behaviour identical to a single-model
	 * index.
	 */
	embeddingPartitions: EmbeddingPartition[];
	ollamaEmbedModel: string;
	/**
	 * Inject the query-formulation guidance section into the system prompt
	 * while `context_search` is active. Default true: retrieval quality depends
	 * on how queries are written. Set false for the leanest possible prompt.
	 */
	guidanceEnabled: boolean;
	retrievalConfidenceThreshold: number;
	retrievalTopK: number;
	retrievalMarginalRatio: number;
	/** R6: attach a hit's module parent + adjacent chunk (small-to-big serving). */
	retrievalExpandContext: boolean;
	/** R8: composite quality score at/above which a query reports `high`. */
	retrievalConfidenceHigh: number;
	/** R8: composite quality score below which a query reports `low` + hints. */
	retrievalConfidenceLow: number;
	/** R8: deterministic query elaboration fused as an extra candidate source. */
	retrievalAutoElaborate: boolean;
	/** R9: append a `[refine: ...]` hint line to search results. */
	retrievalRefineHints: boolean;
	/** R10: opt-in reranking of the fused list. `off` (default) | `local`. */
	retrievalRerank: "off" | "local";
	/** R10: HF model id for the local cross-encoder reranker. */
	retrievalRerankModel: string;
	/** R10: how many fused candidates the reranker may reorder. */
	retrievalRerankTopn: number;
	/** R12/P2-C: chunking strategy — `legacy` function/class walk (default),
	 * `ast-density` split-merge (code), or `semantic-prose` (legacy code walk +
	 * embedding-similarity breakpoints for heading-less prose). Opt-in values
	 * change chunk content: flipping the flag requires a full reindex to
	 * re-chunk unchanged files. */
	indexerChunking: "legacy" | "ast-density" | "semantic-prose";
	/** R12: non-whitespace char budget per ast-density chunk. */
	indexerChunkBudgetChars: number;
	indexerIgnore: string[];
	/** Prepend the R1 context header (path/lang/unit/imports) to chunk content. */
	indexerContextHeaders: boolean;
	/** Run an incremental reindex in the background shortly after session start. */
	indexerAutoIndex: boolean;
	/** Maximum files for automatic full-project indexing. Zero disables the guard; manual runs always bypass it. */
	indexerMaxAutoFiles: number;
	/**
	 * Run indexing in a worker thread so the pi UI never blocks on it (walk,
	 * chunking, embedding, sqlite ingest, graph passes). Falls back to the
	 * calling thread when no compiled worker is available (see indexer/offload.ts).
	 */
	indexerOffload: boolean;
	/** Intra-op threads for the local ONNX embedder. 0 = library default (every physical core). */
	indexerEmbedThreads: number;
	/**
	 * Watch the project tree while a session runs and reindex on changes
	 * (debounced, incremental). Independent of `indexerAutoIndex`, which only
	 * gates the session-start kick.
	 */
	indexerWatch: boolean;
	indexerRedactSecrets: boolean;
	memoryRedactPii: boolean;
	/** TCP port for the /context-dashboard web server. 0 = pick a free port (default). */
	dashboardPort: number;
	pricingModel: string;
	pricingInput: number | null;
	pricingOutput: number | null;
	storagePath: string;
}

export function defaultConfig(): Config {
	return {
		compressionLevel: "standard",
		compressionModel: "phi3:mini",
		compressionQueryAware: true,
		ollamaUrl: "http://localhost:11434",
		embeddingModel: "auto",
		embeddingProseModel: DEFAULT_PROSE_MODEL,
		embeddingCodeModel: DEFAULT_CODE_MODEL,
		embeddingCodeRatio: DEFAULT_CODE_RATIO,
		embeddingPartitions: [],
		ollamaEmbedModel: "nomic-embed-text",
		guidanceEnabled: true,
		retrievalConfidenceThreshold: 0.2,
		retrievalTopK: 20,
		retrievalMarginalRatio: 0.75,
		retrievalExpandContext: true,
		retrievalConfidenceHigh: 0.55,
		retrievalConfidenceLow: 0.45,
		retrievalAutoElaborate: false,
		retrievalRefineHints: true,
		retrievalRerank: "off",
		retrievalRerankModel: "Xenova/ms-marco-MiniLM-L-6-v2",
		retrievalRerankTopn: 30,
		indexerChunking: "legacy",
		indexerChunkBudgetChars: 1200,
		indexerIgnore: [...DEFAULT_IGNORE],
		indexerContextHeaders: true,
		indexerAutoIndex: true,
		indexerMaxAutoFiles: 10_000,
		indexerOffload: true,
		indexerEmbedThreads: defaultEmbedThreads(),
		indexerWatch: true,
		indexerRedactSecrets: true,
		memoryRedactPii: true,
		dashboardPort: 0,
		pricingModel: "opus",
		pricingInput: null,
		pricingOutput: null,
		storagePath: path.join(PCE_HOME, "projects"),
	};
}

const MAPPING: Record<string, keyof Config> = {
	"compression.level": "compressionLevel",
	"compression.model": "compressionModel",
	"compression.query_aware": "compressionQueryAware",
	"compression.ollama_url": "ollamaUrl",
	"guidance.enabled": "guidanceEnabled",
	"embedding.model": "embeddingModel",
	"embedding.prose_model": "embeddingProseModel",
	"embedding.code_model": "embeddingCodeModel",
	"embedding.code_ratio": "embeddingCodeRatio",
	"embedding.partitions": "embeddingPartitions",
	"embedding.ollama_model": "ollamaEmbedModel",
	"retrieval.confidence_threshold": "retrievalConfidenceThreshold",
	"retrieval.top_k": "retrievalTopK",
	"retrieval.marginal_ratio": "retrievalMarginalRatio",
	"retrieval.expand_context": "retrievalExpandContext",
	"retrieval.confidence_high": "retrievalConfidenceHigh",
	"retrieval.confidence_low": "retrievalConfidenceLow",
	"retrieval.auto_elaborate": "retrievalAutoElaborate",
	"retrieval.refine_hints": "retrievalRefineHints",
	"retrieval.rerank": "retrievalRerank",
	"retrieval.rerank_model": "retrievalRerankModel",
	"retrieval.rerank_topn": "retrievalRerankTopn",
	"indexer.chunking": "indexerChunking",
	"indexer.chunk_budget_chars": "indexerChunkBudgetChars",
	"indexer.ignore": "indexerIgnore",
	"indexer.context_headers": "indexerContextHeaders",
	"indexer.auto_index": "indexerAutoIndex",
	"indexer.max_auto_files": "indexerMaxAutoFiles",
	"indexer.offload": "indexerOffload",
	"indexer.embed_threads": "indexerEmbedThreads",
	"indexer.watch": "indexerWatch",
	"indexer.redact_secrets": "indexerRedactSecrets",
	"memory.redact_pii": "memoryRedactPii",
	"dashboard.port": "dashboardPort",
	"storage.path": "storagePath",
	"pricing.model": "pricingModel",
	"pricing.input": "pricingInput",
	"pricing.output": "pricingOutput",
};

/* eslint-disable @typescript-eslint/no-explicit-any */
function deepMerge(base: any, override: any): any {
	const result = { ...base };
	for (const key of Object.keys(override ?? {})) {
		const value = override[key];
		if (value && typeof value === "object" && !Array.isArray(value) && result[key] && typeof result[key] === "object" && !Array.isArray(result[key])) {
			result[key] = deepMerge(result[key], value);
		} else {
			result[key] = value;
		}
	}
	return result;
}

function applyDict(config: Config, data: any): void {
	const flat: Record<string, any> = {};
	const walk = (obj: any, prefix: string) => {
		for (const key of Object.keys(obj ?? {})) {
			const value = obj[key];
			const p = prefix ? `${prefix}.${key}` : key;
			if (value && typeof value === "object" && !Array.isArray(value)) walk(value, p);
			else flat[p] = value;
		}
	};
	walk(data, "");
	for (const [dotted, attr] of Object.entries(MAPPING)) {
		if (!(dotted in flat)) continue;
		const value = flat[dotted];
		if (attr === "indexerIgnore") {
			if (!Array.isArray(value)) throw new Error(`config indexer.ignore must be a list, got ${typeof value}`);
			const merged = [...DEFAULT_IGNORE];
			for (const item of value) {
				if (typeof item === "string" && !merged.includes(item)) merged.push(item);
			}
			config.indexerIgnore = merged;
		} else if (attr === "indexerMaxAutoFiles") {
			if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
				throw new Error(`config ${dotted} must be a non-negative integer`);
			}
			config.indexerMaxAutoFiles = value;
		} else if (attr === "indexerEmbedThreads") {
			if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
				throw new Error(`config ${dotted} must be a non-negative integer (0 = library default)`);
			}
			config.indexerEmbedThreads = value;
		} else if (attr === "embeddingCodeRatio") {
			if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
				throw new Error(`config ${dotted} must be a number between 0 and 1`);
			}
			config.embeddingCodeRatio = value;
		} else if (attr === "embeddingPartitions") {
			if (!Array.isArray(value)) {
				throw new Error(`config embedding.partitions must be a list, got ${typeof value}`);
			}
			const partitions: EmbeddingPartition[] = [];
			value.forEach((item: unknown, i: number) => {
				const dotted = `embedding.partitions[${i}]`;
				if (!item || typeof item !== "object" || Array.isArray(item)) {
					throw new Error(`config ${dotted} must be an object with glob and model`);
				}
				const { glob, model } = item as Record<string, unknown>;
				if (typeof glob !== "string" || glob.trim() === "") {
					throw new Error(`config ${dotted}.glob must be a non-empty string`);
				}
				if (typeof model !== "string" || model.trim() === "") {
					throw new Error(`config ${dotted}.model must be a non-empty string`);
				}
				partitions.push({ glob: glob.trim(), model: model.trim() });
			});
			config.embeddingPartitions = partitions;
		} else if (attr === "embeddingModel" || attr === "embeddingProseModel" || attr === "embeddingCodeModel" || attr === "ollamaEmbedModel") {
			if (typeof value !== "string" || value.trim() === "") {
				throw new Error(`config ${dotted} must be a non-empty string`);
			}
			(config as any)[attr] = value;
		} else if (attr === "indexerOffload") {
			if (typeof value !== "boolean") throw new Error(`config ${dotted} must be true or false`);
			config.indexerOffload = value;
		} else if (attr === "dashboardPort") {
			if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 65535) {
				throw new Error(`config ${dotted} must be an integer between 0 and 65535 (0 = pick a free port)`);
			}
			config.dashboardPort = value;
		} else if (attr === "pricingInput" || attr === "pricingOutput") {
			if (value !== null && typeof value !== "number") throw new Error(`config ${dotted} must be a number or null`);
			(config as any)[attr] = value;
		} else {
			(config as any)[attr] = value;
		}
	}
}

function readYaml(filePath: string): any {
	if (!fs.existsSync(filePath)) return {};
	try {
		return YAML.parse(fs.readFileSync(filePath, "utf-8")) ?? {};
	} catch (err) {
		throw new Error(`failed to parse ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
	}
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * Defaults ← global file ← each project file in order. A later layer overrides
 * the previous one per key; a list value (indexer.ignore) replaces the earlier
 * list on top of the built-in defaults. Missing files are simply absent layers.
 */
export function loadConfig(globalPath: string = DEFAULT_GLOBAL_PATH, ...projectPaths: string[]): Config {
	const config = defaultConfig();
	const merged = [globalPath, ...projectPaths].map((p) => readYaml(p)).reduce((base, data) => deepMerge(base, data), {});
	applyDict(config, merged);
	return config;
}

/**
 * Load config for a project directory: global, then `.context-engine.yaml`,
 * then `.pi/context-engine.yaml`. `globalPath` is only a seam for tests, so
 * they never depend on the machine's real global file.
 */
export function loadConfigForProject(projectDir: string, globalPath: string = DEFAULT_GLOBAL_PATH): Config {
	return loadConfig(
		globalPath,
		path.join(projectDir, PROJECT_CONFIG_NAME),
		path.join(projectDir, PROJECT_LOCAL_CONFIG),
	);
}

/** Env var `PCE_OLLAMA_URL` wins over config, mirroring upstream `CCE_OLLAMA_URL`. */
export function resolveOllamaUrl(config: Config): string {
	return process.env.PCE_OLLAMA_URL?.trim() || config.ollamaUrl;
}
