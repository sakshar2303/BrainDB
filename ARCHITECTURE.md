# BrainDB Architecture

## Overview

BrainDB is a local-first AI memory system built on SQLite. It provides persistent knowledge storage, hybrid search, multi-agent coordination, and automated knowledge maintenance — all through a single REST API and MCP server.

## System Architecture

```mermaid
graph TB
    subgraph Clients
        CC[Claude Code]
        CU[Cursor / IDE]
        BR[Brain Dashboard]
        WH[Webhooks<br/>Git · Grafana]
    end

    subgraph "MCP Layer"
        MCP["MCP Server<br/>(mcp-client.ts)<br/>stdio transport"]
    end

    subgraph "BrainDB Container"
        API["Hono REST API<br/>(api.ts)<br/>Auth · Rate Limit · CORS"]

        subgraph "Route Modules"
            MEM[memory.ts]
            SEA[search.ts]
            AGT[agents.ts]
            GRA[graph.ts]
            ORC[orchestrator.ts]
            SYS[system.ts]
            INC[inception.ts]
        end

        SHR[shared.ts<br/>DB · Helpers · Constants]
    end

    subgraph "Storage"
        DB["SQLite + FTS5<br/>(better-sqlite3)<br/>WAL mode · ACID"]
    end

    subgraph "External LLMs"
        OL[Ollama<br/>Local LLM]
        MI[Mistral API<br/>Cloud]
    end

    CC -->|stdio| MCP
    CU -->|stdio| MCP
    MCP -->|HTTP| API
    BR -->|HTTP| API
    WH -->|HTTP| API

    API --> MEM
    API --> SEA
    API --> AGT
    API --> GRA
    API --> ORC
    API --> SYS
    API --> INC

    SHR -.-> MEM
    SHR -.-> SEA
    SHR -.-> AGT
    SHR -.-> GRA
    SHR -.-> ORC
    SHR -.-> SYS
    SHR -.-> INC

    MEM --> DB
    SEA --> DB
    AGT --> DB
    GRA --> DB
    ORC --> DB
    SYS --> DB
    INC --> DB

    SEA -->|embeddings| OL
    INC -->|fact-check| OL
    INC -->|fact-check| MI
    GRA -->|verify| MI
    ORC -->|RAG /ask| MI
    ORC -->|RAG /ask| OL
```

## Request Flow

```mermaid
sequenceDiagram
    participant C as Client
    participant M as MCP Server
    participant A as Hono API
    participant MW as Middleware
    participant R as Route Module
    participant DB as SQLite

    C->>M: MCP Tool Call (stdio)
    M->>A: HTTP Request
    A->>MW: CORS Check
    MW->>MW: Bearer Token Auth
    MW->>MW: Rate Limit (1200 req/min)
    MW->>R: Route Dispatch
    R->>DB: Prepared Statement
    DB-->>R: Result
    R->>R: Post-processing<br/>(entity extract, contradiction check)
    R-->>A: JSON Response
    A-->>M: HTTP Response
    M-->>C: MCP Result

    Note over C,DB: REST clients skip the MCP layer<br/>and call the API directly
```

## 3-Layer Memory Architecture

BrainDB organizes knowledge in three layers, from compact summaries to full raw content:

```mermaid
graph TB
    subgraph "Layer 1 — Index"
        IDX["memories_index<br/>━━━━━━━━━━━━━━━━━━━━<br/>One-liner summaries<br/>Type + importance + tags<br/>Last accessed timestamp<br/>Compact: ~100 bytes/entry"]
    end

    subgraph "Layer 2 — Topics (Main Table)"
        MEM["memories<br/>━━━━━━━━━━━━━━━━━━━━<br/>Full structured content<br/>FTS5 indexed<br/>Embeddings (384-dim)<br/>Confidence + freshness<br/>Supersession chains<br/>Contradiction flags"]
    end

    subgraph "Layer 3 — Raw"
        RAW["memories_raw<br/>━━━━━━━━━━━━━━━━━━━━<br/>Original unprocessed text<br/>Metadata JSON<br/>Full-text search (FTS5)<br/>Deep search capability"]
    end

    IDX -->|"drill down"| MEM
    MEM -->|"drill down"| RAW

    SC["/smart-context"] -->|"reads"| IDX
    RC["/recall"] -->|"reads"| MEM
    DS["/deep-search"] -->|"reads"| RAW
    CO["/compact"] -->|"reads"| MEM
```

