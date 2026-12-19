---
name: context-search
description: Using context_search well. When to search, phrasing effective queries, reading confidence and overflow markers, expanding hits and related code from codemode scripts, and index upkeep. Load when a search misses or returns weak hits.
---

# Searching the project index with `context_search`

`context_search` is a semantic code search over this project's index: tree-sitter chunks, hybrid vector + BM25, with confidence scores. The system prompt carries the short version of these rules. This file has the detail, examples included.

## Which tools you can call directly

- **`context_search`** is declared. Call it as a tool.
- **`expand_chunk`, `related_context`, `index_status`, `reindex`** are registered for codemode only. They are not declared, so a direct call fails. Call them from a `codemode` script, for example `await tools.expand_chunk({ chunk_id })`. In a script, `await api("reindex")` shows a tool's full documentation.
- **Why:** these four were used in at most two sessions out of more than a hundred in a month, while every session paid for their schemas.

## When to search vs. when not to

SEARCH when:

- Starting a new task and you need to understand the relevant code area
- You need to find where a concept, pattern, or feature is implemented
- Before editing code you haven't recently read
- You need cross-file relationships (callers, imports, dependents)

SKIP the search when:

- You already have the file contents in context from a recent read
- You were given an exact file path and line numbers
- You need a simple exact-string match (use bash with grep/rg instead)
- You are editing a file you just read in the current turn

## Writing effective queries

GOOD queries are specific, scoped, and name concrete symbols or behavior:

- "How does the AuthenticationMiddleware validate JWT tokens? Show the verify method and its error handling"
- "Where is the UserService.createUser method defined? Show the full implementation and parameters"
- "Find all HTTP route handlers that accept file uploads"
- "How does the EventBus dispatch events to subscribers?"

POOR queries are vague, broad, or just a symbol dump:

- "Show me the codebase"
- "Authentication"
- "Find UserService"

RULES:

1. Describe WHAT you want in natural language. The index is semantic, so prose works better than keywords.
2. Include CONTEXT: what is it for (implementation? debugging? refactoring?)
3. Ask for the LEVEL OF DETAIL: "full method", "the interface and its implementors", "the call chain"
4. Combine related lookups into ONE query instead of several calls

## Reading the results

- **Chunk format:** each hit is a compressed chunk, `[path:start] (confidence: 0.xx)` followed by the code.
- **Overflow list:** an `expand_chunk` reference list means results were cut by the token budget. Expand only the ones you actually need, never every entry.
- **Low confidence:** below ~0.5 usually means the index has nothing better. Rephrase rather than trusting a weak hit.
- **Index, not the live file:** results come from the index. Before editing, open the file with `read` to see its current state.
- **Query confidence:** a `[query confidence: low|medium - ...]` line at the end means the retriever itself judged the query weak (top score, retrieval-path agreement, file margin). Act on its hints instead of re-reading files: name a file or symbol, or drop vague terms. `high` confidence is reported by silence, not a line.

## Before editing code

Search once with a query covering ALL of:

- The function, method or class you are modifying (full implementation)
- Its types and constants
- Callers that could break

Example: "I need to add a retry parameter to HttpClient.request. Show the HttpClient class with the request method, HttpClientConfig, every caller of request(), and error types it throws."

## Iterative search

If the first search misses:

1. REPHRASE: the codebase may use different names than you expect
2. BROADEN: add surroundings ("and the module that defines it")
3. NARROW: add specifics ("the async version returning a Promise")
4. Change ANGLE: search for tests, the type definition, or a usage example

## Combining with other tools

- **`related_context`** (codemode script): walk import and defines edges from a hit to reach neighbouring code, hub symbols first.
- **`read`**: full current file contents when you are about to edit. Search returns excerpts.
- **`bash` with grep/rg**: exact strings (TODO markers, error messages, literal identifiers).
- **`bash` with git**: history, for example `git log -p -- path/to/file`.

## Index lifecycle

- **Empty index:** if a search says the index is empty, a background index is already running. Retry shortly, or run `/context-index` for a synchronous build.
- **After large refactors:** `reindex` from a codemode script, or `/context-index`, keeps results current. `index_status` from a codemode script, or `/context-status`, reports freshness and measured token savings.
- **Cheap incremental runs:** an incremental re-index only re-reads changed files.
- **Wiping the index:** `/context-index --reset` deletes a stale or corrupted index safely mid-session. Memory and sessions survive, and the next search rebuilds.
