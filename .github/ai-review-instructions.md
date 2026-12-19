# Review-Regeln für den AI-Reviewer (Repo: pi-context-engine)

Der Bot liest diese Datei vom PR-Head. Kurze, konkrete Regeln, eine pro Zeile.

## Projekt

- Einzelnes npm-Paket (kein Monorepo): `src/` = Index-Pipeline (`indexer/`), Speicher (`storage/`, SQLite + sqlite-vec), Retrieval (`retrieval/`), Memory (`memory/`), Dashboard, `extension.ts` (pi-Eintritt: Commands + Tool-Registrierung).
- Alles läuft lokal im pi-Prozess: keine Cloud, keine externen API-Aufrufe im Index-/Query-Pfad (Ausnahme: expliziter `/context-warmup`).
- Konsument ist das Tool-Schema (`context_search`, `related_context`, `index_status`) — das steht in README und `extension.ts`, nicht in einem separaten API-Vertrag.
- Tests: `vitest` (`npm test`, ~600 Tests) + `npm run typecheck` (`tsc --noEmit`) müssen grün bleiben; CI läuft auf Node 22, ubuntu UND windows.
- `package-lock.json`, `.pi/`, Generiertes wird nicht gerewtet (automatisch ausgeschlossen).

## Regeln

- Keine Secrets, API-Keys oder Tokens im Code, in Configs oder in Logs.
- Kein `any` in neuem Code ohne kurze Begründung (eslint-Disable ist die Begründung).
- Neue Logik braucht Tests (oder eine Begründung im PR, warum nicht).
- Tool- und Command-Schemas nicht still brechen: neue Parameter sind Additive, bestehende Namen/Typen bleiben.
- SQLite-Schema-Änderungen brauchen einen Migrationspfad (schema version bump) und dürfen alte Indizes nicht unlesbar machen.
- Fehler nicht verschlucken: keine leeren catch-Blöcke; Fehler mit Kontext weiterreichen oder als `result.errors` melden.
- Pfade immer mit `path.join`/`path.normalize` — Windows ist First-Class-Ziel (CI beweist das).
- Keine Netzwerkzugriffe im automatischen Index-/Watcher-Pfad (nur der explizite Warmup-Befehl).
- Config-Defaults rückwärts kompatibel halten: neue Felder brauchen einen Default, der bestehende Nutzer nicht bricht.
- README/`docs/` bei beobachtbarem Verhalten mitziehen (neue Commands, geänderte Grenzwerte).

## Bekannte Kontexte (nicht als Finding melden)

