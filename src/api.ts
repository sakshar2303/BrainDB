#!/usr/bin/env node
/**
 * BrainDB REST API v1.5.0 — HTTP layer over SQLite memory DB (3-Layer Memory System)
 *
 * Routes are split into domain modules under src/routes/:
 *   - memory.ts    — CRUD for memories (remember, recall, forget, decide, context, etc.)
 *   - search.ts    — FTS5 search, semantic search, embeddings, hybrid search
 *   - agents.ts    — Agent registry, heartbeats, signals, claims, coordination, handovers
 *   - graph.ts     — Knowledge graph, entities, relations, contradictions, webhooks
 *   - orchestrator.ts — Task queue, reviews, coordinator, prompt builder, compact, ask, routing
 *   - system.ts    — Health, stats, backup, export, config, capabilities, GPU
 *   - inception.ts — Inception knowledge, dream, decay, stale detection
 *
 * Port: BRAINDB_PORT env or 3197
 */

import { Hono } from "hono";
import { cors } from "hono/cors";
import { serve } from "@hono/node-server";
import { db, stmts } from "./db.js";
import { startRecoveryLoop } from "./agent-recovery.js";
import { ensureLLMAvailable } from "./gpu-wakeup.js";
import { runInception } from "./inception-agent.js";
import { PKG_VERSION, OLLAMA_URL } from "./routes/shared.js";

// Route modules
import memoryRoutes from "./routes/memory.js";
import searchRoutes from "./routes/search.js";
import agentRoutes from "./routes/agents.js";
import graphRoutes from "./routes/graph.js";
import orchestratorRoutes from "./routes/orchestrator.js";
import systemRoutes from "./routes/system.js";
import inceptionRoutes from "./routes/inception.js";
import { runDream } from "./routes/inception.js";
import { checkCoordinatorTimeouts, runAutoValidation } from "./routes/orchestrator.js";

const app = new Hono();
const PORT = parseInt(process.env.BRAINDB_PORT || "3197");

