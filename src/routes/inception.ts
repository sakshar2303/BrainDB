/**
 * Inception routes: Inception knowledge, dream, decay, stale detection
 */
import { Hono } from "hono";
import {
  db, stmts, clampInt, wordOverlap, sendMatrixNotification,
  CONTRADICTION_SKIP_PREFIXES,
} from "./shared.js";
import { runInception } from "../inception-agent.js";

const app = new Hono();

// ─── Decay / Cleanup ─────────────────────────────────────────────
app.post("/decay", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const days = clampInt(body.days, 7, 365, 90);
  const maxAccess = clampInt(body.max_access, 0, 100, 3);
  const dryRun = body.dry_run ?? true;

  const stale = stmts.findStale.all(`-${days} days`, maxAccess, 50) as any[];

  if (!dryRun && stale.length > 0) {
    stmts.archiveStale.run(`-${days} days`, maxAccess);
  }

  return c.json({
    action: dryRun ? "dry_run" : "archived",
    count: stale.length,
    criteria: { days, maxAccess },
    memories: stale.map((m) => ({ id: m.id, title: m.title, type: m.type, access_count: m.access_count, relevance: m.relevance })),
  });
});

// ─── Signal Decay ────────────────────────────────────────────────
app.post("/decay/signals", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const maxAgeDays = clampInt(body.max_age_days, 1, 365, 7);
  const dryRun = body.dry_run ?? true;

  const cutoff = `-${maxAgeDays} days`;

  const stale = db.prepare(`
    SELECT id, title, updated_at FROM memories
    WHERE type = 'note'
      AND (title LIKE 'signal:%' OR title LIKE 'prompt:%')
      AND updated_at < datetime('now', ?)
      AND (expires_at IS NULL OR expires_at > datetime('now'))
  `).all(cutoff) as any[];

  if (!dryRun && stale.length > 0) {
    const archiveStmt = db.prepare(`
      UPDATE memories SET expires_at = datetime('now')
      WHERE type = 'note'
        AND (title LIKE 'signal:%' OR title LIKE 'prompt:%')
        AND updated_at < datetime('now', ?)
        AND (expires_at IS NULL OR expires_at > datetime('now'))
    `);
    archiveStmt.run(cutoff);
  }

  return c.json({
    action: dryRun ? "dry_run" : "archived",
    count: stale.length,
    max_age_days: maxAgeDays,
    signals: stale.map((s) => ({ id: s.id, title: s.title.slice(0, 80), updated_at: s.updated_at })),
  });
});

// ─── autoDream: Memory Consolidation ─────────────────────────────

interface DreamStats {
  duplicates_merged: number;
  stale_archived: number;
  importance_adjusted: number;
  needs_review: number;
}

