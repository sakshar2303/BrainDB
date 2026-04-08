#!/usr/bin/env node
/**
 * BrainDB Auto-Cleanup — Läuft als Cronjob (täglich 03:00)
 *
 * Entfernt:
 * - Signal-Messages älter als 24h (transiente Agent-Kommunikation)
 * - Cortex-Alerts älter als 48h (behalten: letzte 10)
 * - Error-Notes älter als 48h (behalten: letzte 5)
 * - Sentinel-Alerts (behalten: letzte 15)
 * - Duplikate (gleiche ersten 100 Zeichen Content)
 *
 * Usage: npx tsx src/cleanup-cron.ts [--dry-run]
 */

import Database from "better-sqlite3";

const DB_PATH = process.env.DB_PATH ?? "/app/data/memories.db";
const DRY_RUN = process.argv.includes("--dry-run");

function run() {
  const db = new Database(DB_PATH, { readonly: DRY_RUN });
  const ts = new Date().toISOString();
  let deleted = 0;

  console.log(`[cleanup] ${ts} — Start${DRY_RUN ? " (DRY RUN)" : ""}`);

  // 1. Old signal messages (>24h)
  try {
    if (!DRY_RUN) {
      const r = db.prepare(
        "DELETE FROM memories WHERE type = 'note' AND (content LIKE 'kind:%' OR content LIKE 'signal:%') AND created_at < datetime('now', '-1 day')"
      ).run();
      deleted += r.changes;
      console.log(`  Signals >24h: ${r.changes}`);
    } else {
      const c = db.prepare(
        "SELECT COUNT(*) as c FROM memories WHERE type = 'note' AND (content LIKE 'kind:%' OR content LIKE 'signal:%') AND created_at < datetime('now', '-1 day')"
      ).get() as any;
      console.log(`  Signals >24h: ${c.c} (would delete)`);
    }
  } catch (e) {
    console.error(`  [ERROR] Signals cleanup failed: ${e instanceof Error ? e.message : e}`);
  }

  // 2. Cortex alerts — keep last 10
  try {
    const cortexIds = db.prepare(
      "SELECT id FROM memories WHERE content LIKE '%CORTEX-ALERT%' OR content LIKE '%CORTEX-CHECK%' ORDER BY created_at DESC"
    ).all().map((r: any) => r.id);
    if (cortexIds.length > 10) {
      const toDelete = cortexIds.slice(10);
      if (!DRY_RUN) {
        for (const id of toDelete) db.prepare("DELETE FROM memories WHERE id = ?").run(id);
      }
      deleted += toDelete.length;
      console.log(`  Cortex alerts: ${toDelete.length} (kept 10/${cortexIds.length})`);
    }
  } catch (e) {
    console.error(`  [ERROR] Cortex cleanup failed: ${e instanceof Error ? e.message : e}`);
  }

  // 3. Error notes — keep last 5
  try {
    const errIds = db.prepare(
      "SELECT id FROM memories WHERE content LIKE '%hat einen Fehler gemacht%' ORDER BY created_at DESC"
    ).all().map((r: any) => r.id);
    if (errIds.length > 5) {
      const toDelete = errIds.slice(5);
      if (!DRY_RUN) {
        for (const id of toDelete) db.prepare("DELETE FROM memories WHERE id = ?").run(id);
      }
      deleted += toDelete.length;
      console.log(`  Error notes: ${toDelete.length} (kept 5/${errIds.length})`);
    }
  } catch (e) {
    console.error(`  [ERROR] Error notes cleanup failed: ${e instanceof Error ? e.message : e}`);
  }

  // 4. Sentinel alerts — keep last 15
  try {
    const sentIds = db.prepare(
      "SELECT id FROM memories WHERE content LIKE '%SENTINEL ALERT%' ORDER BY created_at DESC"
    ).all().map((r: any) => r.id);
    if (sentIds.length > 15) {
      const toDelete = sentIds.slice(15);
      if (!DRY_RUN) {
        for (const id of toDelete) db.prepare("DELETE FROM memories WHERE id = ?").run(id);
      }
      deleted += toDelete.length;
      console.log(`  Sentinel alerts: ${toDelete.length} (kept 15/${sentIds.length})`);
    }
  } catch (e) {
    console.error(`  [ERROR] Sentinel cleanup failed: ${e instanceof Error ? e.message : e}`);
  }

  // 5. Deduplicate by content prefix (keep newest)
  try {
    const dupeGroups = db.prepare(
      "SELECT SUBSTR(content, 1, 100) as prefix, GROUP_CONCAT(id) as ids, COUNT(*) as c FROM memories GROUP BY prefix HAVING c > 2"
    ).all() as any[];
    let dupeCount = 0;
    for (const g of dupeGroups) {
      const ids = g.ids.split(",");
      const toDelete = ids.slice(0, -1); // keep last (newest)
      if (!DRY_RUN) {
        for (const id of toDelete) db.prepare("DELETE FROM memories WHERE id = ?").run(id);
      }
      dupeCount += toDelete.length;
    }
    deleted += dupeCount;
    console.log(`  Duplicates: ${dupeCount}`);
  } catch (e) {
    console.error(`  [ERROR] Dedup cleanup failed: ${e instanceof Error ? e.message : e}`);
  }

  // 6. Stale agent registrations (>7 days inactive)
  try {
    if (!DRY_RUN) {
      const r = db.prepare(
        "DELETE FROM agents WHERE status = 'inactive' AND last_seen < datetime('now', '-7 days')"
      ).run();
      if (r.changes) console.log(`  Stale agents: ${r.changes}`);
    }
  } catch (e) {
    console.error(`  [ERROR] Stale agents cleanup failed: ${e instanceof Error ? e.message : e}`);
  }

  // 7. Auto-decay: Session logs older than 14 days get importance=1
  try {
    if (!DRY_RUN) {
      const r = db.prepare(`
        UPDATE memories SET importance = 1
        WHERE type = 'note'
        AND (title LIKE '%session%' OR title LIKE '%Session%' OR title LIKE '%handover%')
        AND importance > 1
        AND created_at < datetime('now', '-14 days')
      `).run();
      if (r.changes) console.log(`  Auto-decay (session logs >14d): ${r.changes}`);
    } else {
      const c = db.prepare(`
        SELECT COUNT(*) as c FROM memories
        WHERE type = 'note'
        AND (title LIKE '%session%' OR title LIKE '%Session%' OR title LIKE '%handover%')
        AND importance > 1
        AND created_at < datetime('now', '-14 days')
      `).get() as any;
      if (c.c) console.log(`  Auto-decay (session logs >14d): ${c.c} (would update)`);
    }
  } catch (e) {
    console.error(`  [ERROR] Auto-decay failed: ${e instanceof Error ? e.message : e}`);
  }

  // Summary
  const total = db.prepare("SELECT COUNT(*) as c FROM memories").get() as any;
  console.log(`[cleanup] Geloescht: ${deleted} — Verbleibend: ${total.c}`);

  db.close();
}

try {
  run();
} catch (e) {
  console.error(`[cleanup] FATAL: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