**Layer 1 — Index** is used by `/smart-context` to load session context cheaply. It contains one-liner summaries, importance scores, and type labels — enough to decide what to drill into.

**Layer 2 — Topics** is the main `memories` table. Full structured content with FTS5 search, embedding vectors, confidence scores, and temporal validity. This is what `/recall`, `/hybrid-search`, and `/compact` operate on.

**Layer 3 — Raw** stores the original unprocessed text that was ingested. Used by `/deep-search` when keyword search over processed content misses something. Preserves metadata and source information.

## Route Modules

```mermaid
graph LR
    API[api.ts<br/>Middleware + Auth]
    API --> MEM[memory.ts<br/>CRUD, Recall, Context]
    API --> SEA[search.ts<br/>Hybrid Search, Embeddings]
    API --> AGT[agents.ts<br/>Registry, Heartbeats, Claims]
    API --> GRA[graph.ts<br/>Knowledge Graph, Entities]
    API --> ORC[orchestrator.ts<br/>Task Queue, Reviews]
    API --> SYS[system.ts<br/>Health, Stats, Backup]
    API --> INC[inception.ts<br/>Dream, Decay, Validation]
    SHR[shared.ts<br/>DB, Helpers, Constants] -.-> MEM
    SHR -.-> SEA
    SHR -.-> AGT
    SHR -.-> GRA
    SHR -.-> ORC
    SHR -.-> SYS
    SHR -.-> INC
```

| Module | Endpoints | Responsibility |
|--------|-----------|----------------|
| `api.ts` | — | Middleware, auth, rate limiting, route mounting, startup scheduling (dream, inception, backup, WAL checkpoint) |
| `shared.ts` | — | DB connection, prepared statements, helpers (FTS sanitize, cosine similarity, embedding cache, contradiction detection, entity extraction), constants, types |
| `memory.ts` | ~25 | Remember, recall, forget, decide, context, smart-context, learn, validate, export, invalidate, confirm, history, deep-search, index |
| `search.ts` | ~8 | Semantic search, hybrid search (FTS5 + embeddings + RRF), embedding reindex, embedding stats |
| `agents.ts` | ~10 | Agent registry, heartbeats, claims, inbox/signals, handovers (create, list, accept) |
| `graph.ts` | ~20 | Knowledge graph (entity-level + memory-level), entity CRUD, entity extraction, contradictions (detect, verify, resolve, dismiss), webhooks |
| `orchestrator.ts` | ~25 | Task queue, code reviews, coordinator (multi-step pipelines), prompt builder, smart routing, compact (context budget), ask (RAG), auto-validation |
| `system.ts` | ~15 | Health, stats, widget, stale detection, backup/restore, GPU wake-on-LAN, capabilities |
| `inception.ts` | ~7 | Dream consolidation (dedup, stale archival, importance adjustment), decay scoring, signal decay, inception knowledge validation |

## Memory Lifecycle

```mermaid
flowchart TD
    IN[Ingest] -->|"POST /remember"| DEDUP{Title+Type<br/>exists?}
    DEDUP -->|No| CREATE[Create Memory]
    DEDUP -->|Yes, same content| UPDATE[Update in-place]
    DEDUP -->|Yes, different| SUPERSEDE[Supersede old version]

    CREATE --> CONTRA[Contradiction Check<br/>5 strategies]
    UPDATE --> CONTRA
    SUPERSEDE --> CONTRA

    CONTRA --> ENTITY[Entity Extraction<br/>Pattern-based NER]
    ENTITY --> INDEX[Index Layer Update<br/>One-liner + type]
    INDEX --> LIVE[Memory is LIVE]

    LIVE -->|"GET /recall"| ACCESS[Access Tracked<br/>count + log]
    LIVE -->|"POST /hybrid-search"| ACCESS

    LIVE -->|"Every 6h"| DREAM["autoDream<br/>━━━━━━━━━━━━━━<br/>Merge duplicates<br/>Archive stale (30d, <3 access)<br/>Boost undervalued"]

    LIVE -->|"POST /decay"| DECAY["Decay Check<br/>━━━━━━━━━━━━━━<br/>Age > N days?<br/>Access count < M?<br/>→ Archive"]

    LIVE -->|"POST /invalidate"| INVALID[Set valid_to<br/>Link successor]
    LIVE -->|"POST /confirm"| REFRESH[Refresh confidence<br/>to 1.0]

    DREAM --> ARCHIVED[Archived<br/>expires_at set]
    DECAY --> ARCHIVED
    INVALID --> ARCHIVED

    LIVE -->|"Nightly 02:30"| INCEPTION["Inception<br/>━━━━━━━━━━━━━━<br/>Select high-importance<br/>Generate search queries<br/>Web search (SearXNG)<br/>Fact-check (LLM)<br/>Store findings"]
```

