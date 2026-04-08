/**
 * Shared helpers, constants and types used across route modules.
 * Extracted from the monolithic api.ts during the route-split refactoring.
 */
import { db, stmts, safeParseDateMs, type MemoryType, MEMORY_TYPES, isValidMemoryType } from "../db.js";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

// Re-export db + stmts so route files only need one import
export { db, stmts, safeParseDateMs };
export type { MemoryType };
export { MEMORY_TYPES, isValidMemoryType };

const __shared_dirname = dirname(fileURLToPath(import.meta.url));
export const PKG_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(__shared_dirname, "..", "..", "package.json"), "utf-8"));
    return pkg.version || "unknown";
  } catch { return "unknown"; }
})();

export const PORT = parseInt(process.env.BRAINDB_PORT || "3197");
export const OLLAMA_URL = process.env.OLLAMA_URL || "http://localhost:11434";

// ─── Valid Types & Relations ────────────────────────────────────
// VALID_TYPES delegates to the canonical MEMORY_TYPES from db.ts
export const VALID_TYPES: readonly string[] = MEMORY_TYPES;
export const VALID_RELATIONS = ["uses", "depends_on", "part_of", "replaces", "related_to", "blocks", "owned_by"];

// ─── Helpers ────────────────────────────────────────────────────
export function sanitizeFtsQuery(query: string): string {
  return query
    .split(/\s+/)
    .filter((w) => w.length > 0)
    .map((w) => `"${w.replace(/["\\']/g, "")}"`)
    .join(" OR ");
}

export function clampInt(val: any, min: number, max: number, fallback: number): number {
  const n = parseInt(val);
  if (isNaN(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

// ─── Anti-Halluzination: Confidence + Staleness Metadata ────────
export function computeRecallMeta(memory: any): {
  confidence: number;
  age_days: number;
  last_accessed_days: number;
  stale_warning: string | null;
  access_frequency: "high" | "medium" | "low";
} {
  const now = Date.now();
  const createdAt = memory.created_at ? safeParseDateMs(memory.created_at) : now;
  const ageDays = Math.max(0, Math.round((now - createdAt) / 86400000));
  const lastAccessedStr = memory.index_last_accessed || memory.updated_at;
  const lastAccessedTs = lastAccessedStr ? safeParseDateMs(lastAccessedStr) : createdAt;
  const lastAccessedDays = Math.max(0, Math.round((now - lastAccessedTs) / 86400000));

  let confidence = 0.5;
  if ((memory.importance ?? 3) >= 4) confidence += 0.1;
  if ((memory.access_count ?? 0) >= 5) confidence += 0.1;
  if (memory.validation_status === "valid") confidence += 0.1;
  if (ageDays < 7) confidence += 0.1;
  if (lastAccessedDays < 7) confidence += 0.1;
  if (memory.validation_status === "incorrect") confidence -= 0.2;
  if (ageDays > 90) confidence -= 0.1;
  confidence = Math.max(0, Math.min(1, Math.round(confidence * 100) / 100));

  const accessCount = memory.access_count ?? 0;
  const accessFrequency: "high" | "medium" | "low" = accessCount > 10 ? "high" : accessCount >= 3 ? "medium" : "low";

  let staleWarning: string | null = null;
  if (memory.validation_status === "incorrect") {
    staleWarning = "WARNUNG: Als inkorrekt markiert";
  } else if (memory.validation_status === "outdated") {
    staleWarning = "Markiert als veraltet";
  } else {
    const lastValidatedStr = memory.last_validated;
    if (lastValidatedStr) {
      const lastValidatedTs = safeParseDateMs(lastValidatedStr);
      const daysSinceValidated = Math.round((now - lastValidatedTs) / 86400000);
      if (daysSinceValidated > 30) {
        staleWarning = `Seit ${daysSinceValidated} Tagen nicht validiert`;
      }
    } else if (ageDays > 30) {
      staleWarning = `Seit ${ageDays} Tagen nicht validiert`;
    }
    if (!staleWarning && ageDays > 90 && accessCount < 3) {
      staleWarning = "Alt und selten genutzt";
    }
  }

  return {
    confidence,
    age_days: ageDays,
    last_accessed_days: lastAccessedDays,
    stale_warning: staleWarning,
    access_frequency: accessFrequency,
  };
}

// ─── Contradiction Detection Helpers ────────────────────────────
export interface Contradiction {
  memory_a_id: string;
  memory_b_id: string;
  type: "port_conflict" | "content_conflict" | "url_conflict" | "status_conflict" | "decision_reversal";
  description: string;
  severity: "low" | "medium" | "high";
}

export function extractPorts(text: string): number[] {
  const ports: number[] = [];
  for (const m of text.matchAll(/(?:port\s+|:)(\d{4,5})\b/gi)) {
    const p = parseInt(m[1]);
    if (p >= 1024 && p <= 65535) ports.push(p);
  }
  return [...new Set(ports)];
}

export function extractUrls(text: string): string[] {
  const urls: string[] = [];
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>)]+/gi)) {
    urls.push(m[0].replace(/[.,;]+$/, "").toLowerCase());
  }
  return [...new Set(urls)];
}

