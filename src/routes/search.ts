/**
 * Search routes: FTS5 search, semantic search, embeddings, hybrid search
 */
import { Hono } from "hono";
import {
  db, stmts, VALID_TYPES, sanitizeFtsQuery, clampInt,
  EMBED_MODEL, getEmbeddingCache, invalidateEmbeddingCache,
  contentHash, cosineSim, getOllamaEmbedding, vectorToBlob, blobToVector,
  OLLAMA_URL,
} from "./shared.js";

const app = new Hono();

// ─── Semantic Search (with Embedding Cache) ──────────────────────
app.post("/semantic-search", async (c) => {
  const body = await c.req.json();
  const query = String(body.query || "").trim();
  const limit = clampInt(body.limit, 1, 50, 10);

  if (!query) return c.json({ error: "query required" }, 400);

  let queryEmbedding: number[];
  try {
    const embeddings = await getOllamaEmbedding(query);
    queryEmbedding = embeddings[0];
  } catch (err: any) {
    return c.json({ error: `Ollama unavailable: ${err.message}`, fallback: "use /recall for keyword search" }, 503);
  }

  const cached = stmts.getEmbeddingsByModel.all(EMBED_MODEL) as any[];

  const allMemories = db
    .prepare("SELECT id, title, type, content, tags, importance, access_count, updated_at FROM memories WHERE (expires_at IS NULL OR expires_at > datetime('now')) AND type != 'note'")
    .all() as any[];
  const cachedIds = new Set(cached.map((e: any) => e.memory_id));
  const uncached = allMemories.filter(m => !cachedIds.has(m.id));

  let newlyCached = 0;
  for (let i = 0; i < uncached.length; i += 50) {
    const batch = uncached.slice(i, i + 50);
    const texts = batch.map(m => `${m.title}. ${m.content.slice(0, 500)}`);
    try {
      const embeddings = await getOllamaEmbedding(texts);
      const store = db.transaction(() => {
        for (let j = 0; j < batch.length; j++) {
          const hash = contentHash(batch[j].title, batch[j].content);
          stmts.upsertEmbedding.run(batch[j].id, EMBED_MODEL, vectorToBlob(embeddings[j]), embeddings[j].length, hash);
          newlyCached++;
        }
      });
      store();
      invalidateEmbeddingCache();
    } catch (err) {
      console.warn(`[semantic-search] Embedding batch failed (batch starting at ${i}): ${err instanceof Error ? err.message : err}`);
      break;
    }
  }

  const allCached = stmts.getEmbeddingsByModel.all(EMBED_MODEL) as any[];

  const scored = allCached.map((row: any) => ({
    id: row.memory_id, title: row.title, type: row.type,
    content: row.content, tags: row.tags, importance: row.importance,
    access_count: row.access_count, updated_at: row.updated_at,
    semantic_score: cosineSim(queryEmbedding, blobToVector(row.vector)),
  }));

  scored.sort((a, b) => b.semantic_score - a.semantic_score);
  const results = scored.slice(0, limit);

  const trackAccess = db.transaction(() => {
    for (const r of results) {
      stmts.incrementAccess.run(r.id);
      stmts.logAccess.run(r.id, `semantic: ${query}`);
    }
  });
  trackAccess();

  return c.json({
    results, total: results.length, query, method: "semantic",
    cache: { total: allCached.length, newly_cached: newlyCached },
  });
});