## Agent Coordination

```mermaid
sequenceDiagram
    participant A as Agent
    participant B as BrainDB API
    participant DB as SQLite

    Note over A,DB: Session Start
    A->>B: POST /agent/heartbeat
    B->>DB: Upsert agent (active)

    A->>B: GET /handovers?agent=X
    B-->>A: Open handovers from previous sessions

    A->>B: GET /smart-context?cwd=...
    B-->>A: Index-layer context (project, feedback, issues)

    Note over A,DB: During Work
    A->>B: POST /claim {scope, owner}
    B->>DB: Check existing claims
    alt Scope free
        B->>DB: Create claim (TTL: 30min)
        B-->>A: 200 OK (claimed)
    else Scope claimed by other
        B-->>A: 409 Conflict
    end

    A->>B: POST /remember {type, title, content}
    B->>DB: Dedup + store + contradiction check
    B-->>A: 200 {id, contradictions?}

    Note over A,DB: Coordination (Multi-Agent)
    A->>B: GET /inbox?agent=X
    B-->>A: Signals addressed to agent

    A->>B: POST /coordinate {task, pipeline}
    B->>DB: Create task with step pipeline
    B-->>A: {task_id, status}

    A->>B: POST /coordinate/:id/step {content}
    B->>DB: Advance pipeline
    B-->>A: {next_step} or {completed}

    Note over A,DB: Session End
    A->>B: POST /handover {summary, next_steps}
    B->>DB: Store handover
    A->>B: DELETE /claim {owner}
    B->>DB: Release all claims
```

## Search Architecture

BrainDB uses a 3-layer search strategy:

```mermaid
flowchart TD
    Q[Query] --> FTS[FTS5 Keyword Search<br/>BM25 ranking]
    Q --> SEM[Semantic Search<br/>Embedding similarity]
    Q --> HO[Handover Search<br/>Recent handovers]

    FTS --> RRF[Reciprocal Rank Fusion<br/>1/k+rank]
    SEM --> RRF
    HO --> RRF

    RRF --> BOOST[Type-aware Boost<br/>decision: +0.3<br/>project: +0.1<br/>issue: -0.1]
    BOOST --> FILTER[Superseded Filter<br/>Remove replaced memories]
    FILTER --> RESULT[Ranked Results]
```

### Relevance Scoring (v3)

Custom SQLite function combining:
- **Importance weight** (40%): Memory importance 1-5, normalized
- **Recency** (30%): Exponential decay over 30 days
- **Access frequency** (20%): Log-normalized access count
- **Type boost** (10%): Decisions get +0.3, issues get -0.1
- **Superseded penalty**: Replaced memories return score 0

### Freshness Decay

Type-dependent half-life for confidence scoring:
- Credentials: 90 days
- Feedback: 365 days
- Issues: 14 days
- Notes: 7 days

## Data Model

