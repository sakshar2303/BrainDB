/**
 * System routes: Health, stats, backup, export, config, capabilities, GPU
 */
import { Hono } from "hono";
import {
  db, stmts, PKG_VERSION, VALID_TYPES, VALID_RELATIONS, clampInt,
  OLLAMA_URL,
} from "./shared.js";
import { ensureLLMAvailable, checkOllamaHealth, sendWoL, GPU_MAC_ADDRESS } from "../gpu-wakeup.js";

const app = new Hono();

// ─── Health ──────────────────────────────────────────────────────
app.get("/health", (c) => {
  try {
    const total = (stmts.total.get() as any).total;
    return c.json({ status: "ok", memories: total, version: PKG_VERSION });
  } catch (e) {
    return c.json({ status: "error", error: e instanceof Error ? e.message : "db unavailable" }, 503);
  }
});

// ─── Agent Health Monitor ────────────────────────────────────────
app.get("/health/agents", (c) => {
  stmts.markInactiveAgents.run();
  const agents = stmts.getAllAgents.all() as any[];
  const active = agents.filter((a: any) => a.status === "active");
  const inactive = agents.filter((a: any) => a.status === "inactive");

  const MONITORED_AGENTS = new Set(["claude-code", "claude-code-macbook", "claude-code-notebook", "cortex"]);
  for (const agent of inactive) {
    if (!MONITORED_AGENTS.has(agent.agent_id)) continue;
    const lastSeen = new Date(agent.last_seen + "Z").getTime();
    const downMinutes = Math.round((Date.now() - lastSeen) / 60000);
    if (downMinutes > 10) {
      const issueTitle = `Agent ${agent.agent_id} down`;
      const existing = stmts.getByTypeTitle.get("issue", issueTitle) as any;
      if (!existing) {
        stmts.insert.get("issue", issueTitle,
          `Agent ${agent.agent_id} (${agent.agent_type}) ist seit ${downMinutes} Minuten inaktiv. Letzter Heartbeat: ${agent.last_seen}. Task: ${agent.current_task || "unbekannt"}.`,
          JSON.stringify(["agent-health", "auto-detected", agent.agent_id]),
          4, "health-monitor", "braindb-health");
      }
    }
  }

  const status = inactive.length > 0 ? "degraded" : (active.length > 0 ? "healthy" : "no_agents");
  return c.json({
    status,
    active: active.length,
    inactive: inactive.length,
    agents: agents.map((a: any) => ({
      id: a.agent_id,
      type: a.agent_type,
      status: a.status,
      last_seen: a.last_seen,
      task: a.current_task,
    })),
  });
});

// ─── Stats ───────────────────────────────────────────────────────
app.get("/stats", (c) => {
  const stats = db.transaction(() => {
    const total = (stmts.total.get() as any).total;
    const byType = stmts.stats.all() as any[];
    const recentAccess = db
      .prepare("SELECT COUNT(*) as count FROM access_log WHERE accessed_at > datetime('now', '-24 hours')")
      .get() as any;
    const topAccessed = db
      .prepare(`SELECT title, type, access_count FROM memories WHERE expires_at IS NULL OR expires_at > datetime('now') ORDER BY access_count DESC LIMIT 5`)
      .all() as any[];
    const dbSize = db
      .prepare("SELECT page_count * page_size as size FROM pragma_page_count(), pragma_page_size()")
      .get() as any;
    const relationCount = db.prepare("SELECT COUNT(*) as count FROM relations").get() as any;

    return {
      total, byType,
      accesses24h: recentAccess.count,
      dbSizeKB: Math.round((dbSize?.size || 0) / 1024),
      topAccessed,
      relations: relationCount.count,
    };
  })();
  return c.json(stats);
});

// ─── Widget ──────────────────────────────────────────────────────
app.get("/widget", (c) => {
  const total = (stmts.total.get() as any).total;
  const byType = stmts.stats.all() as any[];
  const recentAccess = db
    .prepare("SELECT COUNT(*) as count FROM access_log WHERE accessed_at > datetime('now', '-24 hours')")
    .get() as any;
  const recentMemories = db
    .prepare(`SELECT id, title, type, updated_at FROM memories WHERE expires_at IS NULL OR expires_at > datetime('now') ORDER BY updated_at DESC LIMIT 5`)
    .all() as any[];
  const topAccessed = db
    .prepare(`SELECT title, type, access_count FROM memories WHERE expires_at IS NULL OR expires_at > datetime('now') ORDER BY access_count DESC LIMIT 3`)
    .all() as any[];
  const dbSize = db
    .prepare("SELECT page_count * page_size as size FROM pragma_page_count(), pragma_page_size()")
    .get() as any;
  const relationCount = db.prepare("SELECT COUNT(*) as count FROM relations").get() as any;

  return c.json({
    total,
    types: Object.fromEntries(byType.map((s: any) => [s.type, s.count])),
    accesses24h: recentAccess.count,
    dbSizeKB: Math.round((dbSize?.size || 0) / 1024),
    relations: relationCount.count,
    recentMemories,
    topAccessed,
    version: PKG_VERSION,
  });
});