export function extractStatusKeywords(text: string): { positive: string[]; negative: string[] } {
  const lower = text.toLowerCase();
  const positive = ["working", "running", "active", "deployed", "live", "ok", "done", "fertig", "laeuft", "funktioniert"];
  const negative = ["broken", "down", "failed", "kaputt", "offline", "nicht erreichbar", "error", "bug", "crashed", "stopped"];
  return {
    positive: positive.filter(w => lower.includes(w)),
    negative: negative.filter(w => lower.includes(w)),
  };
}

export function extractDecisions(text: string): string[] {
  const decisions: string[] = [];
  for (const m of text.matchAll(/(?:entschied|decided|wir (?:machen|nutzen|nehmen)|entscheidung:|decision:|we use|we chose)\s*:?\s*(.{5,120})/gi)) {
    decisions.push(m[1].trim().toLowerCase());
  }
  return decisions;
}

export function wordOverlap(a: string, b: string): number {
  const wordsA = new Set(a.toLowerCase().replace(/[^a-z0-9äöüß\s-]/g, "").split(/\s+/).filter(w => w.length > 2));
  const wordsB = new Set(b.toLowerCase().replace(/[^a-z0-9äöüß\s-]/g, "").split(/\s+/).filter(w => w.length > 2));
  if (wordsA.size === 0 || wordsB.size === 0) return 0;
  let intersection = 0;
  for (const w of wordsA) { if (wordsB.has(w)) intersection++; }
  return intersection / Math.min(wordsA.size, wordsB.size);
}

export const CONTRADICTION_SKIP_PREFIXES = [
  "[Scout] Scout Research",
  "[Sentinel] Sentinel Alert",
  "[Sentinel] SENTINEL ALERT",
  "[Cortex] Widerspruch gefunden",
  "[Cortex] Cortex Review",
  "[Scribe] Scribe",
  "[Visor] Visor",
  "signal:",
];