```mermaid
erDiagram
    MEMORIES {
        text id PK
        text type "credential|project|feedback|lesson|..."
        text title
        text content
        text tags "JSON array"
        int importance "1-5"
        int access_count
        real confidence "0.0-1.0"
        text valid_from
        text valid_to
        text superseded_by FK
        text validation_status "unchecked|valid|outdated|incorrect"
        text dream_status "pending|processed|archived|needs_review"
        blob embedding "384-dim vector"
    }

    MEMORIES_INDEX {
        text memory_id FK
        text title
        text type
        int importance
        text one_liner
        text tags
        text last_accessed
    }

    MEMORIES_RAW {
        text memory_id FK
        text raw_content
        text metadata "JSON"
    }

    ENTITIES {
        text id PK
        text name
        text type "person|service|project|technology|..."
        text aliases "JSON array"
        text profile "JSON"
        int mention_count
    }

    ENTITY_MENTIONS {
        text entity_id FK
        text memory_id FK
        text context
    }

    ENTITY_RELATIONS {
        text source_entity_id FK
        text target_entity_id FK
        text relation_type "uses|manages|deployed_on|..."
        int weight
    }

    AGENTS {
        text agent_id PK
        text agent_type
        text status "active|inactive"
        text last_seen
        text current_task
    }

    HANDOVERS {
        text id PK
        text from_agent
        text to_agent
        text project
        text summary
        text next_steps "JSON array"
        text blockers "JSON array"
        text status "open|accepted|expired"
    }

    CLAIMS {
        text id PK
        text owner
        text scope
        text scope_type "file|dir|project"
        text expires_at
    }

    CONTRADICTIONS {
        text id PK
        text memory_a_id FK
        text memory_b_id FK
        text type "port_conflict|content_conflict|..."
        text severity "low|medium|high"
        text status "open|resolved|dismissed"
        text winner_id FK
    }

    MEMORIES ||--o{ MEMORIES_INDEX : "indexed as"
    MEMORIES ||--o{ MEMORIES_RAW : "raw content"
    MEMORIES ||--o{ ENTITY_MENTIONS : "mentions"
    ENTITIES ||--o{ ENTITY_MENTIONS : "mentioned in"
    ENTITIES ||--o{ ENTITY_RELATIONS : "source/target"
    MEMORIES ||--o{ CONTRADICTIONS : "conflicts"
    MEMORIES ||--o{ MEMORIES : "supersedes"
    AGENTS ||--o{ CLAIMS : "owns"
    AGENTS ||--o{ HANDOVERS : "creates"
```

## Nightly Pipeline

```mermaid
flowchart LR
    subgraph "01:50 — GPU Pre-Flight"
        G1[Wake GPU-PC<br/>via WoL] --> G2[Wait for Ollama<br/>max 180s]
    end

    subgraph "02:30 — Inception"
        I1[Select high-importance<br/>memories] --> I2[Generate search<br/>queries]
        I2 --> I3[Search web<br/>via SearXNG]
        I3 --> I4[Fact-check via<br/>LLM]
        I4 --> I5[Store findings +<br/>contradictions]
    end

    subgraph "Every 6h — autoDream"
        D1[Find duplicate<br/>title+type groups] --> D2[Merge if >60%<br/>word overlap]
        D2 --> D3[Archive stale<br/>30d old, <3 access]
        D3 --> D4[Boost undervalued<br/>imp<=2 but access>=10]
    end

    subgraph "03:00 — Backup"
        B1[SQLite backup<br/>with 7-day rotation]
    end

    subgraph "Every 12h — Validation"
        V1[HEAD-check URLs<br/>in memories] --> V2[Mark outdated<br/>if 404/410]
    end
```

## MCP Integration

The MCP server (`mcp-client.ts`) is a thin HTTP proxy that translates MCP tool calls to REST API calls:

```
MCP Tool Call --> HTTP Request --> BrainDB API --> SQLite --> Response --> MCP Result
```

This architecture means:
- MCP clients and REST clients share the same data
- No duplicate logic between MCP and REST
- Easy to add new tools (just map to existing endpoints)
- BrainDB can run without MCP (pure REST mode)

## Technology Choices

| Choice | Why |
|--------|-----|
| **SQLite** | Zero-ops, single file, ACID, FTS5 built-in. Perfect for <100k memories. |
| **FTS5** | Sub-millisecond full-text search with BM25. No external search engine needed. |
| **better-sqlite3** | Synchronous API = simpler code, custom SQL functions, WAL mode. |
| **Hono** | Lightweight, fast, TypeScript-native web framework. |
| **Bun** | Fast runtime, native TypeScript, built-in test runner. |
| **WAL mode** | Concurrent reads during writes. Essential for multi-agent access. |

## Security Model

- **API Key auth**: Optional `BRAINDB_API_KEY` for all endpoints (health always public)
- **Rate limiting**: 1200 requests/minute per IP, configurable
- **CORS**: Configurable origins via `CORS_ORIGINS` env var
- **No direct SQL**: All queries use prepared statements
- **Credential isolation**: Credentials stored as typed memories, never logged
- **Webhook secrets**: Optional `WEBHOOK_SECRET` for inbound webhooks
- **Input sanitization**: FTS queries sanitized, path params validated