// ─── Stale ───────────────────────────────────────────────────────
app.get("/stale", (c) => {
  const threshold = parseFloat(c.req.query("threshold") || "0.3");
  const limit = clampInt(c.req.query("limit"), 1, 100, 20);

  const results = stmts.getStaleFacts.all(threshold, limit) as any[];
  return c.json({
    stale: results.map((r: any) => ({
      id: r.id, type: r.type, title: r.title,
      freshness: r.freshness, confidence: r.confidence,
      valid_from: r.valid_from, updated_at: r.updated_at,
      days_since_valid: Math.round((Date.now() - new Date(r.valid_from + "Z").getTime()) / 86400000),
    })),
    total: results.length,
    threshold,
  });
});

// ─── Backup ──────────────────────────────────────────────────────
app.post("/backup", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const agent = body.agent || "manual";
  const backupType = body.type || "full";

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = process.env.BRAINDB_BACKUP_DIR || "/app/data/backups";
  const backupPath = `${backupDir}/memories-${timestamp}.db`;

  try {
    const { mkdirSync, statSync } = await import("fs");
    mkdirSync(backupDir, { recursive: true });

    await db.backup(backupPath);
    const size = statSync(backupPath).size;
    const sizeKB = Math.round(size / 1024);

    stmts.logBackup.run(backupPath, sizeKB, backupType, agent);

    return c.json({ action: "backup_created", path: backupPath, size_kb: sizeKB, type: backupType });
  } catch (err: any) {
    return c.json({ error: `Backup failed: ${err.message}` }, 500);
  }
});

app.post("/restore", async (c) => {
  const body = await c.req.json();
  const backupPath = body.path;
  if (!backupPath) return c.json({ error: "path required (from /backups list)" }, 400);

  try {
    const { existsSync, copyFileSync } = await import("fs");
    if (!existsSync(backupPath)) return c.json({ error: `Backup not found: ${backupPath}` }, 404);

    const dbPath = process.env.BRAINDB_PATH || "/app/data/memories.db";
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const preRestorePath = `${dbPath}.pre-restore-${timestamp}`;
    copyFileSync(dbPath, preRestorePath);

    copyFileSync(backupPath, dbPath);

    return c.json({
      action: "restored",
      from: backupPath,
      pre_restore_backup: preRestorePath,
      note: "Server muss neugestartet werden damit die neue DB geladen wird.",
    });
  } catch (err: any) {
    return c.json({ error: `Restore failed: ${err.message}` }, 500);
  }
});

app.get("/backups", (c) => {
  const backups = stmts.getBackups.all();
  return c.json({ backups, total: (backups as any[]).length });
});