// CORS — restricted by default. Set CORS_ORIGINS env to allow specific origins.
// Example: CORS_ORIGINS=http://localhost:3000,https://brain.example.com
const CORS_ORIGINS = (process.env.CORS_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
app.use("*", cors({
  origin: CORS_ORIGINS.length > 0 ? CORS_ORIGINS : (origin) => origin, // allow same-origin if no config
  allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowHeaders: ["Content-Type", "Authorization", "X-Webhook-Secret"],
}));

// ─── Bearer Token Auth (optional, enabled via BRAINDB_API_KEY env) ───
const API_KEY = process.env.BRAINDB_API_KEY || "";
if (API_KEY) {
  app.use("*", async (c, next) => {
    // Health endpoint always public (for Docker healthchecks)
    if (c.req.path === "/health") return next();

    const auth = c.req.header("Authorization");
    if (!auth || auth !== `Bearer ${API_KEY}`) {
      return c.json({ error: "unauthorized — set Authorization: Bearer <key>" }, 401);
    }
    return next();
  });
  console.log("[auth] Bearer token authentication ENABLED");
} else {
  console.warn("[auth] ⚠ No BRAINDB_API_KEY set — API is OPEN. Set BRAINDB_API_KEY env to enable authentication.");
  console.warn("[auth] ⚠ This is a security risk in production. See README.md for setup instructions.");
}

// ─── Rate Limiting (AP-N4) ─────────────────────────────────────
const rateLimitMap = new Map<string, { count: number; reset: number }>();
const RATE_LIMIT_MAX = 1200;
const RATE_LIMIT_WINDOW = 60_000;

app.use("*", async (c, next) => {
  if (c.req.path === "/health") return next();

  const ip = c.req.header("x-forwarded-for") || c.req.header("x-real-ip") || "local";
  const now = Date.now();
  const entry = rateLimitMap.get(ip);

  if (!entry || now > entry.reset) {
    rateLimitMap.set(ip, { count: 1, reset: now + RATE_LIMIT_WINDOW });
  } else {
    entry.count++;
    if (entry.count > RATE_LIMIT_MAX) {
      return c.json({ error: `rate limit exceeded — max ${RATE_LIMIT_MAX} req/min` }, 429);
    }
  }

  // Cleanup alte Einträge alle 5 Minuten
  if (rateLimitMap.size > 100) {
    for (const [k, v] of rateLimitMap) {
      if (now > v.reset) rateLimitMap.delete(k);
    }
  }

  return next();
});
console.log(`[security] Rate limiting: ${RATE_LIMIT_MAX} req/min`);

// Global error handler — catch unhandled exceptions in any endpoint
// Provides structured error responses with request context for debugging.
app.onError((err, c) => {
  const status = (err as any).status || 500;
  const message = err.message || "Internal Server Error";
  const stack = process.env.NODE_ENV !== "production" ? err.stack : undefined;
  console.error(`[ERROR] ${c.req.method} ${c.req.path}: ${message}${stack ? `\n${stack}` : ""}`);
  return c.json({
    error: message,
    path: c.req.path,
    method: c.req.method,
    timestamp: new Date().toISOString(),
  }, status);
});

// ─── Mount Route Modules ─────────────────────────────────────────
app.route("/", systemRoutes);
app.route("/", memoryRoutes);
app.route("/", searchRoutes);
app.route("/", agentRoutes);
app.route("/", graphRoutes);
app.route("/", orchestratorRoutes);
app.route("/", inceptionRoutes);

// ─── Auto-Decay: Session-Logs older than 14 days → importance=1 ──────
{
  const decayed = db.prepare(`
    UPDATE memories SET importance = 1
    WHERE importance > 1
      AND (title LIKE 'Session %' OR title LIKE 'Session-%' OR title LIKE '%Session-Log%' OR title LIKE '%Session Briefing%' OR title LIKE '%session briefing%')
      AND updated_at < datetime('now', '-14 days')
  `).run();
  if (decayed.changes > 0) {
    console.log(`[auto-decay] ${decayed.changes} session-logs older than 14 days → importance=1`);
  }
}

// ─── Auto-Cleanup: Alte "Agent X down" Issues (>7 Tage) ──────
{
  const decayedIssues = db.prepare(`
    DELETE FROM memories
    WHERE type = 'issue'
      AND title LIKE 'Agent % down'
      AND updated_at < datetime('now', '-7 days')
  `).run();
  if (decayedIssues.changes > 0) {
    console.log(`[auto-cleanup] ${decayedIssues.changes} alte Agent-Down-Issues gelöscht`);
  }
}

// ─── Auto-Cleanup: Veraltete Agent-IDs (>30 Tage inaktiv) ────
{
  const staleAgents = db.prepare(`
    DELETE FROM agents
    WHERE status = 'inactive'
      AND last_seen < datetime('now', '-30 days')
  `).run();
  if (staleAgents.changes > 0) {
    console.log(`[auto-cleanup] ${staleAgents.changes} veraltete Agent-IDs entfernt`);
  }
}

// ─── Start ────────────────────────────────────────────────────
serve({ fetch: app.fetch, port: PORT }, () => {
  const total = (stmts.total.get() as any).total;
  console.log(`BrainDB API v1.5.0 listening on :${PORT} — ${total} memories, RAG + dedup + title-boost + type-boost active`);

  // ─── Agent Recovery: alle 5 Minuten prüfen ────────────────
  startRecoveryLoop(db);

  // ─── autoDream Cronjob: alle 6 Stunden prüfen ────────────
  const DREAM_INTERVAL = 6 * 3600 * 1000;
  const DREAM_MIN_NEW_MEMORIES = 5;

  const scheduleDream = () => {
    setInterval(async () => {
      try {
        const lastRun = db.prepare("SELECT completed_at FROM dream_runs WHERE status = 'completed' ORDER BY id DESC LIMIT 1").get() as any;
        const lastTime = lastRun?.completed_at ? new Date(lastRun.completed_at + "Z").getTime() : 0;
        const hoursSinceLastDream = (Date.now() - lastTime) / 3600000;

        if (hoursSinceLastDream < 6) return;

        const newMemories = lastRun?.completed_at
          ? (db.prepare("SELECT COUNT(*) as c FROM memories WHERE created_at > ? AND (expires_at IS NULL OR expires_at > datetime('now'))").get(lastRun.completed_at) as any)?.c ?? 0
          : 999;

        if (newMemories < DREAM_MIN_NEW_MEMORIES) return;

        const running = db.prepare("SELECT id FROM dream_runs WHERE status = 'running'").get() as any;
        if (running) return;

        console.log(`[autoDream] Starting: ${newMemories} new memories since last dream (${Math.round(hoursSinceLastDream)}h ago)`);
        await runDream();
      } catch (err) {
        console.error(`[autoDream] Error: ${err instanceof Error ? err.message : err}`);
      }

      try {
        checkCoordinatorTimeouts();
      } catch (err) {
        console.error(`[coordinator-timeout] Error: ${err instanceof Error ? err.message : err}`);
      }
    }, DREAM_INTERVAL);
    console.log(`[autoDream] Scheduled: checks every 6h (min ${DREAM_MIN_NEW_MEMORIES} new memories)`);
  };
  scheduleDream();

  // ─── GPU Pre-Flight: 01:50 — GPU-PC aufwecken ──────────────
  let lastPreflightDate = "";

  setInterval(async () => {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);

    if (now.getHours() !== 1 || now.getMinutes() < 48 || now.getMinutes() > 52) return;
    if (lastPreflightDate === today) return;
    lastPreflightDate = today;

    console.log("[gpu-preflight] 01:50 — Wecke GPU-PC fuer naechtliche Jobs...");
    try {
      const result = await ensureLLMAvailable({
        ollamaUrl: OLLAMA_URL,
        ollamaModel: "qwen2.5:14b",
        maxWaitSeconds: 180,
        preferLocal: true,
      });
      console.log(`[gpu-preflight] Ergebnis: ${result.reason} (fallback=${result.fallback})`);
    } catch (err: any) {
      console.error(`[gpu-preflight] Fehler: ${err.message}`);
    }
  }, 60_000);
  console.log("[gpu-preflight] Scheduled: GPU-PC WoL pre-flight um 01:50");

  // ─── Inception Knowledge: täglich 02:30 ──────────────────
  const INCEPTION_BUDGET = 20;
  let lastInceptionDate = "";

  setInterval(async () => {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);

    if (now.getHours() !== 2 || now.getMinutes() < 25 || now.getMinutes() > 35) return;
    if (lastInceptionDate === today) return;
    lastInceptionDate = today;

    const dreamRunning = db.prepare("SELECT id FROM dream_runs WHERE status = 'running'").get();
    if (dreamRunning) {
      console.log("[inception] Skipping — autoDream still running");
      return;
    }

    const inceptionRunning = db.prepare("SELECT id FROM inception_runs WHERE status = 'running'").get();
    if (inceptionRunning) return;

    console.log("[inception] Pruefe GPU-PC Verfuegbarkeit...");
    let ollamaUrl = OLLAMA_URL;
    try {
      const wakeup = await ensureLLMAvailable({
        ollamaUrl: OLLAMA_URL,
        ollamaModel: "qwen2.5:14b",
        maxWaitSeconds: 60,
        preferLocal: true,
      });

      if (wakeup.fallback) {
        console.log(`[inception] GPU-PC offline — Inception nutzt Mistral fuer Pre-Gate/Queries (hoehere Kosten!)`);
      } else {
        console.log(`[inception] GPU-PC bereit: ${wakeup.reason}`);
      }
      ollamaUrl = wakeup.endpoint.type === "ollama" ? wakeup.endpoint.url : OLLAMA_URL;
    } catch (err: any) {
      console.error(`[inception] GPU-Wakeup Fehler: ${err.message} — versuche trotzdem mit Standard-URL`);
    }

    console.log("[inception] Starting nightly knowledge enrichment...");
    try {
      const result = await runInception(db, stmts, {
        maxMemories: INCEPTION_BUDGET,
        maxDepth: 1,
        searxngUrl: process.env.SEARXNG_URL || "http://localhost:8888",
        ollamaUrl,
        mistralApiKey: process.env.MISTRAL_API_KEY,
      });
      console.log(`[inception] Done: ${result.findings_created} findings in ${Math.round(result.duration_ms / 1000)}s`);
    } catch (err: any) {
      console.error(`[inception] Nightly run failed: ${err.message}`);
    }
  }, 60_000);
  console.log(`[inception] Scheduled: nightly at 02:30, budget ${INCEPTION_BUDGET} memories`);

  // ─── WAL Checkpoint: alle 5 Minuten ──────────────────────
  setInterval(() => {
    try {
      const result = db.pragma("wal_checkpoint(PASSIVE)") as any[];
      const info = result[0];
      if (info.checkpointed > 0) {
        console.log(`[wal] Checkpoint: ${info.checkpointed} pages written back`);
      }
    } catch (err) {
      console.error(`[wal] Checkpoint error: ${err}`);
    }
  }, 5 * 60 * 1000);
  console.log("[wal] Scheduled: PASSIVE checkpoint every 5 minutes");

  // ─── Auto-Validation Cronjob: alle 12 Stunden ────────────
  const VALIDATION_INTERVAL = 12 * 3600 * 1000;
  const scheduleValidation = () => {
    setInterval(async () => {
      try {
        console.log("[auto-validate] Starting URL validation...");
        const stats = await runAutoValidation(50);
        console.log(`[auto-validate] Complete: checked=${stats.total_checked}, valid=${stats.valid}, outdated=${stats.outdated}, errors=${stats.errors}`);
      } catch (err) {
        console.error(`[auto-validate] Error: ${err instanceof Error ? err.message : err}`);
      }
    }, VALIDATION_INTERVAL);
    console.log(`[auto-validate] Scheduled: URL checks every 12h (max 50 memories)`);
  };
  scheduleValidation();

  // Auto-Backup: jeden Tag um 03:00 (1h nach Cascade)
  const scheduleBackup = () => {
    const now = new Date();
    const next3am = new Date(now);
    next3am.setHours(3, 0, 0, 0);
    if (next3am <= now) next3am.setDate(next3am.getDate() + 1);
    const ms = next3am.getTime() - now.getTime();
    setTimeout(async () => {
      try {
        const { mkdirSync, statSync } = await import("fs");
        const backupDir = process.env.BRAINDB_BACKUP_DIR || "/app/data/backups";
        mkdirSync(backupDir, { recursive: true });
        const ts = new Date().toISOString().replace(/[:.]/g, "-");
        const path = `${backupDir}/auto-${ts}.db`;
        await db.backup(path);
        const sizeKB = Math.round(statSync(path).size / 1024);
        stmts.logBackup.run(path, sizeKB, "full", "auto-scheduler");
        console.log(`[auto-backup] ${path} (${sizeKB} KB)`);

        const { readdirSync, unlinkSync } = await import("fs");
        const files = readdirSync(backupDir).filter(f => f.startsWith("auto-")).sort().reverse();
        for (const f of files.slice(7)) {
          try { unlinkSync(`${backupDir}/${f}`); } catch {}
        }
      } catch (e) {
        console.error(`[auto-backup] FEHLER: ${e instanceof Error ? e.message : e}`);
      }
      scheduleBackup();
    }, ms);
    console.log(`[auto-backup] Nächstes Backup in ${Math.round(ms / 3600000)}h (03:00)`);
  };
  scheduleBackup();
});
