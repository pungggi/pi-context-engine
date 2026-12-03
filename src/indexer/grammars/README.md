# Vendored tree-sitter grammars

Third-party notice and provenance for grammar binaries this package ships
itself, outside `tree-sitter-wasms`. The chunker resolves a vendored
`src/indexer/grammars/<stem>.wasm` before the bundled one
(`resolveGrammarPath()` in `src/indexer/chunker.ts`).

## tree-sitter-al.wasm

| | |
|---|---|
| Language | AL (Microsoft Dynamics 365 Business Central) |
| Grammar | <https://github.com/SShadowS/tree-sitter-al> |
| Commit | `88bb6871b60dcbead9853557f3da969250215f66` (tag `v5.4.0`) |
| License | MIT, Copyright (c) 2024 Torben Leth. Full text: `LICENSE-tree-sitter-al` |
| wasm sha256 | `644426540911ef46dab06ff7c3d7927b1544e0a2f18b5b2b47c9d7d86f669171` (16,313,760 bytes) |
| Built from | the commit's `src/parser.c` `5a2a2a9b…bf6e` + `src/scanner.c` `eb97dcf3…95d9`, with tree-sitter CLI 0.27.0 (docker) |
| Generator | tree-sitter CLI v0.27.0, the version the grammar's CI pins as the one that wrote its `src/parser.c` |
| Build | [build-al-wasm run 46997692888](https://github.com/pungggi/pi-context-engine/actions/runs/46997692888): built from the pinned commit with tree-sitter CLI 0.27.0 in docker. **Byte-identical** to the grammar's own committed `tree-sitter-al.wasm` (same sha256): the pinned CLI regenerates the same `parser.c` and the same binary. |

`node-types.json` is the grammar's, unmodified. It is reference material for
the node types the chunker maps (`FUNCTION_TYPES`, `CLASS_TYPES`,
`IMPORT_TYPES`): change the mapping only against it, never from memory.

### Why it is vendored

- **Newer ABI than the bundle.** The grammar is ABI 15. `tree-sitter-wasms`
  ships ABI 13/14 grammars and has no AL entry, so it cannot supply it. ABI 15
  is also why this package requires web-tree-sitter >= 0.25.
- **The npm package builds native code on install.** `@sshadows/tree-sitter-al`
  runs `node-gyp-build`, which needs a toolchain on the user's machine. A pi
  extension must install with none. The wasm alone is what the chunker uses.

### Where the binary comes from

It is built in GitHub Actions from the pinned commit's sources, with the
same tree-sitter CLI version the grammar's own CI pins (0.27.0, the generator
that wrote its committed `src/parser.c`). The build reproduces the grammar's
own committed `tree-sitter-al.wasm` byte for byte, so there is exactly one
binary behind the vendored file: the one the grammar author validated on a
70,000-file corpus and ships in its GitHub release and npm package.

The CLI pin matters more than it looks. Since tree-sitter CLI 0.24,
`tree-sitter build` regenerates `src/parser.c` with the CLI's own generator, so
building with any other CLI version would compile a parser nobody has run the
corpus on. The script fails if the regenerated file differs by a byte.

### How it is verified

`scripts/al-grammar/build-al-wasm.sh` is the single source of truth for the
pin, the build and the checks. `.github/workflows/build-al-wasm.yml` runs it on
pushes and pull requests touching `scripts/al-grammar/**`, and on dispatch. It:

1. Clones the grammar at the pinned commit and checks that tag `v5.4.0`
   points at it.
2. Runs the grammar's freshness gate (its committed wasm matches its
   committed `src/parser.c` + `src/scanner.c`).
3. Builds the wasm with tree-sitter CLI 0.27.0 in docker and requires the
   regenerated `src/parser.c` to be byte-identical to the committed one.
4. Loads both the built and the committed wasm under the web-tree-sitter
   version this package declares and requires the ABI inside the runtime's
   compatible range, language name `al`, a clean parse of
   `scripts/al-grammar/fixtures/verify.al`, and an identical parse tree for
   both (`scripts/al-grammar/verify-al-wasm.mjs`).
5. Writes `BUILD.md` with every hash above and whether the build is
   byte-identical to the committed wasm (a toolchain drift in the CLI's docker
   image changes bytes, not the parser; it is recorded, and step 4 is what a
   build must pass).
6. Uploads `tree-sitter-al.wasm`, `node-types.json`, `LICENSE` and `BUILD.md`
   as the `tree-sitter-al-wasm` artifact.

### Upgrading the grammar

1. Edit the pins at the top of `scripts/al-grammar/build-al-wasm.sh`
   (`GRAMMAR_TAG`, `GRAMMAR_SHA`, and `TREE_SITTER_CLI_VERSION` if the grammar
   changed the generator that wrote its `src/parser.c`). Take the commit from
   `git rev-parse <tag>^{commit}` in the grammar repository.
2. Push the change (or dispatch the workflow from `main`) and download the
   artifact: `gh run download -n tree-sitter-al-wasm`.
3. Copy `tree-sitter-al.wasm` and `node-types.json` over the ones here, and
   update the table above from `BUILD.md`.
4. Re-check the chunker's node-type mapping against the new
   `node-types.json`, then run `npm run check`.

To run the same steps locally: `scripts/al-grammar/build-al-wasm.sh [OUT_DIR]`
(needs `node` and docker). Without docker, `--committed` packages the
grammar's own binary after the same gates, which with the pinned CLI is the
same file. Never edit a `.wasm` by hand.