export function checkContradictions(newMemory: { id: string; type: string; title: string; content: string }): Contradiction[] {
  const found: Contradiction[] = [];
  const { id, type, title, content } = newMemory;

  if (CONTRADICTION_SKIP_PREFIXES.some(p => title.startsWith(p))) {
    return found;
  }

  // Strategy 1: Same-Title-Different-Content
  const sameTitleMemories = db.prepare(`
    SELECT id, title, content, type FROM memories
    WHERE type = ? AND id != ?
      AND (expires_at IS NULL OR expires_at > datetime('now'))
    ORDER BY updated_at DESC LIMIT 50
  `).all(type, id) as any[];

  for (const existing of sameTitleMemories) {
    if (existing.title.toLowerCase() === title.toLowerCase()) {
      const overlap = wordOverlap(content, existing.content);
      if (overlap < 0.5 && content.length > 50 && existing.content.length > 50) {
        found.push({
          memory_a_id: id,
          memory_b_id: existing.id,
          type: "content_conflict",
          description: `Same title "${title}" (type: ${type}) but significantly different content (${Math.round(overlap * 100)}% overlap)`,
          severity: overlap < 0.2 ? "high" : "medium",
        });
      }
    }
  }

  // Strategy 2: Keyword Overlap with Conflicting Facts
  const keywords = title.split(/\s+/)
    .filter(w => w.length > 2)
    .map(w => `"${w.replace(/["\\']/g, "")}"`)
    .slice(0, 5)
    .join(" OR ");

  if (keywords) {
    let ftsResults: any[] = [];
    try {
      ftsResults = db.prepare(`
        SELECT m.id, m.title, m.content, m.type
        FROM memories_fts fts
        JOIN memories m ON m.rowid = fts.rowid
        WHERE memories_fts MATCH ?
          AND m.id != ?
          AND (m.expires_at IS NULL OR m.expires_at > datetime('now'))
        LIMIT 20
      `).all(keywords, id) as any[];
    } catch (err) {
      console.warn(`[contradictions] FTS query failed for keyword check: ${err instanceof Error ? err.message : err}`);
    }

    for (const existing of ftsResults) {
      if (found.some(f => f.memory_b_id === existing.id)) continue;
      const overlap = wordOverlap(content, existing.content);
      if (overlap > 0.3) {
        const newPorts = extractPorts(content);
        const existingPorts = extractPorts(existing.content);
        const sharedPorts = newPorts.filter(p => existingPorts.includes(p));

        if (sharedPorts.length > 0 && existing.type === "service" && type === "service" && existing.title !== title) {
          for (const port of sharedPorts) {
            found.push({
              memory_a_id: id,
              memory_b_id: existing.id,
              type: "port_conflict",
              description: `Port ${port} claimed by both "${title}" and "${existing.title}"`,
              severity: "high",
            });
          }
        }

        const newUrls = extractUrls(content);
        const existingUrls = extractUrls(existing.content);
        if (newUrls.length > 0 && existingUrls.length > 0 && overlap > 0.5) {
          const urlsMatch = newUrls.some(u => existingUrls.includes(u));
          if (!urlsMatch && existing.title.toLowerCase().includes(title.toLowerCase().split(" ")[0])) {
            found.push({
              memory_a_id: id,
              memory_b_id: existing.id,
              type: "url_conflict",
              description: `Different URLs for related entries: "${title}" vs "${existing.title}"`,
              severity: "medium",
            });
          }
        }

        const newStatus = extractStatusKeywords(content);
        const existingStatus = extractStatusKeywords(existing.content);
        if (newStatus.positive.length > 0 && existingStatus.negative.length > 0 && overlap > 0.4) {
          found.push({
            memory_a_id: id,
            memory_b_id: existing.id,
            type: "status_conflict",
            description: `Status conflict for "${title}": new says ${newStatus.positive.join("/")} but "${existing.title}" says ${existingStatus.negative.join("/")}`,
            severity: "medium",
          });
        } else if (newStatus.negative.length > 0 && existingStatus.positive.length > 0 && overlap > 0.4) {
          found.push({
            memory_a_id: id,
            memory_b_id: existing.id,
            type: "status_conflict",
            description: `Status conflict for "${title}": new says ${newStatus.negative.join("/")} but "${existing.title}" says ${existingStatus.positive.join("/")}`,
            severity: "medium",
          });
        }
      }
    }
  }

  // Strategy 3: Pattern-Based Detection
  const newPorts = extractPorts(content);
  if (newPorts.length > 0 && type === "service") {
    for (const port of newPorts) {
      const portConflicts = db.prepare(`
        SELECT id, title, content FROM memories
        WHERE type = 'service' AND id != ?
          AND content LIKE ?
          AND (expires_at IS NULL OR expires_at > datetime('now'))
      `).all(id, `%${port}%`) as any[];

      for (const existing of portConflicts) {
        if (found.some(f => f.memory_b_id === existing.id && f.type === "port_conflict")) continue;
        const existingPorts = extractPorts(existing.content);
        if (existingPorts.includes(port) && existing.title.toLowerCase() !== title.toLowerCase()) {
          found.push({
            memory_a_id: id,
            memory_b_id: existing.id,
            type: "port_conflict",
            description: `Port ${port} claimed by both "${title}" and "${existing.title}"`,
            severity: "high",
          });
        }
      }
    }
  }

  // 3b: Decision reversals
  const newDecisions = extractDecisions(content);
  if (newDecisions.length > 0) {
    const decisionMemories = db.prepare(`
      SELECT id, title, content FROM memories
      WHERE id != ?
        AND (type IN ('lesson', 'feedback', 'note', 'project'))
        AND (expires_at IS NULL OR expires_at > datetime('now'))
        AND (content LIKE '%entschied%' OR content LIKE '%decided%' OR content LIKE '%decision%'
             OR content LIKE '%wir machen%' OR content LIKE '%wir nutzen%' OR content LIKE '%we use%')
      ORDER BY updated_at DESC LIMIT 30
    `).all(id) as any[];

    for (const existing of decisionMemories) {
      const existingDecisions = extractDecisions(existing.content);
      for (const nd of newDecisions) {
        for (const ed of existingDecisions) {
          const topicOverlap = wordOverlap(nd, ed);
          if (topicOverlap > 0.4) {
            const hasNegation = (text: string) => /\b(nicht|not|kein|never|nie|stop|remove|statt|instead)\b/i.test(text);
            if (hasNegation(nd) !== hasNegation(ed)) {
              found.push({
                memory_a_id: id,
                memory_b_id: existing.id,
                type: "decision_reversal",
                description: `Possible decision reversal: "${nd.slice(0, 80)}" vs "${ed.slice(0, 80)}"`,
                severity: "medium",
              });
            }
          }
        }
      }
    }
  }

  return found;
}

