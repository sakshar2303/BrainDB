# BrainDB OSS Cleanup Log

## Runde 1 — 2026-04-08 ~13:00

### Sprint 1: Ent-Bexlab-isierung (DONE)
- 30+ Hardcoded Referenzen entfernt (Bexlab, BeckSec, Felix, IPs)
- 9 Legacy-Agent-Dateien nach src/agents/legacy/ verschoben
- AGPL-3.0 LICENSE erstellt
- CONTRIBUTING.md erstellt
- README.md komplett neu (GitHub-ready)
- .env.example mit allen Vars
- docker-compose.yml generisch
- .gitignore erweitert
- SECURITY: Hardcoded Mistral API Key in test-neuronen.ts entfernt!

### Codestral Code-Review Findings:
1. SQL Injection Risiko in relevance_score Funktionen (Date-Parsing)
2. Keine Auth auf MCP-Client HTTP-Calls
3. Fehlende Input-Validierung in api() Funktion
4. Type Safety Mangel bei memType (string statt enum)
5. Generisches Error Handling ohne Kontext

### Mistral Architektur-Kritik:
- Score: **6/10**
- api.ts Monolith = größte Schwäche → wird aufgeteilt (Sprint 2, läuft)
- SQLite OK für 4300 Memories, aber Knowledge Graph braucht bessere Queries
- MCP-als-HTTP-Proxy = "Hack mit Potenzial"
- Fehlend: AuthN/Z, OpenTelemetry, Multi-Tenancy, LLM-Adapter-Pattern
- Custom relevance_score Funktionen sind clever aber undokumentiert

### Laufend:
- [x] api.ts Modularisierung (DONE - siehe Sprint 2)
- [ ] Codestral Findings fixen
- [ ] Verbleibende Referenzen prüfen

---

## Runde 1 — Sprint 2: api.ts Route-Split (DONE)

**Date:** 2026-04-07

### Task
Split monolithic `src/api.ts` (4846 lines) into focused route modules.

### Before
- `src/api.ts`: 4846 lines, single monolithic file with all endpoints, helpers, and startup logic

### After
- `src/api.ts`: 340 lines — middleware, auth, rate limiting, error handler, route mounting, startup/cron scheduling
- `src/routes/shared.ts`: 575 lines — shared helpers, constants, types, entity extraction, embedding helpers, Matrix notifications
- `src/routes/memory.ts`: 759 lines — CRUD (remember, recall, forget, decide, context, smart-context, learn, validate, etc.)
- `src/routes/search.ts`: 255 lines — semantic search, hybrid search (FTS5 + embeddings + RRF), embedding management
- `src/routes/agents.ts`: 211 lines — agent registry, heartbeats, claims, inbox, handovers
- `src/routes/graph.ts`: 765 lines — knowledge graph, entities, relations, contradictions, dedup, webhooks
- `src/routes/orchestrator.ts`: 899 lines — task queue, code reviews, coordinator, prompt builder, compact, ask, routing, auto-validation
- `src/routes/system.ts`: 448 lines — health, stats, widget, backup/restore, GPU WoL, capabilities
- `src/routes/inception.ts`: 300 lines — dream (memory consolidation), decay, inception knowledge

### Verification
- `bunx tsc --noEmit`: 0 errors in route files (pre-existing errors in benchmark/test/mcp-client files unchanged)
- All 110 endpoints preserved at the same URLs
- No path changes — all routes mounted at `/` on the main app
- Shared state (db, stmts, helpers) accessible via `src/routes/shared.ts`
- `runDream`, `checkCoordinatorTimeouts`, `runAutoValidation` exported for startup scheduling

### Architecture
```
src/api.ts                  <- Middleware + mount + startup scheduling
src/routes/shared.ts        <- Shared helpers, db, stmts, constants
src/routes/memory.ts        <- /recall, /remember, /forget, /decide, /context, /smart-context, ...
src/routes/search.ts        <- /semantic-search, /hybrid-search, /embeddings/*
src/routes/agents.ts        <- /claim, /agents, /agent/heartbeat, /inbox, /handover, /handovers
src/routes/graph.ts         <- /graph/*, /entities/*, /contradictions/*, /link, /webhook/*
src/routes/orchestrator.ts  <- /tasks/*, /api/review/*, /api/context/*, /coordinate/*, /compact, /ask, /route, /prompt-build, /validate/*
src/routes/system.ts        <- /health, /stats, /widget, /backup, /restore, /backups, /gpu/*, /capabilities, /stale
src/routes/inception.ts     <- /decay, /decay/signals, /dream/*, /inception/*
```

---

## Runde 2 — 2026-04-08 ~16:00 (Cron Loop)