export async function runDream(): Promise<DreamStats> {
  const stats: DreamStats = {
    duplicates_merged: 0,
    stale_archived: 0,
    importance_adjusted: 0,
    needs_review: 0,
  };

  const run = db.prepare(
    "INSERT INTO dream_runs (status) VALUES ('running') RETURNING id"
  ).get() as any;
  const runId = run.id;

  try {
    const typeCounts = stmts.stats.all() as any[];
    console.log(`[dream] Orient: ${typeCounts.map((t: any) => `${t.type}:${t.count}`).join(", ")}`);

    const duplicateGroups = db.prepare(`
      SELECT title, type, COUNT(*) as cnt, GROUP_CONCAT(id, ',') as ids
      FROM memories
      WHERE (expires_at IS NULL OR expires_at > datetime('now'))
        AND dream_status != 'archived'
      GROUP BY title, type
      HAVING COUNT(*) > 1
      ORDER BY cnt DESC
      LIMIT 50
    `).all() as any[];

    const consolidate = db.transaction(() => {
      for (const group of duplicateGroups) {
        const ids = group.ids.split(",");
        const memories = ids.map((id: string) => stmts.getById.get(id)).filter(Boolean) as any[];
        if (memories.length < 2) continue;

        if (CONTRADICTION_SKIP_PREFIXES.some(p => group.title.startsWith(p))) continue;
        if (group.title.startsWith("signal:")) continue;

        memories.sort((a: any, b: any) => {
          if (b.importance !== a.importance) return b.importance - a.importance;
          return (b.updated_at || "").localeCompare(a.updated_at || "");
        });

        const keeper = memories[0];

        for (let i = 1; i < memories.length; i++) {
          const dupe = memories[i];
          const overlap = wordOverlap(keeper.content, dupe.content);

          if (overlap > 0.6) {
            db.prepare("UPDATE memories SET dream_status = 'archived', expires_at = datetime('now'), last_dream_processed = datetime('now') WHERE id = ?").run(dupe.id);
            stats.duplicates_merged++;
          } else {
            db.prepare("UPDATE memories SET dream_status = 'needs_review', last_dream_processed = datetime('now') WHERE id = ?").run(dupe.id);
            stats.needs_review++;
          }
        }
        db.prepare("UPDATE memories SET dream_status = 'processed', last_dream_processed = datetime('now') WHERE id = ?").run(keeper.id);
      }

      const staleMemories = db.prepare(`
        SELECT id FROM memories
        WHERE importance <= 1
          AND (expires_at IS NULL OR expires_at > datetime('now'))
          AND dream_status NOT IN ('archived', 'needs_review')
          AND type NOT IN ('credential', 'feedback')
          AND updated_at < datetime('now', '-30 days')
          AND access_count < 3
        LIMIT 20
      `).all() as any[];

      for (const mem of staleMemories) {
        db.prepare("UPDATE memories SET dream_status = 'archived', expires_at = datetime('now'), last_dream_processed = datetime('now') WHERE id = ?").run(mem.id);
        stats.stale_archived++;
      }

      const undervalued = db.prepare(`
        SELECT id FROM memories
        WHERE importance <= 2
          AND access_count >= 10
          AND (expires_at IS NULL OR expires_at > datetime('now'))
          AND dream_status NOT IN ('archived')
        LIMIT 10
      `).all() as any[];

      for (const mem of undervalued) {
        db.prepare("UPDATE memories SET importance = 3, last_dream_processed = datetime('now') WHERE id = ?").run(mem.id);
        stats.importance_adjusted++;
      }
    });
    consolidate();

    db.prepare(`
      UPDATE memories SET dream_status = 'processed', last_dream_processed = datetime('now')
      WHERE dream_status = 'pending'
        AND (expires_at IS NULL OR expires_at > datetime('now'))
        AND updated_at < datetime('now', '-1 hour')
    `).run();

    db.prepare(
      "UPDATE dream_runs SET status = 'completed', completed_at = datetime('now'), duplicates_merged = ?, stale_archived = ?, importance_adjusted = ?, needs_review = ? WHERE id = ?"
    ).run(stats.duplicates_merged, stats.stale_archived, stats.importance_adjusted, stats.needs_review, runId);

    console.log(`[dream] Complete: merged=${stats.duplicates_merged}, stale=${stats.stale_archived}, adjusted=${stats.importance_adjusted}, review=${stats.needs_review}`);
    sendMatrixNotification(`💤 BrainDB | autoDream abgeschlossen\n━━━━━━━━━━━━━━━━━━━━━━━\n🔄 Merged: ${stats.duplicates_merged}\n🗑️ Archiviert: ${stats.stale_archived}\n📊 Importance angepasst: ${stats.importance_adjusted}\n🔍 Review nötig: ${stats.needs_review}`);
  } catch (err: any) {
    db.prepare("UPDATE dream_runs SET status = 'error', completed_at = datetime('now'), error_message = ? WHERE id = ?")
      .run(err.message, runId);
    console.error(`[dream] Error: ${err.message}`);
    throw err;
  }

  return stats;
}