// ─── Hybrid Search (FTS5 + Semantic + RRF Fusion) ────────────────
async function handleHybridSearch(query: string, limit: number) {
  const k = 60;

  const ftsQuery = sanitizeFtsQuery(query);
  let ftsResults: any[] = [];
  try {
    ftsResults = stmts.search.all(ftsQuery, 30) as any[];
  } catch (err) {
    console.warn(`[hybrid-search] FTS query failed: ${err instanceof Error ? err.message : err}`);
  }

  let semanticResults: any[] = [];
  try {
    const embeddings = await getOllamaEmbedding(query);
    const queryEmb = embeddings[0];

    const cache = getEmbeddingCache();

    if (cache.size > 0) {
      const queryVec = new Float32Array(queryEmb);
      const scored: Array<{ id: string; meta: any; score: number }> = [];
      for (const [memId, entry] of cache) {
        let dot = 0, normA = 0, normB = 0;
        for (let i = 0; i < queryVec.length; i++) {
          dot += queryVec[i] * entry.vec[i];
          normA += queryVec[i] * queryVec[i];
          normB += entry.vec[i] * entry.vec[i];
        }
        const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB) || 1);
        scored.push({ id: memId, meta: entry.meta, score: sim });
      }
      scored.sort((a, b) => b.score - a.score);
      semanticResults = scored.slice(0, 30).map(s => ({
        id: s.id, title: s.meta.title, type: s.meta.type,
        tags: s.meta.tags, importance: s.meta.importance,
        access_count: s.meta.access_count, updated_at: s.meta.updated_at,
        semantic_score: s.score,
      }));
    }
  } catch (err) {
    console.warn(`[hybrid-search] Semantic search unavailable (Ollama): ${err instanceof Error ? err.message : err}`);
  }

  let handoverFtsResults: any[] = [];
  try {
    handoverFtsResults = (stmts.searchHandovers.all(ftsQuery, 15) as any[]).map((h: any) => ({
      ...h,
      source: "handover",
      type: "handover",
      title: `[Handover] ${h.project}: ${h.summary.slice(0, 80)}`,
      next_steps: JSON.parse(h.next_steps || "[]"),
      blockers: JSON.parse(h.blockers || "[]"),
      files_touched: JSON.parse(h.files_touched || "[]"),
    }));
  } catch (err) {
    console.warn(`[hybrid-search] Handover FTS failed: ${err instanceof Error ? err.message : err}`);
  }

  const scores = new Map<string, { score: number; memory: any }>();

  ftsResults.forEach((m, rank) => {
    const rrf = 1 / (k + rank + 1);
    const existing = scores.get(m.id);
    if (existing) existing.score += rrf;
    else scores.set(m.id, { score: rrf, memory: m });
  });

  semanticResults.forEach((m, rank) => {
    const rrf = 1 / (k + rank + 1);
    const existing = scores.get(m.id);
    if (existing) existing.score += rrf;
    else scores.set(m.id, { score: rrf, memory: m });
  });

  handoverFtsResults.forEach((h, rank) => {
    const rrf = 1 / (k + rank + 1);
    const key = `handover:${h.id}`;
    const existing = scores.get(key);
    if (existing) existing.score += rrf;
    else scores.set(key, { score: rrf, memory: h });
  });

  const fused = Array.from(scores.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => ({ ...s.memory, hybrid_score: s.score }));

  const trackAccess = db.transaction(() => {
    for (const r of fused) {
      if (r.source !== "handover") {
        stmts.incrementAccess.run(r.id);
        stmts.logAccess.run(r.id, `hybrid: ${query}`);
      }
    }
  });
  trackAccess();

  return {
    results: fused,
    total: fused.length,
    query,
    method: semanticResults.length > 0 ? "hybrid" : "fts-only",
    fts_count: ftsResults.length,
    semantic_count: semanticResults.length,
    handover_count: handoverFtsResults.length,
  };
}

app.get("/hybrid-search", async (c) => {
  const query = String(c.req.query("q") || c.req.query("query") || "").trim();
  const limit = clampInt(c.req.query("limit"), 1, 50, 10);
  if (!query) return c.json({ error: "query required (q=...)" }, 400);
  return c.json(await handleHybridSearch(query, limit));
});

app.post("/hybrid-search", async (c) => {
  const body = await c.req.json();
  const query = String(body.query || "").trim();
  const limit = clampInt(body.limit, 1, 50, 10);
  if (!query) return c.json({ error: "query required" }, 400);
  return c.json(await handleHybridSearch(query, limit));
});

// ─── Embedding Management ────────────────────────────────────────
app.post("/embeddings/reindex", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const batchSize = clampInt((body as any).batch_size, 10, 200, 50);

  const uncached = db.prepare(`
    SELECT m.id, m.title, m.content FROM memories m
    LEFT JOIN embeddings e ON e.memory_id = m.id AND e.model = ?
    WHERE (m.expires_at IS NULL OR m.expires_at > datetime('now'))
      AND m.type != 'note'
      AND e.memory_id IS NULL
    LIMIT ?
  `).all(EMBED_MODEL, batchSize) as any[];

  if (uncached.length === 0) {
    const stats = stmts.embeddingStats.all() as any[];
    return c.json({ action: "up_to_date", cached: stats, newly_indexed: 0 });
  }

  const texts = uncached.map((m: any) => `${m.title}. ${m.content.slice(0, 500)}`);
  let indexed = 0;

  try {
    const embeddings = await getOllamaEmbedding(texts);
    const store = db.transaction(() => {
      for (let i = 0; i < uncached.length; i++) {
        const hash = contentHash(uncached[i].title, uncached[i].content);
        stmts.upsertEmbedding.run(uncached[i].id, EMBED_MODEL, vectorToBlob(embeddings[i]), embeddings[i].length, hash);
        indexed++;
      }
    });
    store();
    invalidateEmbeddingCache();
  } catch (err: any) {
    return c.json({ error: `Ollama: ${err.message}`, indexed_before_error: indexed }, 503);
  }

  const stats = stmts.embeddingStats.all() as any[];
  return c.json({ action: "indexed", newly_indexed: indexed, remaining: uncached.length - indexed, cache: stats });
});

app.get("/embeddings/stats", (c) => {
  const stats = stmts.embeddingStats.all() as any[];
  const total = (stmts.total.get() as any).total;
  const noteCount = db.prepare("SELECT COUNT(*) as c FROM memories WHERE type = 'note' AND (expires_at IS NULL OR expires_at > datetime('now'))").get() as any;
  const indexable = total - (noteCount?.c || 0);
  return c.json({
    models: stats,
    indexable_memories: indexable,
    coverage: stats.length > 0 ? `${Math.round(((stats[0] as any).count / indexable) * 100)}%` : "0%",
  });
});

export default app;
