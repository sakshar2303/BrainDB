#!/usr/bin/env node
/**
 * Docmost <-> BrainDB Sync
 *
 * Bidirektionale Synchronisation:
 * 1. Docmost → BrainDB: Seiten als type:reference Memories indexieren
 * 2. BrainDB → Docmost: Neue Doku-Memories als Docmost-Seiten pushen (via SQL)
 *
 * Laeuft als Cron (taeglich 04:00) oder manuell.
 *
 * Usage: npx tsx src/docmost-sync.ts [--import] [--export] [--dry-run]
 */

import { execSync, spawnSync } from "child_process";
import { writeFileSync } from "fs";

const BRAINDB_URL = process.env.BRAINDB_URL ?? "http://localhost:3197";
const DOCMOST_DB_CONTAINER = "docmost-db";
const DOCMOST_DB_USER = "docmost";
const DOCMOST_DB_NAME = "docmost";
const DOCMOST_URL = process.env.DOCMOST_URL ?? "http://localhost:3000";

const DRY_RUN = process.argv.includes("--dry-run");
const DO_IMPORT = process.argv.includes("--import") || (!process.argv.includes("--export"));
const DO_EXPORT = process.argv.includes("--export");

function psql(sql: string): string {
  // Write SQL to temp file to avoid shell escaping issues
  const tmpFile = "/tmp/docmost-sync-query.sql";
  writeFileSync(tmpFile, sql);
  // Sanitize container/user/db names to prevent command injection
  const safeContainer = DOCMOST_DB_CONTAINER.replace(/[^a-zA-Z0-9_.-]/g, "");
  const safeUser = DOCMOST_DB_USER.replace(/[^a-zA-Z0-9_.-]/g, "");
  const safeDb = DOCMOST_DB_NAME.replace(/[^a-zA-Z0-9_.-]/g, "");
  return spawnSync(
    "docker", ["exec", "-i", safeContainer, "psql", "-U", safeUser, "-d", safeDb, "-t", "-A"],
    { input: sql, timeout: 15000, encoding: "utf-8" }
  ).stdout.trim();
}

async function brainRemember(data: any) {
  const res = await fetch(`${BRAINDB_URL}/remember`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  return res.json();
}

async function brainRecall(query: string, type?: string, limit = 5) {
  const res = await fetch(`${BRAINDB_URL}/recall`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, type, limit }),
  });
  return res.json();
}

// ═══════════════════════════════════════════════════════════════
// IMPORT: Docmost → BrainDB (Seiten als References indexieren)
// ═══════════════════════════════════════════════════════════════
async function importFromDocmost() {
  console.log("[import] Docmost → BrainDB");

  // Alle Seiten mit Titel, Space und Inhalts-Preview laden
  const raw = psql(`
    SELECT p.id, p.slug_id, p.title, s.name as space_name,
           REPLACE(REPLACE(LEFT(COALESCE(p.text_content, ''), 800), '|', '/'), E'\\n', ' ') as preview,
           p.updated_at::text
    FROM pages p
    JOIN spaces s ON p.space_id = s.id
    WHERE p.deleted_at IS NULL AND p.title IS NOT NULL AND LENGTH(p.title) > 0
    ORDER BY p.updated_at DESC
  `);

  const pages = raw.split("\n").filter(Boolean).map((line) => {
    const parts = line.split("|");
    return { id: parts[0], slug: parts[1], title: parts[2], space: parts[3], preview: parts[4]?.trim(), updated: parts[5] };
  });

  console.log(`  ${pages.length} Seiten gefunden`);
  let synced = 0;

  for (const page of pages) {
    const docmostUrl = `${DOCMOST_URL}/s/${page.slug}`;

    if (DRY_RUN) {
      console.log(`  [DRY] ${page.title} (${page.space})`);
      synced++;
      continue;
    }

    await brainRemember({
      type: "reference",
      title: `Docmost: ${page.title}`,
      content: `Docmost-Seite in Space "${page.space}".\nURL: ${docmostUrl}\nPage-ID: ${page.id}\n\n${page.preview ?? ""}`,
      tags: ["docmost", "docmost-sync", `space:${page.space}`],
      importance: 2,
    });
    synced++;
  }

  console.log(`  ${synced} Seiten in BrainDB indexiert`);

  // Embeddings fuer semantische Suche triggern
  if (!DRY_RUN && synced > 0) {
    console.log("  [embeddings] Triggere Reindex fuer Docmost-Seiten...");
    try {
      const res = await fetch(`${BRAINDB_URL}/embeddings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reindex", batch_size: 50 }),
      });
      const data = await res.json() as any;
      console.log(`  [embeddings] ${data.indexed ?? "?"} Embeddings aktualisiert`);
    } catch (e) {
      console.warn("  [embeddings] Reindex fehlgeschlagen:", e);
    }
  }
}

// ═══════════════════════════════════════════════════════════════
// EXPORT: Check welche BrainDB-Dokus noch nicht in Docmost sind
// ═══════════════════════════════════════════════════════════════
async function checkMissing() {
  console.log("[check] Fehlende Docmost-Seiten");

  // Finde BrainDB-Memories die "Dokumentation" oder "Doku" im Titel haben
  const results = await brainRecall("Dokumentation technische Doku", "project", 20);
  const items = Array.isArray(results) ? results : [];

  // Check welche davon eine Docmost-Referenz haben
  for (const m of items) {
    if (!m?.title) continue;
    const refs = await brainRecall(`Docmost: ${m.title}`, "reference", 1);
    const hasRef = Array.isArray(refs) && refs.length > 0 &&
      refs[0]?.title?.includes("Docmost:");
    console.log(`  ${hasRef ? "✓" : "✗"} ${m.title}`);
  }
}

async function main() {
  const ts = new Date().toISOString();
  console.log(`[docmost-sync] ${ts}${DRY_RUN ? " (DRY RUN)" : ""}`);

  if (DO_IMPORT) await importFromDocmost();
  if (DO_EXPORT) await checkMissing();

  console.log("[docmost-sync] Fertig");
}

main().catch(console.error);