- Review-Workflow: dieses Repo ist öffentlich und damit sweep-only. Es gibt hier absichtlich keine Review-Workflow-Datei; Logik + `pr_number`-Vertrag liegen zentral in `pungggi/ai-review`.
- `web-tree-sitter` wird per nativem `createRequire` geladen (jiti- und vitest-parität) mit kombiniertem Hardening gegen ZWEI beobachtete Poison-Formen: (a) `{}` wenn die UMD-Guard in einem nicht-CJS-Kontext nie feuert, (b) der Emscripten-Module (`HEAP8|…`) den `init()` in `module.exports` zurück schreibt und den require-cache mutiert. `getParser()` = globaler Stash (`Symbol.for("pce.web-tree-sitter.Parser")`, prüft ZUERST, überlebt re-eval) + `unwrapParser` (`.init`/`.default`/`.Parser`, stashed gefundene Klassen) + einmaliger Cache-Drop-Retry + Fingerprint-Diagnose + Negative-Result-Cache (`cachedParserError`, verhindert Re-Require+Throw pro Watcher-Tick) — bewusster Hardening-Fix, kein Duplikat.
- `eslint-disable @typescript-eslint/no-explicit-any` bei tree-sitter-Interop ist gesetzt, weil die WASM-Grammatik-API ungetypt ist.
- Manifest-Checkpoints werden während Migration/Store-Reset unterdrückt (Review-Fix PR #21) — Absicht, kein vergessener Save.
- Der automatische Index-Lauf hat eine Dateibudget-Grenze (`indexer.max_auto_files`); manuelle `/context-index` umgeht sie bewusst.
- `realpathSync.native` im Watcher ist Windows-8.3-Hardening (sonst libuv-Absturz) — nicht refactorbar.
- `expand_chunk`, `related_context`, `index_status` und `reindex` sind absichtlich `exposure: "codemode"` (Prompt-Kosten): registriert und aus Codemode-Skripten aufrufbar, aber nicht deklariert. Dass der Overflow-Hinweis von `context_search` die Skript-Form (`tools.expand_chunk(...)`) druckt, ist Absicht. Die ausführliche Such-Guidance liegt im Skill `skills/context-search/SKILL.md`; Budgets prüft `tests/prompt-cost.test.ts`.
- Dashboard ist read-only und nur an 127.0.0.1 gebunden (Host-Header-Guard gegen DNS-Rebinding) — kein fehlendes Auth-Feature.
- `parserInitPromise`/`languageCache`/`cachedParserError` setzen abgelehnte bzw. fehlgeschlagene Ergebnisse zurück bzw. caching bewusst (Self-Heal, kein Toast-Spam) — Absicht, kein Race.
- Kein `pi`/`web-tree-sitter`-Version-Bump im PR-Window erwarten: Loader-Kontext-Fixes sind Teil des Stubs-Themas.
- Watcher (issue #60): `change`-Events auf Verzeichnissen werden nur unter Windows gefiltert (`isDirectoryChange`). Grund: `readdir` aktualisiert unter NTFS die Last-Access-Zeit, der eigene Index-Lauf triggerte sich damit selbst. Auf anderen Plattformen behält das Event seine Bedeutung (ein verpasstes Event ist der einzig irreparable Fehler) — kein fehlender Cross-Platform-Filter. `isDirectoryChange` macht pro `change`-Event ein `statSync` (gemessen: etwa 13–15 µs, 10.000 Events also rund 130–150 ms, verteilt über die Event-Zustellung). Bewusst kein Verzeichnis-Cache: Ein veralteter Eintrag könnte ein echtes `change`-Event verwerfen, sobald ein Pfad vom Verzeichnis zur Datei wird.
- `extension.ts`: Der In-Flight-Zustand ist `{ engine, token }`. Ein Index-Lauf überlebt seine Session (`session_shutdown` wartet nicht), deshalb fragen alle Prüfungen gezielt beim LIVE-Engine an (`isIndexing`); das Token verhindert, dass ein früherer Lauf den Nachfolger freigibt. Absicht, kein doppelter Zustand.
- `/context-index --reset` cleart den Startup-Kick VOR der In-Flight-Absage: Die Absage gab vorher zurück und ließ den Timer den soeben gelöschten Index neu aufbauen (issue #60). Die Reihenfolge ist Absicht.
- `kickWatcherIndex` hat genau zwei Aufrufer (`onChange` und `drainWatcherKick`), beide übergeben immer den LIVE-Engine. Der Check `engine !== eng` oben ist daher nur defensiv. Ein Watcher-Event, das während eines Laufs einer stillgelegten Session eintrifft, geht nicht verloren: `isIndexing` fragt den Live-Engine an, der Lauf gehört dem alten, also startet der neue sofort (vorher wartete er auf den alten).
- Zwei Läufe derselben Engine können nur entstehen, wenn ein Watcher-Lauf läuft und danach der Startup-Kick feuert. Das war vor PR #61 genauso: `kickBackgroundIndex` prüfte das alte `indexInFlight` nie. Der Pipeline-Lock serialisiert beide Läufe (`withPipelineLock` bzw. die Offload-Queue), und das Token hält den In-Flight-Record korrekt. Kein offener Punkt.
- `tests/reset-in-flight.test.ts`: Der Ollama-Stub hält die erste Content-Embedding-Anfrage absichtlich an und beantwortet sie nach `release()` mit 503 — der Lauf soll scheitern und nicht auf einem stillgelegten Engine fertig werden. `index.lock` im Storage ist das beobachtbare „Lauf läuft“-Signal. `PCE_INDEX_WORKER=0` stellt den In-Thread-Pfad deterministisch ein.
- `tests/watcher.test.ts`: `Object.defineProperty(process, "platform", …)` pinnt die Plattform für den Filter-Test und stellt sie im `finally` wieder her — kein versehentliches globales Leaken.
- `scripts/smoke-loader.mjs`: `reportIndexThread()` importiert `src/indexer/offload.ts` zusätzlich per jiti, um die gewählte Thread-Variante zu loggen — reine Diagnose, ein Fehlschlag dort lässt den Smoke nicht scheitern.
- `ci.yml`: Das explizite `npm run build` vor `smoke:loader` ist Absicht (der Smoke soll den Worker-Thread testen, den npm-Installationen haben); es ist nicht redundant zu `npm test`.
