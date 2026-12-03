#!/usr/bin/env bash
#
# Build and package the tree-sitter AL grammar that the chunker vendors (#56).
#
# WHY THIS EXISTS
# The chunker needs a prebuilt `tree-sitter-al.wasm`: user machines have no C
# toolchain, and the grammar's npm package (`@sshadows/tree-sitter-al`) runs
# node-gyp-build on install, which is exactly the kind of install-time build we
# do not want in a pi extension. So the wasm is vendored, and this script is
# the single source of truth for where it comes from:
#
#   - the grammar repository and the EXACT commit we take (pin + tag check),
#   - the grammar's own freshness gate (committed wasm == committed sources),
#   - a build from that commit's sources with a pinned tree-sitter CLI (docker),
#   - proofs that the build is the committed parser: the regenerated
#     src/parser.c must be byte-identical, and the wasm must parse a fixture
#     identically to the grammar's own binary,
#   - a load check under THIS repo's web-tree-sitter range,
#   - BUILD.md with every hash and version needed to audit the binary.
#
# The same steps run in GitHub Actions (.github/workflows/build-al-wasm.yml)
# and locally. CI always builds; locally, --committed needs no docker.
#
# Usage:
#   scripts/al-grammar/build-al-wasm.sh [--committed] [OUT_DIR]
#
#   OUT_DIR     where the package is written (default: build/al-wasm)
#   --committed skip the build and package the grammar's own committed wasm
#               instead (still gated by its freshness check and the runtime
#               load check). For machines without docker. With the pinned CLI
#               the build is byte-identical to it anyway, so the vendored file
#               does not depend on which path produced it.
#
# Output layout (OUT_DIR):
#   tree-sitter-al.wasm   the binary to vendor
#   node-types.json       the grammar's node types (chunker mapping source)
#   LICENSE               the grammar's MIT license
#   BUILD.md              provenance record
set -euo pipefail

# ── Pins ─────────────────────────────────────────────────────────────────────
# Grammar: SShadowS/tree-sitter-al (MIT). Pinned by commit; the tag is checked
# against it so the two can never drift apart silently.
GRAMMAR_REPO="https://github.com/SShadowS/tree-sitter-al"
GRAMMAR_TAG="v5.4.0"
GRAMMAR_SHA="88bb6871b60dcbead9853557f3da969250215f66"

# tree-sitter CLI used to BUILD. This is the version the grammar's own CI
# pins: the generator that wrote its committed src/parser.c. `tree-sitter
# build` force-regenerates parser.c from grammar.js (CLI >= 0.24), so any
# other CLI version would compile a parser nobody has tested; the regenerated
# file is diffed below to prove it is unchanged.
TREE_SITTER_CLI_VERSION="0.27.0"
# ─────────────────────────────────────────────────────────────────────────────

COMMITTED_ONLY=0
OUT_DIR=""
while [ $# -gt 0 ]; do
	case "$1" in
	--committed) COMMITTED_ONLY=1 ;;
	-h | --help)
		sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
		exit 0
		;;
	-*) echo "unknown option: $1" >&2; exit 2 ;;
	*) OUT_DIR="$1" ;;
	esac
	shift
done
OUT_DIR="${OUT_DIR:-build/al-wasm}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Resolve against the CALLER's directory, before the cd into the clone below:
# a relative OUT_DIR interpreted after that cd lands inside the throwaway
# clone and vanishes with it.
OUT_DIR="$(mkdir -p "$OUT_DIR" && cd "$OUT_DIR" && pwd)"

WORK="$(mktemp -d -t al-grammar-XXXXXX)"
trap 'rm -rf "$WORK"' EXIT

echo "==> clone $GRAMMAR_REPO @ $GRAMMAR_SHA"
git init -q "$WORK/al"
git -C "$WORK/al" remote add origin "$GRAMMAR_REPO"
git -C "$WORK/al" fetch -q --depth 1 origin "$GRAMMAR_SHA"
git -C "$WORK/al" checkout -q --detach FETCH_HEAD
# The tag must point at the pinned commit: this is what makes the pin auditable
# against the grammar's release history instead of being a bare hash.
git -C "$WORK/al" fetch -q --depth 1 origin "refs/tags/$GRAMMAR_TAG:refs/tags/$GRAMMAR_TAG"
TAG_SHA="$(git -C "$WORK/al" rev-parse "$GRAMMAR_TAG^{commit}")"
if [ "$TAG_SHA" != "$GRAMMAR_SHA" ]; then
	echo "tag $GRAMMAR_TAG points at $TAG_SHA, expected $GRAMMAR_SHA" >&2
	exit 1
fi
echo "    $GRAMMAR_TAG -> $GRAMMAR_SHA OK"

cd "$WORK/al"

echo "==> upstream freshness gate (committed wasm == committed sources)"
# The grammar's own check: sha256 of src/parser.c + src/scanner.c against the
# stamp written when the wasm was last built. Fails if the committed wasm is
# stale relative to the grammar at this commit.
./tools/check-wasm-fresh.sh