export function persistContradictions(contradictions: Contradiction[]): any[] {
  const inserted: any[] = [];
  const persist = db.transaction(() => {
    for (const c of contradictions) {
      const existing = stmts.getExistingContradiction.get(c.memory_a_id, c.memory_b_id, c.type) as any;
      const existingReverse = stmts.getExistingContradiction.get(c.memory_b_id, c.memory_a_id, c.type) as any;
      if (existing || existingReverse) continue;
      const row = stmts.insertContradiction.get(c.memory_a_id, c.memory_b_id, c.type, c.description, c.severity) as any;
      inserted.push(row);
    }
  });
  persist();
  return inserted;
}

// ─── Urgency Keywords ───────────────────────────────────────────
export const URGENCY_KEYWORDS = /\b(dringend|blocker|kritisch|down|kaputt|fehler|ausfall|sofort|urgent|critical|broken|emergency|notfall)\b/i;

// ─── Entity Graph Helpers ───────────────────────────────────────
export const ENTITY_TYPES = ["person", "service", "project", "organization", "technology", "device", "domain", "ip"] as const;
export const ENTITY_RELATION_TYPES = ["uses", "manages", "deployed_on", "connects_to", "part_of", "created_by"] as const;

const ENTITY_PATTERNS: { type: string; regex: RegExp; normalize?: (m: string) => string }[] = [
  { type: "ip", regex: /\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/g },
  { type: "domain", regex: /\b([a-z0-9][\w-]*\.(?:local|lan|de|com|net|org|io))\b/gi, normalize: (m) => m.toLowerCase() },
  { type: "service", regex: /\b(BrainDB|Docmost|Grafana|Prometheus|Pi-hole|Cloudflare|Synapse|Matrix|Nextcloud|Paperless|InvoiceNinja|Vaultwarden|SpiderFoot|Ollama|NPM|Nginx|Traefik|UniFi|Portainer|Gitea|Bitwarden)\b/gi, normalize: (m) => m.charAt(0).toUpperCase() + m.slice(1) },
  { type: "project", regex: /\b(BrainDB|Brain Dashboard)\b/gi },
  { type: "person", regex: /\b(admin)\b/gi },
  { type: "technology", regex: /\b(Docker|Kubernetes|SQLite|PostgreSQL|FastAPI|Streamlit|Whisper|PyAnnote|Ollama|Mistral|Claude|TypeScript|Python|Rust|React|Astro|Node\.js|Hono|Redis|FTS5|WAL)\b/gi },
  { type: "device", regex: /\b(Unraid|GPU-PC|MacBook|Pi Zero|Pineapple TETRA|Synology|Nautiz X2|Raspberry Pi)\b/gi },
];

