/**
 * Extension → language mapping, shared by the indexing pipeline and the
 * embedding model resolver (issue #53). Lives in its own module so the
 * resolver can classify files without importing the pipeline (which would
 * be a circular import).
 */
export const LANGUAGE_MAP: Record<string, string> = {
	".py": "python",
	".js": "javascript",
	".ts": "typescript",
	".jsx": "javascript",
	".tsx": "tsx",
	".mjs": "javascript",
	".cjs": "javascript",
	".md": "markdown",
	".markdown": "markdown",
	".mdx": "markdown",
	".php": "php",
	".html": "html",
	".htm": "html",
	".css": "css",
	".scss": "css",
	".less": "css",
	".json": "json",
	".yaml": "yaml",
	".yml": "yaml",
	".toml": "toml",
	".sh": "bash",
	".bash": "bash",
	".zsh": "bash",
	".rb": "ruby",
	".go": "go",
	".rs": "rust",
	".java": "java",
	".c": "c",
	".cpp": "cpp",
	".h": "c",
	".hpp": "cpp",
	".swift": "swift",
	".kt": "kotlin",
	".kts": "kotlin",
	".sql": "sql",
	".graphql": "graphql",
	".gql": "graphql",
	".proto": "protobuf",
	".xml": "xml",
	".lua": "lua",
	".ex": "elixir",
	".exs": "elixir",
	".erl": "erlang",
	".hs": "haskell",
	".scala": "scala",
	".dart": "dart",
	".al": "al",
	".vue": "vue",
	".svelte": "svelte",
	".pl": "perl",
	".cs": "csharp",
	".fs": "fsharp",
	".zig": "zig",
	".tf": "terraform",
	".hcl": "hcl",
};

/** Language a file extension maps to; "plaintext" is the pipeline's fallback. */
export function languageForExtension(ext: string): string {
	return LANGUAGE_MAP[ext.toLowerCase()] ?? "plaintext";
}

/**
 * Mapped extensions that are data/config rather than source code. Everything
 * else in LANGUAGE_MAP counts as CODE for the auto embedding-model profile
 * (issue #56), whether or not a tree-sitter wasm exists for it: `isAstLanguage`
 * only covers the ~10 grammars the chunker ships, so keying "code" on it left
 * .al, .rb, .sh, .swift, .kt, .vue, .svelte, .sql, .cs … counted as neither.
 */
export const DATA_EXTENSIONS: ReadonlySet<string> = new Set([
	".json",
	".yaml",
	".yml",
	".toml",
	".xml",
	".proto",
]);