sha() { sha256sum "$1" | awk '{sub(/^\*/, "", $2); print $1}'; }
COMMITTED_WASM="$WORK/al/tree-sitter-al.wasm"
COMMITTED_SHA="$(sha "$COMMITTED_WASM")"

PKG_WASM="$COMMITTED_WASM"
PKG_ORIGIN="the grammar's own committed tree-sitter-al.wasm (--committed: no build in this run)"
if [ "$COMMITTED_ONLY" = "0" ]; then
	echo "==> build from source: tree-sitter-cli@$TREE_SITTER_CLI_VERSION (docker)"
	npm install -g --silent "tree-sitter-cli@$TREE_SITTER_CLI_VERSION"
	tree-sitter --version
	# `build --wasm` always compiles through docker (the emscripten image the
	# CLI pins); there is no local-toolchain mode to fall back on.
	tree-sitter build --wasm -o "$WORK/tree-sitter-al.built.wasm" .
	# `build` regenerated src/parser.c with the CLI's generator. With the
	# pinned CLI it must be byte-identical to the committed one, otherwise the
	# committed wasm is not what this grammar + CLI produce and the comparison
	# below would be between two different parsers.
	if ! git diff --quiet -- src/parser.c src/scanner.c; then
		git --no-pager diff --stat -- src/parser.c src/scanner.c
		echo "tree-sitter $TREE_SITTER_CLI_VERSION regenerated a different parser.c" >&2
		exit 1
	fi
	echo "    regenerated parser.c is byte-identical to the committed one"
	BUILT="$WORK/tree-sitter-al.built.wasm"
	BUILT_SHA="$(sha "$BUILT")"
	if [ "$BUILT_SHA" = "$COMMITTED_SHA" ]; then
		BYTE_IDENTICAL="yes"
	else
		# Not a failure: a toolchain drift in the CLI's docker image changes
		# bytes, not the parser. The identical-parse-tree check below is what
		# the build must pass; this line records what happened.
		BYTE_IDENTICAL="no (toolchain drift; parse trees compared below)"
	fi
	echo "    built wasm sha256 $BUILT_SHA"
	echo "    byte-identical to the grammar's committed wasm: $BYTE_IDENTICAL"
	PKG_WASM="$BUILT"
	PKG_ORIGIN="built from source in this run (tree-sitter-cli@$TREE_SITTER_CLI_VERSION, docker) from the pinned commit"
fi

echo "==> load check under this repo's web-tree-sitter + fixture parse"
if [ -n "${BUILT:-}" ]; then
	node "$SCRIPT_DIR/verify-al-wasm.mjs" "$PKG_WASM" --compare "$COMMITTED_WASM" --fixture "$SCRIPT_DIR/fixtures/verify.al"
else
	node "$SCRIPT_DIR/verify-al-wasm.mjs" "$PKG_WASM" --fixture "$SCRIPT_DIR/fixtures/verify.al"
fi

echo "==> write $OUT_DIR"
cp "$PKG_WASM" "$OUT_DIR/tree-sitter-al.wasm"
cp src/node-types.json LICENSE "$OUT_DIR/"

PKG_SHA="$(sha "$OUT_DIR/tree-sitter-al.wasm")"
{
	echo "# tree-sitter-al.wasm: build provenance"
	echo
	echo "- grammar: $GRAMMAR_REPO"
	echo "- tag: $GRAMMAR_TAG"
	echo "- commit: $GRAMMAR_SHA"
	echo "- license: MIT (see LICENSE)"
	echo "- packaged binary: $PKG_ORIGIN"
	echo "- packaged wasm sha256: $PKG_SHA"
	echo "- packaged wasm size: $(wc -c <"$OUT_DIR/tree-sitter-al.wasm") bytes"
	echo "- grammar's own committed tree-sitter-al.wasm sha256: $COMMITTED_SHA"
	if [ -n "${BUILT:-}" ]; then
		echo "- built in this run with tree-sitter-cli@$TREE_SITTER_CLI_VERSION (docker): sha256 $BUILT_SHA"
		echo "- byte-identical to the grammar's committed wasm: $BYTE_IDENTICAL"
		echo "- regenerated src/parser.c byte-identical to the committed one: yes"
		echo "- parse tree on fixtures/verify.al identical to the committed wasm: yes"
	fi
	echo "- upstream inputs stamp (the sources the committed wasm was built from):"
	sed 's/^/  /' tree-sitter-al.wasm.inputs.sha256
	echo "- upstream freshness gate: OK"
	echo "- packaged at: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
	if [ -n "${GITHUB_RUN_ID:-}" ]; then
		echo "- run: ${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-}/actions/runs/$GITHUB_RUN_ID"
	fi
} >"$OUT_DIR/BUILD.md"

cat "$OUT_DIR/BUILD.md"
echo "==> done: $OUT_DIR"
