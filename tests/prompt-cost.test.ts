// Prompt-cost contract for the tools this package declares and the skill it ships.
//
// Why: every session pays for the tools this package declares to the model and
// for the skill pi lists in the system prompt. Both are bounded here the way
// pi measures them: the pi-ai estimator (chars / 3.5), tool schema = the
// `{ name, description, parameters }` object pi declares. A description that
// grows past the budget fails this file instead of quietly costing tokens on
// every request.

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatSkillsForPrompt, loadSkillsFromDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import contextEngineExtension from "../src/extension.js";
import { formatResults } from "../src/engine.js";
import { CONTEXT_SEARCH_GUIDELINES, CONTEXT_SEARCH_SKILL } from "../src/guidance.js";
import type { Chunk } from "../src/types.js";

interface RegisteredTool {
	name: string;
	description: string;
	parameters: unknown;
	/** Absent means `direct`, pi's default. */
	exposure?: string;
	execute?: unknown;
}

/** The tools the package registers, exactly as pi receives them. */
function registeredTools(): RegisteredTool[] {
	const tools: RegisteredTool[] = [];
	const pi = {
		on: () => undefined,
		registerTool: (tool: RegisteredTool) => void tools.push(tool),
		registerCommand: () => undefined,
	};
	contextEngineExtension(pi as unknown as ExtensionAPI);
	return tools;
}

/** pi declares `{ name, description, parameters }` per tool; that is what the model is billed for. */
const declaredTokens = (tool: RegisteredTool): number =>
	estimateTextTokens(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }));

const DECLARED = ["context_search", "session_recall", "session_timeline", "session_event", "record_decision", "record_code_area"];
const CODEMODE_ONLY = ["expand_chunk", "related_context", "index_status", "reindex"];

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
	files?: string[];
	pi?: { skills?: string[] };
};

describe("tool exposure", () => {
	it("declares six tools and keeps the four low-use ones callable from codemode only", () => {
		const exposure = new Map(registeredTools().map((tool) => [tool.name, tool.exposure ?? "direct"]));
		// Still ten tools: nothing was removed, the four just stopped being declared.
		expect([...exposure.keys()].sort()).toEqual([...DECLARED, ...CODEMODE_ONLY].sort());
		for (const name of DECLARED) expect(exposure.get(name), name).toBe("direct");
		for (const name of CODEMODE_ONLY) expect(exposure.get(name), name).toBe("codemode");
	});

	it("keeps the declared schemas within budget", () => {
		const declared = registeredTools().filter((tool) => (tool.exposure ?? "direct") === "direct");
		// 1,288 tokens with all ten tools declared (main at the time of the change).
		expect(declared.reduce((total, tool) => total + declaredTokens(tool), 0)).toBeLessThanOrEqual(950);
	});

	it("keeps every parameter of the shortened tools", () => {
		const parameters = (name: string) =>
			Object.keys((registeredTools().find((tool) => tool.name === name)?.parameters as { properties?: object } | undefined)?.properties ?? {});
		// context_search keeps its behavior: same three parameters, same defaults.
		expect(parameters("context_search")).toEqual(["query", "top_k", "max_tokens"]);
		expect(parameters("session_timeline")).toEqual(["session_id", "limit"]);
		expect(parameters("session_event")).toEqual(["event_id"]);
	});
});

describe("bundled skill", () => {
	it("is listed in the package manifest and shipped in the tarball", () => {
		expect(manifest.pi?.skills).toEqual([`./skills/${CONTEXT_SEARCH_SKILL}`]);
		expect(manifest.files).toContain("skills");
	});

	it("pi loads it from the manifest path and lists it with name, description and location", () => {
		const loaded = (manifest.pi?.skills ?? []).flatMap((rel) => loadSkillsFromDir({ dir: path.join(root, rel), source: "test" }).skills);
		expect(loaded.map((skill) => skill.name)).toEqual([CONTEXT_SEARCH_SKILL]);
		const skill = loaded[0]!;
		// The model may load it on its own: it is not a command-only skill.
		expect(skill.disableModelInvocation).toBe(false);
		// Its file is where the frontmatter name says.
		expect(skill.filePath).toBe(path.join(root, "skills", CONTEXT_SEARCH_SKILL, "SKILL.md"));

		const prompt = formatSkillsForPrompt([skill]);
		expect(prompt).toContain(`<name>${CONTEXT_SEARCH_SKILL}</name>`);
		expect(prompt).toContain(`<description>${skill.description}</description>`);
		// pi tells the model where the skill lives so it can read it.
		expect(prompt).toContain("<location>");
	});

	it("keeps the skill listing within budget", () => {
		// The listing is paid on every request like the guidance section: the
		// description is the part that routes, the rest is name and path.
		const skill = loadSkillsFromDir({ dir: path.join(root, "skills", CONTEXT_SEARCH_SKILL), source: "test" }).skills[0]!;
		expect(estimateTextTokens(skill.description)).toBeLessThanOrEqual(80);
		expect(skill.description).toContain("context_search");
	});
});

describe("codemode-only tools stay reachable", () => {
	it("keeps them executable for scripts and other tools", () => {
		const codemodeTools = registeredTools().filter((tool) => CODEMODE_ONLY.includes(tool.name));
		expect(codemodeTools).toHaveLength(CODEMODE_ONLY.length);
		for (const tool of codemodeTools) expect(typeof tool.execute, tool.name).toBe("function");
	});

	it("the context_search overflow list shows the script call form", () => {
		const chunk = {
			id: "abc123",
			filePath: "src/a.ts",
			startLine: 10,
			confidenceScore: 0.42,
			content: "const a = 1;",
			compressedContent: "const a = 1;",
		} as unknown as Chunk;
		const body = formatResults([], [chunk]);
		// A direct call is not declared any more, so the pointer must be the
		// form a codemode script can run.
		expect(body).toContain('tools.expand_chunk({ chunk_id: "abc123" })');
		expect(body).not.toContain("expand_chunk(chunk_id=");
	});
});

describe("guidance section", () => {
	it("names the skill and is a fraction of the detail it delegates", () => {
		const skill = fs.readFileSync(path.join(root, "skills", CONTEXT_SEARCH_SKILL, "SKILL.md"), "utf-8");
		expect(CONTEXT_SEARCH_GUIDELINES).toContain(`skill \`${CONTEXT_SEARCH_SKILL}\``);
		// The section costs about a tenth of the skill body, which is read only when needed.
		expect(estimateTextTokens(CONTEXT_SEARCH_GUIDELINES) * 8).toBeLessThan(estimateTextTokens(skill));
	});
});