app.post("/dream/trigger", async (c) => {
  const running = db.prepare("SELECT id FROM dream_runs WHERE status = 'running'").get() as any;
  if (running) return c.json({ error: "dream already running", run_id: running.id }, 409);

  try {
    const stats = await runDream();
    return c.json({ action: "completed", stats });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.get("/dream/status", (c) => {
  const lastRun = db.prepare(
    "SELECT * FROM dream_runs ORDER BY id DESC LIMIT 1"
  ).get() as any;

  let nextScheduled: string | null = null;
  if (lastRun?.completed_at) {
    const lastTime = new Date(lastRun.completed_at + "Z").getTime();
    nextScheduled = new Date(lastTime + 6 * 3600 * 1000).toISOString();
  }

  const newSinceLastDream = lastRun?.completed_at
    ? (db.prepare("SELECT COUNT(*) as c FROM memories WHERE created_at > ? AND (expires_at IS NULL OR expires_at > datetime('now'))").get(lastRun.completed_at) as any)?.c ?? 0
    : 0;

  return c.json({
    last_run: lastRun?.completed_at || null,
    next_scheduled: nextScheduled,
    stats: lastRun ? {
      duplicates_merged: lastRun.duplicates_merged,
      stale_archived: lastRun.stale_archived,
      importance_adjusted: lastRun.importance_adjusted,
      needs_review: lastRun.needs_review,
    } : null,
    status: lastRun?.status || "never_run",
    new_since_last_dream: newSinceLastDream,
    error: lastRun?.status === "error" ? lastRun.error_message : undefined,
  });
});

// ─── Inception Knowledge ─────────────────────────────────────────
app.post("/inception/run", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const maxMemories = Number(body.max_memories) || 20;
  const maxDepth = Number(body.max_depth) || 1;
  const dryRun = body.dry_run === true;

  const running = db.prepare("SELECT id FROM inception_runs WHERE status = 'running'").get();
  if (running) {
    return c.json({ error: "Inception already running", run_id: (running as any).id }, 409);
  }

  const result = runInception(db, stmts, {
    maxMemories,
    maxDepth,
    dryRun,
    searxngUrl: process.env.SEARXNG_URL || "http://localhost:8888",
    ollamaUrl: process.env.OLLAMA_URL || "http://localhost:11434",
    mistralApiKey: process.env.MISTRAL_API_KEY,
  });

  if (!dryRun && maxMemories > 5) {
    result.then(r => {
      console.log(`[inception] Completed: ${r.findings_created} findings, ${r.cost_estimate_eur.toFixed(3)} EUR`);
    }).catch(err => {
      console.error(`[inception] Error: ${err.message}`);
    });
    return c.json({ status: "started", message: "Inception running in background" });
  }

  return c.json(await result);
});

app.get("/inception/status", (c) => {
  const last = stmts.getLastInceptionRun.get() as any;
  const findings = db.prepare("SELECT COUNT(*) as count FROM inception_findings").get() as any;
  return c.json({
    last_run: last || null,
    total_findings: findings?.count || 0,
  });
});

app.get("/inception/findings", (c) => {
  const limit = Number(c.req.query("limit")) || 20;
  const depth = c.req.query("depth");
  const type = c.req.query("type");

  let query = `
    SELECT f.*, m.title as source_title, rm.title as result_title
    FROM inception_findings f
    LEFT JOIN memories m ON m.id = f.source_memory_id
    LEFT JOIN memories rm ON rm.id = f.result_memory_id
    WHERE 1=1
  `;
  const params: any[] = [];

  if (depth) { query += " AND f.depth = ?"; params.push(Number(depth)); }
  if (type) { query += " AND f.finding_type = ?"; params.push(type); }

  query += " ORDER BY f.created_at DESC LIMIT ?";
  params.push(limit);

  const results = db.prepare(query).all(...params);
  return c.json({ findings: results, total: results.length });
});

export default app;