// ─── GPU Wake-on-LAN ────────────────────────────────────────────
app.post("/gpu/wakeup", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const maxWait = Number(body.max_wait_seconds) || 120;
  const preferLocal = body.prefer_local !== false;

  try {
    const result = await ensureLLMAvailable({
      ollamaUrl: OLLAMA_URL,
      ollamaModel: "qwen2.5:14b",
      maxWaitSeconds: maxWait,
      preferLocal,
    });

    return c.json({
      endpoint: { type: result.endpoint.type, url: result.endpoint.url, model: result.endpoint.model },
      wakeup_sent: result.wakeupSent,
      waited_seconds: result.waitedSeconds,
      fallback: result.fallback,
      reason: result.reason,
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.get("/gpu/status", async (c) => {
  const healthy = await checkOllamaHealth(OLLAMA_URL);
  return c.json({
    gpu_pc: OLLAMA_URL.replace(/:\d+$/, "").replace("http://", ""),
    ollama_url: OLLAMA_URL,
    mac_address: GPU_MAC_ADDRESS,
    online: healthy,
    checked_at: new Date().toISOString(),
  });
});

app.post("/gpu/wol", async (c) => {
  try {
    await sendWoL(GPU_MAC_ADDRESS);
    return c.json({ sent: true, mac: GPU_MAC_ADDRESS, message: "WoL Magic Packet gesendet" });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// ─── Capabilities ────────────────────────────────────────────────
app.get("/capabilities", (c) => {
  return c.json({
    name: "BrainDB",
    version: PKG_VERSION,
    description: "Multi-agent memory coordination system — the shared nervous system for AI agents",
    endpoints: {
      core: {
        "GET /health": "Health check with memory count + version",
        "GET /stats": "Memory statistics (single transaction), top accessed, relations",
        "GET /widget": "Compact stats for dashboard embedding",
        "GET /memories": "List memories (paginated, type filter)",
        "GET /memories/:id": "Single memory with relations",
        "GET|POST /recall": "FTS5 search with relevance ranking (shared handler)",
        "POST /remember": "Create or update memory (dedup, atomic contradiction check, supersedes support)",
        "POST /decide": "Create decision memory that supersedes old memories (shortcut for /remember type=decision)",
        "POST /forget": "Soft-delete (archive) or hard-delete",
        "GET|POST /context": "Session context (project, feedback, issues)",
        "GET|POST /export": "Export all memories as JSON",
      },
      intelligence: {
        "POST /learn": "Auto-extract facts (ports, URLs, decisions, bugs, credentials)",
        "POST /link": "Create knowledge graph edge",
        "DELETE /link": "Remove knowledge graph edge",
        "GET /graph": "Relation graph (paginated via ?limit=N)",
        "GET /graph/:id": "Relations for one memory",
        "GET|POST /smart-context": "Git/CWD-aware context loading (input sanitized)",
        "GET|POST /hybrid-search": "FTS5 + semantic embeddings (Ollama) + RRF fusion",
        "POST /decay": "Archive stale memories (dry-run by default)",
        "POST /decay/signals": "Archive old agent signals (configurable max_age_days)",
      },
      coordination: {
        "GET /inbox": "Server-side signal filtering for agents (?agent=X&since=T)",
        "POST /claim": "Advisory file/scope lock",
        "DELETE /claim": "Release a claim",
        "GET /claims": "List active claims",
        "POST /agent/heartbeat": "Register/update agent presence",
        "GET /agents": "List active agents",
        "POST /backup": "Create SQLite backup",
        "POST /handover": "Create session handover",
        "GET /handovers/:id/accept": "Accept a handover",
        "POST /research": "Store web research with sources",
      },
      integrity: {
        "GET /contradictions": "List open contradictions (port/content/URL/status/decision conflicts)",
        "POST /contradictions/:id/resolve": "Mark contradiction resolved",
        "POST /contradictions/:id/dismiss": "Dismiss false positive",
        "POST /contradictions/check": "Manual contradiction check on a memory",
      },
      validation: {
        "POST /validate/auto": "Auto-validate memories with URLs (HEAD requests, max 50/run)",
        "GET /validate/stats": "Validation statistics (valid/outdated/incorrect/unchecked counts)",
        "POST /validate": "Manually set validation status for a memory",
        "GET /unvalidated": "List unvalidated memories",
      },
      temporal: {
        "POST /invalidate": "Invalidate a fact (set valid_to, optionally link successor)",
        "POST /confirm": "Confirm fact is still valid (refresh freshness to 1.0)",
        "GET /history": "Fact history (all versions, ?title=X&type=Y)",
        "GET /stale": "Stale facts needing review (?threshold=0.3&limit=20)",
      },
      entities: {
        "GET /entities": "List/search entities (?type=person&q=admin&limit=50)",
        "GET /entities/:id": "Entity profile with mentions",
        "POST /entities": "Create/update entity (name, type, aliases, profile)",
        "POST /entities/:id/link": "Link entity to memory",
        "POST /entities/extract": "Auto-extract entities from text (pattern-based NER, v1.2 Knowledge Graph)",
      },
      knowledge_graph: {
        "GET /graph": "Full entity knowledge graph (Cytoscape/D3 format: nodes, edges, stats)",
        "GET /graph/entity/:id": "Entity with all relations and mentions",
        "GET /graph/search?q=X": "Search entities by name",
        "GET /graph/neighbors/:id": "All connected entities (1 hop)",
        "POST /graph/extract": "Backfill: run entity extraction over all memories",
        "GET /graph/memory": "Legacy memory-level relation graph",
        "GET /graph/memory/:id": "Legacy: relations for one memory",
      },
      webhooks: {
        "POST /webhook/:source": "Receive external events (git, grafana, generic) as memories",
        "GET /webhooks": "List recent webhook logs",
      },
      embeddings: {
        "POST /embeddings/reindex": "Batch-index uncached memories into embedding cache",
        "GET /embeddings/stats": "Embedding cache coverage stats",
      },
      verification: {
        "POST /contradictions/verify": "LLM-verify a single contradiction (Mistral/Ollama)",
        "POST /contradictions/verify-all": "Batch-verify open contradictions (max 10)",
      },
      context_budget: {
        "POST /compact": "Pack relevant memories into a token budget (Context Budget API)",
        "POST /ask": "RAG Pipeline: ask a question, BrainDB finds context and answers via Ollama LLM",
      },
      deduplication: {
        "GET /graph/dedup/preview": "Preview entity duplicates that would be merged (dry-run)",
        "POST /graph/dedup": "Merge duplicate entities (case-insensitive name match)",
      },
      dream: {
        "POST /dream/trigger": "Manually trigger memory consolidation (autoDream)",
        "GET /dream/status": "Last dream run status and statistics",
      },
      gpu: {
        "POST /gpu/wakeup": "Wake GPU-PC via WoL, wait for Ollama, return LLM endpoint (or Mistral fallback)",
        "GET /gpu/status": "Quick health check — is GPU-PC / Ollama online?",
        "POST /gpu/wol": "Send WoL magic packet only (no waiting)",
      },
      coordinator: {
        "POST /coordinate": "Create a multi-step coordination task with pipeline",
        "GET /coordinate": "List coordination tasks (?active=true&limit=20)",
        "GET /coordinate/:id": "Get task status + scratchpad",
        "POST /coordinate/:id/step": "Submit agent step result (advances pipeline)",
        "POST /coordinate/:id/fail": "Mark task as failed",
      },
      prompt_builder: {
        "POST /prompt-build": "Build modular system prompts from BrainDB data (role, project, feedback, issues)",
      },
      meta: {
        "GET /capabilities": "This endpoint — API self-description",
      },
    },
    signals: {
      description: "Agent-to-agent messaging via BrainDB note memories",
      protocol: "Signals stored as type=note with tag 'signal', title format: signal:<thread>:<from>-><to>:<subject>",
      cli: "npx tsx src/agent-signal.ts [send|inbox|timeline|say|chat]",
    },
    agents: {
      description: "Pluggable multi-agent architecture with LLM providers",
      active: [
        "Mistral API — Analyst + Strategy (always on, cloud)",
        "Codestral — Code specialist (reviews, refactoring, via API)",
        "Local LLM — Ollama-based model for batch processing and offline fallback",
        "Claude Code — On-demand agents, BrainDB-orchestrated",
      ],
      cortex: "Cortex Daemon = Regex/Rules + local LLM for summarization",
      legacy_agents: "Legacy agent files in src/agents/legacy/ for reference",
      how_to_add: "Implement AgentConfig + callLLM() function, import runAgent from agent-base.ts",
    },
    memory_types: VALID_TYPES,
    relation_types: VALID_RELATIONS,
    feature_flags: {
      "3_layer_memory": true,
      context_budget: true,
      auto_dream: true,
      sentiment_detection: true,
      coordinator: true,
      coordinator_timeouts: true,
      prompt_builder: true,
      contradiction_detection: true,
      has_contradiction_flag: true,
      entity_tracking: true,
      knowledge_graph: true,
      webhooks: true,
      embedding_cache: true,
      temporal_facts: true,
      anti_halluzination: true,
      auto_validation: true,
    },
    mcp_tools: [
      "braindb_remember", "braindb_recall", "braindb_forget",
      "braindb_context", "braindb_stats", "braindb_export",
      "braindb_learn", "braindb_link", "braindb_unlink",
      "braindb_graph", "braindb_decay",
      "braindb_smart_context", "braindb_hybrid_search",
      "braindb_claim", "braindb_release", "braindb_claims",
      "braindb_heartbeat", "braindb_agents",
      "braindb_backup", "braindb_research",
      "braindb_handover", "braindb_handovers",
      "braindb_contradictions", "braindb_verify_contradiction",
      "braindb_capabilities",
      "braindb_entities", "braindb_entity_extract",
      "braindb_graph_view", "braindb_graph_entity", "braindb_graph_extract",
      "braindb_webhook",
      "braindb_embeddings",
      "braindb_invalidate", "braindb_confirm", "braindb_stale",
      "braindb_review_start", "braindb_review_findings",
      "braindb_review_decide", "braindb_review_stats", "braindb_review_sessions",
      "braindb_context_get", "braindb_context_set",
      "braindb_compact", "braindb_dream",
      "braindb_coordinate", "braindb_prompt_build",
    ],
    features: [
      "FTS5 full-text search",
      "Semantic search via Ollama embeddings",
      "Hybrid search with RRF fusion",
      "Knowledge graph with 7 relation types",
      "Auto-fact extraction from freetext",
      "Multi-agent advisory locks (claims)",
      "Agent heartbeat registry with coordination awareness",
      "Contradiction detection (5 strategies, atomic)",
      "Session handover protocol (auto-check on agent start)",
      "Agent signal messaging with /inbox endpoint",
      "Signal + memory decay/cleanup",
      "Temporal facts with freshness decay (30-day half-life)",
      "Fact invalidation + supersession chains",
      "Bearer token API authentication",
      "Global error handler",
      "SQLite WAL for concurrent access",
      "Coordinator API (multi-step task pipelines)",
      "Prompt Builder (modular system prompts from BrainDB data)",
      "3-Layer Memory (index/topics/raw)",
      "Context Budget API (token-aware packing)",
      "autoDream (memory consolidation every 6h)",
      "Sentiment/Urgency detection on write",
    ],
  });
});

export default app;