export function extractEntitiesFromText(text: string): { name: string; type: string; context: string }[] {
  const results: { name: string; type: string; context: string }[] = [];
  const seen = new Set<string>();

  for (const { type, regex, normalize } of ENTITY_PATTERNS) {
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(text)) !== null) {
      let name = match[1] || match[0];
      if (normalize) name = normalize(name);
      const key = `${name.toLowerCase()}:${type}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const start = Math.max(0, match.index - 40);
      const end = Math.min(text.length, match.index + name.length + 40);
      const context = text.slice(start, end).trim();
      results.push({ name, type, context });
    }
  }

  return results;
}

export function upsertEntitiesForMemory(memoryId: string, text: string): { entities: any[]; relations: any[] } {
  const extracted = extractEntitiesFromText(text);
  if (extracted.length === 0) return { entities: [], relations: [] };

  const upserted: any[] = [];
  const relations: any[] = [];

  const doUpsert = db.transaction(() => {
    for (const { name, type, context } of extracted) {
      const entity = stmts.upsertEntity.get(name, type, "[]", "{}") as any;
      stmts.linkEntityMemory.run(entity.id, memoryId, context);
      upserted.push(entity);
    }

    if (upserted.length >= 2) {
      for (let i = 0; i < upserted.length; i++) {
        for (let j = i + 1; j < upserted.length; j++) {
          const a = upserted[i];
          const b = upserted[j];
          const aExt = extracted[i];
          const bExt = extracted[j];

          let relType = "connects_to";
          if (aExt.type === "service" && bExt.type === "ip") relType = "deployed_on";
          else if (bExt.type === "service" && aExt.type === "ip") relType = "deployed_on";
          else if (aExt.type === "person" && bExt.type === "project") relType = "manages";
          else if (bExt.type === "person" && aExt.type === "project") relType = "manages";
          else if (aExt.type === "service" && bExt.type === "technology") relType = "uses";
          else if (bExt.type === "service" && aExt.type === "technology") relType = "uses";
          else if (aExt.type === "service" && bExt.type === "device") relType = "deployed_on";
          else if (bExt.type === "service" && aExt.type === "device") relType = "deployed_on";
          else if (aExt.type === "project" && bExt.type === "technology") relType = "uses";
          else if (bExt.type === "project" && aExt.type === "technology") relType = "uses";
          else if (aExt.type === "domain" && bExt.type === "service") relType = "connects_to";

          let srcId = a.id, tgtId = b.id;
          if ((relType === "deployed_on" && bExt.type === "service") ||
              (relType === "manages" && bExt.type === "person") ||
              (relType === "uses" && bExt.type === "service")) {
            srcId = b.id;
            tgtId = a.id;
          }

          try {
            const rel = stmts.upsertEntityRelation.get(srcId, tgtId, relType, `co-occurrence in memory ${memoryId}`) as any;
            if (rel) relations.push(rel);
          } catch { /* ignore unique constraint violations */ }
        }
      }
    }
  });
  doUpsert();

  return { entities: upserted, relations };
}

// ─── Embedding Helpers ──────────────────────────────────────────
export const EMBED_MODEL = "mxbai-embed-large";

let _embeddingCache: Map<string, { vec: Float32Array; meta: any }> | null = null;
let _embeddingCacheAge = 0;
const EMBEDDING_CACHE_TTL = 60_000;

export function getEmbeddingCache(): Map<string, { vec: Float32Array; meta: any }> {
  if (_embeddingCache && Date.now() - _embeddingCacheAge < EMBEDDING_CACHE_TTL) return _embeddingCache;
  const rows = stmts.getEmbeddingsByModel.all(EMBED_MODEL) as any[];
  _embeddingCache = new Map();
  for (const row of rows) {
    const buf = row.vector as Buffer;
    const vec = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
    _embeddingCache.set(row.memory_id, { vec, meta: row });
  }
  _embeddingCacheAge = Date.now();
  return _embeddingCache;
}

export function invalidateEmbeddingCache() {
  _embeddingCache = null;
}

export function contentHash(title: string, content: string): string {
  const str = `${title}:${content.slice(0, 500)}`;
  let h = 0;
  for (let i = 0; i < str.length; i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  return h.toString(36);
}

export function cosineSim(a: number[], b: number[]): number {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB) || 1);
}

export async function getOllamaEmbedding(texts: string | string[]): Promise<number[][]> {
  const input = Array.isArray(texts) ? texts : [texts];
  const res = await fetch(`${OLLAMA_URL}/api/embed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: EMBED_MODEL, input }),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}`);
  const data = await res.json() as any;
  return data.embeddings;
}

export function vectorToBlob(vec: number[]): Buffer {
  const buf = Buffer.alloc(vec.length * 4);
  for (let i = 0; i < vec.length; i++) buf.writeFloatLE(vec[i], i * 4);
  return buf;
}

export function blobToVector(blob: Buffer): number[] {
  const vec: number[] = [];
  for (let i = 0; i < blob.length; i += 4) vec.push(blob.readFloatLE(i));
  return vec;
}

// ─── Matrix Outgoing Webhooks ───────────────────────────────────
const MATRIX_HOMESERVER = process.env.MATRIX_HOMESERVER || "http://localhost:8008";
const MATRIX_TOKEN = process.env.MATRIX_TOKEN || "";
const MATRIX_ROOM_ID = process.env.MATRIX_ROOM_ID || "";

async function sendMatrixMessage(roomId: string, message: string): Promise<boolean> {
  if (!MATRIX_TOKEN || !roomId) {
    console.log("[matrix] Skipping notification — MATRIX_TOKEN or MATRIX_ROOM_ID not set");
    return false;
  }
  try {
    const txnId = `braindb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const res = await fetch(
      `${MATRIX_HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.text/${txnId}`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${MATRIX_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          msgtype: "m.text",
          body: message,
          format: "org.matrix.custom.html",
          formatted_body: `<pre>${message.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</pre>`,
        }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) {
      const err = await res.text().catch(() => "");
      console.error(`[matrix] Send failed: ${res.status} ${err}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[matrix] Send error: ${err instanceof Error ? err.message : err}`);
    return false;
  }
}

export function sendMatrixNotification(message: string): void {
  if (!MATRIX_TOKEN || !MATRIX_ROOM_ID) return;
  sendMatrixMessage(MATRIX_ROOM_ID, message).catch(() => {});
}

// Log matrix status at import time — never log the token itself
if (MATRIX_TOKEN && MATRIX_ROOM_ID) {
  console.log(`[matrix] Outgoing webhooks ENABLED → room ${MATRIX_ROOM_ID}`);
} else {
  console.log("[matrix] Outgoing webhooks DISABLED — set MATRIX_TOKEN + MATRIX_ROOM_ID env vars");
}

// ─── Mistral API Config ────────────────────────────────────────
export const MISTRAL_API_URL = "https://api.mistral.ai/v1/chat/completions";
export const MISTRAL_API_KEY = process.env.MISTRAL_API_KEY || "";

// ─── Webhook Secret ─────────────────────────────────────────────
export const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "";
