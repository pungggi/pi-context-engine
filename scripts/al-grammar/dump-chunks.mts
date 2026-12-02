// One-off regression harness for the web-tree-sitter 0.22 -> 0.25 migration
// (#56): dumps every chunk the HEAD chunker produces for one sample per
// grammar, in both chunking modes, so the output before and after the runtime
// upgrade can be diffed byte-for-byte. Not a test; run with tsx.
//
//   npx tsx scripts/al-grammar/dump-chunks.mts > old.json
import { Chunker, isAstLanguage, warmupLanguages } from "../../src/indexer/chunker.js";

const SAMPLES: Record<string, string> = {
	python: `"""Doc."""\nimport os\nfrom decimal import Decimal\n\nCONST = 1\n\ndef charge(order_id: int, amount: Decimal) -> bool:\n    """Charge."""\n    return True\n\nclass Gateway:\n    def __init__(self, key):\n        self.key = key\n\n    def refund(self, pid):\n        return os.getenv("X")\n`,
	javascript: `import { a } from "./a.js";\nimport * as b from "pkg";\nexport const CONFIG = { retries: 3 };\n\nexport function createOrder(items) {\n  return { items };\n}\n\nexport class OrderService {\n  cancel(id) {\n    return fetch(\`/orders/\${id}\`);\n  }\n  static make = () => 1;\n}\n`,
	typescript: `import type { T } from "./t";\nimport { helper } from "./util.js";\n\nexport const CONFIG: Record<string, number> = { retries: 3 };\nexport type Kind = "a" | "b";\n\nexport function alpha(x: number): number {\n  return x + 1;\n}\n\nexport function* gen<T>(items: T[]): Generator<T> {\n  yield items[0];\n}\n\nexport class Widget<T> implements T {\n  private n = 1;\n  render(): string {\n    return "w";\n  }\n  *lines() {\n    yield 1;\n  }\n}\n\nexport default async function main() {}\n`,
	tsx: `import React from "react";\n\nexport const App = ({ title }: { title: string }) => {\n  return <div className="x">{title}</div>;\n};\n\nexport function Btn(props: { onClick: () => void }) {\n  return <button onClick={props.onClick}>go</button>;\n}\n`,
	php: `<?php\nnamespace App;\nuse Illuminate\\Support\\Str;\n\nfinal class Helper\n{\n    private string $name;\n\n    public function __construct(string $name)\n    {\n        $this->name = $name;\n    }\n\n    public function slug(string $text): string\n    {\n        return Str::slug($text);\n    }\n}\n\nfunction helperFn(int $a): int\n{\n    return $a * 2;\n}\n`,
	go: `package main\n\nimport (\n\t"fmt"\n\t"os"\n)\n\ntype Server struct {\n\tAddr string\n}\n\nfunc (s *Server) Run() error {\n\treturn nil\n}\n\nfunc main() {\n\tfmt.Println(os.Args)\n}\n`,
	rust: `use std::collections::HashMap;\nuse crate::util::helper;\n\npub struct Config {\n    pub retries: u32,\n}\n\nimpl Config {\n    pub fn new() -> Self {\n        Config { retries: 3 }\n    }\n}\n\npub fn run<T: Into<String>>(x: T) -> Result<(), Box<dyn std::error::Error>> {\n    let _m: HashMap<_, _> = HashMap::new();\n    Ok(())\n}\n`,
	java: `package com.example;\n\nimport java.util.List;\n\npublic final class Service {\n    private final int retries;\n\n    public Service(int retries) {\n        this.retries = retries;\n    }\n\n    public List<String> names() {\n        return List.of("a");\n    }\n\n    static int helper() {\n        return 1;\n    }\n}\n\ninterface Repo {\n    void save(String id);\n}\n\nenum Status {\n    ACTIVE,\n    INACTIVE\n}\n`,
	csharp: `using System;\nusing System.Collections.Generic;\n\nnamespace App\n{\n    public record Point(int X, int Y);\n\n    public class Service\n    {\n        public Service() { }\n\n        public List<string> Names()\n        {\n            return new List<string>();\n        }\n    }\n\n    public struct S { public int A; }\n\n    public enum E { A, B }\n\n    public interface IRepo { void Save(string id); }\n}\n`,
};

await warmupLanguages(Object.keys(SAMPLES));
const out: Record<string, unknown> = {};
for (const [lang, src] of Object.entries(SAMPLES)) {
	if (!isAstLanguage(lang)) throw new Error(`${lang} is not an AST language`);
	const legacy = new Chunker().chunkWithImports(src, `src/sample.${lang}`, lang);
	const density = new Chunker().chunkWithImports(src, `src/sample.${lang}`, lang, { chunking: "ast-density", budgetChars: 120 });
	out[lang] = {
		astLanguage: isAstLanguage(lang),
		legacy: { imports: legacy.imports, importSpecs: legacy.importSpecs, chunks: legacy.chunks.map((c) => ({ id: c.id, type: c.chunkType, startLine: c.startLine, endLine: c.endLine, metadata: c.metadata, content: c.content })) },
		density: { imports: density.imports, importSpecs: density.importSpecs, chunks: density.chunks.map((c) => ({ id: c.id, type: c.chunkType, startLine: c.startLine, endLine: c.endLine, metadata: c.metadata, content: c.content })) },
	};
}
console.log(JSON.stringify(out, null, 1));
