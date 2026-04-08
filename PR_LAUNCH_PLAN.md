# BrainDB — PR Launch Plan

> Vollautomatische PR-Pipeline. KI-generiert, KI-ausgefuehrt.
> Budget: 0 EUR | Ziel: 200-500 Stars in 30 Tagen

---

## Phase 1: Tag 0 — Launch (automatisiert)

### 1.1 GitHub Release erstellen
```bash
./scripts/pr-launch.sh release
```
- Generiert Release Notes aus git log
- Erstellt GitHub Release v1.0.0

### 1.2 GitHub Topics setzen
```bash
./scripts/pr-launch.sh topics
```
Topics: `ai-memory`, `mcp-server`, `claude-code`, `sqlite`, `agent-orchestration`, `knowledge-graph`, `local-first`, `typescript`, `bun`, `self-hosted`

### 1.3 Awesome-List PRs erstellen
```bash
./scripts/pr-launch.sh awesome
```
Ziel-Listen:
- [awesome-mcp-servers](https://github.com/punkpeye/awesome-mcp-servers) — 3k+ Stars
- [awesome-selfhosted](https://github.com/awesome-selfhosted/awesome-selfhosted) — 200k+ Stars
- [awesome-ai-tools](https://github.com/mahseema/awesome-ai-tools)

### 1.4 GitHub Discussion starten
```bash
./scripts/pr-launch.sh discussion
```

---

## Phase 2: Tag 1-3 — Community Posts (Copy-Paste fuer Felix)

### 2.1 Hacker News (manuell — kein API)
**URL:** https://news.ycombinator.com/submit
**Titel:** `Show HN: BrainDB – Local-first AI memory that validates facts while you sleep`
**URL:** `https://github.com/beckfexx/BrainDB`
**Timing:** Dienstag oder Mittwoch, 18:00 CET (12:00 PT)

### 2.2 Reddit Posts (manuell oder PRAW)

**r/selfhosted** (600k Members):
```
Title: BrainDB – Self-hosted AI memory with SQLite, nightly fact-checking, and multi-agent coordination

I built BrainDB as a personal project to solve a problem: AI agents forget everything between sessions, and existing memory tools either need cloud services or lack real knowledge management.

BrainDB is different:
- Runs entirely local (SQLite + FTS5, no vector DB needed)
- Hybrid search (full-text + embeddings in one query)
- "Inception": validates stored facts against web sources overnight
- "autoDream": consolidates and deduplicates knowledge while you sleep
- Multi-agent coordination with claims, handovers, and heartbeats
- 51 MCP tools for Claude Code / Cursor
- 110 REST API endpoints
- AGPL-3.0, TypeScript, Bun

I've been running it with 4,300+ memories in production for months. Happy to answer any questions.

GitHub: https://github.com/beckfexx/BrainDB
```

**r/LocalLLaMA** (250k Members):
```
Title: BrainDB: Local-first AI memory system with Ollama integration, hybrid search, and self-learning

Built this to give my local LLMs persistent memory. Uses SQLite+FTS5 for hybrid search (keyword + embedding), supports Ollama for local embeddings, and has a nightly pipeline that validates facts via SearXNG.

Key features for local LLM users:
- Works with any Ollama model for embeddings
- No cloud dependency
- Multi-agent support (coordinate multiple LLM agents)
- Knowledge graph with contradiction detection
- 51 MCP tools (works with Claude Code, Cursor)

AGPL-3.0 | TypeScript + Bun | Docker ready

https://github.com/beckfexx/BrainDB
```

**r/ClaudeAI** (100k Members):
```
Title: I built a persistent memory system for Claude Code with 51 MCP tools, self-learning, and multi-agent coordination

After months of using Claude Code with MEMORY.md files, I built something better: BrainDB gives Claude a real database-backed memory with hybrid search, contradiction detection, and a nightly pipeline that fact-checks stored knowledge.

51 MCP tools including: recall, remember, hybrid-search, smart-context, inception (fact-validation), dream (consolidation), handovers, claims, knowledge graph queries.

Running with 4,300+ memories. The "Inception" feature is my favorite — it validates memories against web sources overnight using SearXNG and flags contradictions.

AGPL-3.0 | GitHub: https://github.com/beckfexx/BrainDB
```

### 2.3 X/Twitter (manuell — API kostet)
```
Thread:

1/ I built BrainDB — an AI memory system that fact-checks itself while you sleep.

Local-first. SQLite. No cloud. 51 MCP tools for @ClaudeCode.

Here's what makes it different from every other "AI memory" tool: 🧵

2/ Most AI memory tools are glorified vector DBs. BrainDB has:
- Hybrid search (FTS5 + embeddings in ONE query)
- Contradiction detection across 4,300+ memories
- Knowledge graph with entity extraction
- Multi-agent coordination (claims, handovers)

3/ The killer feature: "Inception"
Every night, BrainDB picks high-importance memories, generates search queries, searches the web via SearXNG, and fact-checks them with an LLM.
It found 26 outdated facts in the last run alone.

4/ "autoDream" consolidation:
While you sleep, BrainDB merges duplicates, archives stale memories, and adjusts importance scores.
Like defragmenting your AI's brain.

5/ 110 REST endpoints. 51 MCP tools. AGPL-3.0.
Built with Bun + TypeScript + SQLite. Runs in Docker.

No VC funding. No cloud. Just a solo dev who wanted AI agents to actually remember things.

GitHub: https://github.com/beckfexx/BrainDB
```

---

## Phase 3: Tag 4-14 — Content (KI-generiert)

### 3.1 Dev.to Blog Post
**Titel:** "How I Replaced Vector DBs with SQLite+FTS5 for AI Memory (and added self-learning)"
- KI generiert aus ARCHITECTURE.md + README
- Veroeffentlichung via Dev.to API (DEVTO_KEY noetig)

### 3.2 GitHub Discussions (woechentlich)
- Woche 1: "What memory features would you want for your AI agents?"
- Woche 2: "Inception vs. manual fact-checking: benchmarks"
- Woche 3: "How do you handle multi-agent coordination?"

---

## Phase 4: Laufend — Monitoring (automatisiert)

### Daily Stats (Cron)
```bash
./scripts/pr-monitor.sh
```
- Stars, Forks, Clones, Traffic, Top Referrers
- Output nach `/workspace/braindb-oss/stats/daily.csv`
- BrainDB Memory Update bei Meilensteinen (100 Stars, etc.)

### Auto-Reply auf Issues
- Willkommensnachricht bei neuem Issue
- Label-Vorschlaege basierend auf Titel

---

## Automatisierbar vs. Manuell

| Aktion | Auto? | Tool |
|--------|-------|------|
| GitHub Release | Ja | gh CLI |
| GitHub Topics | Ja | gh API |
| Awesome-List PRs | Ja | gh CLI (fork, branch, edit, PR) |
| GitHub Discussions | Ja | gh API |
| Dev.to Blog | Ja | Dev.to API |
| Star/Fork Monitoring | Ja | gh API + Cron |
| Issue Auto-Reply | Ja | gh CLI |
| **Hacker News Post** | **Nein** | Felix manuell (kein API) |
| **Reddit Posts** | **Nein** | Felix manuell (Spam-Filter) |
| **X/Twitter** | **Nein** | Felix manuell (API = 100$/Mo) |

---

## Risiken

| Risiko | Mitigation |
|--------|-----------|
| HN Downvotes | Technisch bleiben, kein Hype. "Show HN" Format. |
| Reddit Spam-Filter | Persoenlicher Ton, Karma aufbauen, nicht crossposten |
| Keine Reaktion | Woche 2: Follow-up Posts mit konkreten Benchmarks |
| BU-Probleme | Kein Firmenname, kein Kommerz, rein "personal project" |
| Copycats | AGPL-3.0 schuetzt vor Closed-Source-Forks |

---

## Metriken-Ziele (30 Tage)

| Metrik | Ziel |
|--------|------|
| GitHub Stars | 200-500 |
| Forks | 20-50 |
| HN Points | 50+ |
| Reddit Upvotes | 100+ total |
| Issues/PRs extern | 5-10 |
| Dev.to Views | 2k+ |

---

*Konzept: Mistral (Strategie) + Codestral (Implementierung) + Claude Code (Ausfuehrung)*
*Stand: 08.04.2026*