### Verbleibende Referenzen geprüft
- Aktive Source-Dateien: **SAUBER** — keine Bexlab/BeckSec/Felix/IP Referenzen mehr
- Nur in `src/agents/legacy/` (archiviert, nicht kompiliert) sind noch Referenzen — OK

### ARCHITECTURE.md erstellt
- Vollständige Architektur-Dokumentation mit 6 Mermaid-Diagrammen
- Route-Module Übersicht, Data Model (ER-Diagramm), Search Architecture, Agent Coordination Sequence, Nightly Pipeline, MCP Integration
- Technology Choices + Security Model dokumentiert

### Nächste Runde: Security Review (Codestral Findings fixen)

---

## Sprint 3 — 2026-04-08: Reference Scan + Security Fixes

### Teil 1: Verbleibende Referenzen

**Ergebnis: Aktive Source-Dateien SAUBER.**

Vollständiger Scan aller `.ts`-Dateien in `src/` nach:
- Hardcoded IPs (192.168.x.x, 10.x.x.x) — **keine gefunden**
- BeckSec/Bexlab/becksecure — nur in `src/agents/legacy/` (archiviert, nicht kompiliert)
- Felix/bexi — nur in `src/agents/legacy/scribe-agent.ts` (archiviert)
- Hardcoded API Keys/Tokens — **keine gefunden**
- /mnt/user/ oder Unraid-Pfade — **keine gefunden**
- /workspace/bexlabsetup/ — **keine gefunden**

Legacy-Agenten in `src/agents/legacy/` sind bewusst archiviert und enthalten Referenzen als Beispiel-Code. Diese werden nicht kompiliert und sind als Legacy markiert.

### Teil 2: Security Fixes (5 Codestral Findings)

#### Fix 1: SQL Injection Risiko in relevance_score (Date-Parsing)
**File:** `src/db.ts`
- Neue `safeParseDateMs()` Funktion: validiert ISO-8601 Format per Regex bevor `new Date()` aufgerufen wird
- Gibt `Date.now()` als sicheren Fallback bei ungültigem Input zurück
- Angewendet in: `relevance_score`, `relevance_score_v2`, `relevance_score_v3`, `freshness_score`
- Auch in `src/routes/shared.ts` `computeRecallMeta()` — ersetzt 3x unsichere Date-Konstruktoren

#### Fix 2: Auth auf MCP-Client HTTP-Calls
**File:** `src/mcp-client.ts`
- `BRAINDB_API_TOKEN` ENV-Variable vorbereitet
- Bearer Token wird automatisch als `Authorization` Header gesendet wenn gesetzt
- TODO-Kommentar dokumentiert die Kopplung mit `BRAINDB_API_KEY` im API-Server
- 30s Timeout via `AbortSignal.timeout()` hinzugefügt

#### Fix 3: Input-Validierung in api() Funktion
**File:** `src/mcp-client.ts`
- Path-Validierung: muss mit `/` starten, darf kein `..` enthalten
- Body-Validierung: muss Object sein, max 1MB Größe
- Network-Error: klarer Error mit URL-Kontext statt generischem fetch-Fehler
- HTTP-Error: Method + Path + Status + Body-Preview (max 500 chars) im Error

#### Fix 4: Type Safety für memType
**File:** `src/db.ts`, `src/routes/shared.ts`
- `MemoryType` Union Type erstellt: `"credential" | "service" | "project" | ...`
- `MEMORY_TYPES` readonly Array als Single Source of Truth
- `isValidMemoryType()` Type Guard Funktion
- `VALID_TYPES` in shared.ts delegiert jetzt an `MEMORY_TYPES`
- `/remember` Endpoint nutzt `isValidMemoryType()` mit verbesserter Fehlermeldung

#### Fix 5: Error Handling mit Kontext
**Files:** `src/api.ts`, `src/routes/memory.ts`, `src/routes/search.ts`, `src/routes/shared.ts`
- Global Error Handler: gibt jetzt `method`, `path`, `timestamp` zurück; Stack-Trace nur in nicht-Production
- 8 leere `catch {}` Blöcke durch kontextreiche `console.warn()` ersetzt:
  - `[recall]` FTS-Fallback Logging
  - `[hybrid-search]` FTS, Semantic, Handover Fehler mit Komponentenname
  - `[semantic-search]` Batch-Embedding Fehler mit Batch-Offset
  - `[contradictions]` FTS-Keyword-Check Fehler
- `mcp-client.ts` api() Fehler enthalten jetzt Method, Path, Status

### TypeScript Compilation
- `bunx tsc --noEmit`: 0 neue Fehler (pre-existing Fehler in benchmark/test-Dateien bleiben)
- Alle Route-Module + db.ts + mcp-client.ts kompilieren sauber

---
