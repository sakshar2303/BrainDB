/**
 * Graph routes: Knowledge graph, entities, relations, contradictions, webhooks
 */
import { Hono } from "hono";
import {
  db, stmts, VALID_TYPES, VALID_RELATIONS, clampInt,
  checkContradictions, persistContradictions,
  ENTITY_TYPES, extractEntitiesFromText, upsertEntitiesForMemory,
  sendMatrixNotification,
  MISTRAL_API_URL, MISTRAL_API_KEY, OLLAMA_URL, WEBHOOK_SECRET,
} from "./shared.js";

const app = new Hono();

// ─── Relations: Link ─────────────────────────────────────────────
app.post("/link", async (c) => {
  const body = await c.req.json();
  const { from_id, to_id, relation } = body;

  if (!from_id || !to_id || !relation) return c.json({ error: "from_id, to_id, relation required" }, 400);
  if (!VALID_RELATIONS.includes(relation)) return c.json({ error: `invalid relation. Valid: ${VALID_RELATIONS.join(", ")}` }, 400);

  const fromMem = stmts.getById.get(from_id) as any;
  const toMem = stmts.getById.get(to_id) as any;
  if (!fromMem) return c.json({ error: `from_id ${from_id} not found` }, 404);
  if (!toMem) return c.json({ error: `to_id ${to_id} not found` }, 404);

  stmts.addRelation.run(from_id, to_id, relation);
  return c.json({ action: "linked", from: fromMem.title, to: toMem.title, relation });
});

app.delete("/link", async (c) => {
  const body = await c.req.json();
  const { from_id, to_id, relation } = body;
  if (!from_id || !to_id || !relation) return c.json({ error: "from_id, to_id, relation required" }, 400);

  stmts.removeRelation.run(from_id, to_id, relation);
  return c.json({ action: "unlinked" });
});

// ─── Relations: Graph (Memory-level, legacy) ─────────────────────
app.get("/graph/memory", (c) => {
  try {
    const limit = clampInt(c.req.query("limit"), 1, 1000, 200);
    const allEdges = stmts.getGraph.all() as any[];
    const edges = allEdges.slice(0, limit);
    const nodeSet = new Set<string>();
    for (const e of edges) { nodeSet.add(e.from_id); nodeSet.add(e.to_id); }
    return c.json({ nodes: nodeSet.size, edges: edges.length, total_edges: allEdges.length, data: edges });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : "graph query failed" }, 500);
  }
});

app.get("/graph/memory/:id", (c) => {
  const id = c.req.param("id");
  const mem = stmts.getById.get(id) as any;
  if (!mem) return c.json({ error: "not found" }, 404);

  const outgoing = stmts.getRelationsFrom.all(id) as any[];
  const incoming = stmts.getRelationsTo.all(id) as any[];

  return c.json({ memory: { id: mem.id, title: mem.title, type: mem.type }, outgoing, incoming });
});

// ─── Knowledge Graph (Entity-level) ─────────────────────────────
app.get("/graph", (c) => {
  try {
    const limit = clampInt(c.req.query("limit"), 1, 2000, 500);
    const type = c.req.query("type");

    let entities: any[];
    if (type) {
      entities = stmts.getEntitiesByType.all(type, limit) as any[];
    } else {
      entities = stmts.getAllEntities.all(limit) as any[];
    }

    const allRelations = stmts.getAllEntityRelations.all(limit * 2) as any[];
    const entityIds = new Set(entities.map((e: any) => e.id));
    const filteredRelations = allRelations.filter((r: any) =>
      entityIds.has(r.source_entity_id) && entityIds.has(r.target_entity_id)
    );

    const nodes = entities.map((e: any) => ({
      id: e.id,
      label: e.name,
      type: e.type,
      mentions: e.mention_count,
      size: Math.min(50, 10 + Math.log(e.mention_count + 1) * 8),
    }));

    const edges = filteredRelations.map((r: any) => ({
      source: r.source_entity_id,
      target: r.target_entity_id,
      label: r.relation_type,
      weight: r.weight,
    }));

    const totalEntities = (db.prepare("SELECT COUNT(*) as c FROM entities").get() as any)?.c ?? 0;
    const totalRelations = (stmts.entityRelationCount.get() as any)?.count ?? 0;
    const topEntities = (stmts.getAllEntities.all(10) as any[]).map((e: any) => ({
      name: e.name, type: e.type, mentions: e.mention_count,
    }));

    return c.json({
      nodes, edges,
      stats: {
        total_entities: totalEntities,
        total_relations: totalRelations,
        nodes_returned: nodes.length,
        edges_returned: edges.length,
        top_entities: topEntities,
      },
    });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : "graph query failed" }, 500);
  }
});

app.get("/graph/entity/:id", (c) => {
  const id = c.req.param("id");
  const entity = stmts.getEntity.get(id) as any;
  if (!entity) return c.json({ error: "entity not found" }, 404);

  const mentions = stmts.getEntityMentions.all(id, 50) as any[];
  const outgoing = stmts.getEntityRelationsFrom.all(id) as any[];
  const incoming = stmts.getEntityRelationsTo.all(id) as any[];

  return c.json({
    entity: {
      ...entity,
      aliases: JSON.parse(entity.aliases || "[]"),
      profile: JSON.parse(entity.profile || "{}"),
    },
    relations: {
      outgoing: outgoing.map((r: any) => ({
        id: r.id, relation: r.relation_type, weight: r.weight,
        target: { id: r.target_entity_id, name: r.target_name, type: r.target_type, mentions: r.target_mentions },
      })),
      incoming: incoming.map((r: any) => ({
        id: r.id, relation: r.relation_type, weight: r.weight,
        source: { id: r.source_entity_id, name: r.source_name, type: r.source_type, mentions: r.source_mentions },
      })),
    },
    mentions: mentions.map((m: any) => ({
      memory_id: m.id, title: m.title, type: m.type, context: m.context, created_at: m.created_at,
    })),
  });
});

app.get("/graph/search", (c) => {
  const q = c.req.query("q");
  const limit = clampInt(c.req.query("limit"), 1, 100, 20);
  if (!q) return c.json({ error: "q query param required" }, 400);

  const escaped = q.replace(/[%_\\]/g, "\\$&");
  const pattern = `%${escaped}%`;
  const results = stmts.searchEntities.all(pattern, pattern, limit) as any[];

  return c.json({
    results: results.map((e: any) => ({
      ...e,
      aliases: JSON.parse(e.aliases || "[]"),
      profile: JSON.parse(e.profile || "{}"),
    })),
    total: results.length,
    query: q,
  });
});

app.post("/graph/extract", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const batchSize = clampInt((body as any).batch_size, 10, 500, 100);

  const memories = db.prepare(`
    SELECT m.id, m.title, m.content FROM memories m
    WHERE (m.expires_at IS NULL OR m.expires_at > datetime('now'))
    ORDER BY m.updated_at DESC
    LIMIT ?
  `).all(batchSize) as any[];

  let totalEntities = 0;
  let totalRelations = 0;
  let processed = 0;

  for (const mem of memories) {
    const text = `${mem.title} ${mem.content}`;
    const result = upsertEntitiesForMemory(mem.id, text);
    totalEntities += result.entities.length;
    totalRelations += result.relations.length;
    processed++;
  }

  const stats = {
    total_entities: (db.prepare("SELECT COUNT(*) as c FROM entities").get() as any)?.c ?? 0,
    total_relations: (stmts.entityRelationCount.get() as any)?.count ?? 0,
    total_mentions: (db.prepare("SELECT COUNT(*) as c FROM entity_mentions").get() as any)?.c ?? 0,
  };

  return c.json({
    action: "extracted",
    memories_processed: processed,
    entities_found: totalEntities,
    relations_inferred: totalRelations,
    stats,
  });
});

app.get("/graph/neighbors/:id", (c) => {
  const id = c.req.param("id");
  const entity = stmts.getEntity.get(id) as any;
  if (!entity) return c.json({ error: "entity not found" }, 404);

  const neighbors = stmts.getEntityNeighbors.all(id, id, id) as any[];

  return c.json({
    entity: { id: entity.id, name: entity.name, type: entity.type },
    neighbors: neighbors.map((n: any) => ({
      id: n.id, name: n.name, type: n.type, mentions: n.mention_count,
      relation: n.relation_type, weight: n.weight, direction: n.direction,
    })),
    total: neighbors.length,
  });
});

// ─── Entity Deduplication ────────────────────────────────────────
function findEntityDuplicates(): { lname: string; ids: string; cnt: number }[] {
  return db.prepare(`
    SELECT LOWER(name) as lname, GROUP_CONCAT(id) as ids, COUNT(*) as cnt
    FROM entities
    GROUP BY LOWER(name)
    HAVING cnt > 1
  `).all() as any[];
}

function mergeEntityDuplicates(dryRun = false): { merged: number; before: number; after: number; details: any[] } {
  const before = (db.prepare("SELECT COUNT(*) as c FROM entities").get() as any)?.c ?? 0;
  const groups = findEntityDuplicates();
  const details: any[] = [];
  let merged = 0;

  if (dryRun) {
    for (const group of groups) {
      const ids = group.ids.split(",");
      const entities = ids.map(id =>
        db.prepare("SELECT id, name, type, mention_count FROM entities WHERE id = ?").get(id) as any
      ).filter(Boolean);
      entities.sort((a: any, b: any) => (b.mention_count ?? 0) - (a.mention_count ?? 0));
      const keeper = entities[0];
      const duplicates = entities.slice(1);
      details.push({
        canonical: { id: keeper.id, name: keeper.name, type: keeper.type, mentions: keeper.mention_count },
        duplicates: duplicates.map((d: any) => ({ id: d.id, name: d.name, type: d.type, mentions: d.mention_count })),
      });
      merged += duplicates.length;
    }
    return { merged, before, after: before - merged, details };
  }

  const merge = db.transaction(() => {
    for (const group of groups) {
      const ids = group.ids.split(",");
      const entities = ids.map(id =>
        db.prepare("SELECT id, name, type, mention_count, aliases FROM entities WHERE id = ?").get(id) as any
      ).filter(Boolean);
      entities.sort((a: any, b: any) => (b.mention_count ?? 0) - (a.mention_count ?? 0));
      const keeper = entities[0];
      const duplicates = entities.slice(1);

      const allAliases = new Set<string>();
      for (const e of entities) {
        try {
          const aliases = JSON.parse(e.aliases || "[]");
          aliases.forEach((a: string) => allAliases.add(a));
        } catch {}
        if (e.id !== keeper.id) {
          allAliases.add(e.name);
        }
      }
      allAliases.delete(keeper.name);

      for (const dup of duplicates) {
        db.prepare("UPDATE OR IGNORE entity_mentions SET entity_id = ? WHERE entity_id = ?").run(keeper.id, dup.id);
        db.prepare("DELETE FROM entity_mentions WHERE entity_id = ?").run(dup.id);
        db.prepare("UPDATE OR IGNORE entity_relations SET source_entity_id = ? WHERE source_entity_id = ?").run(keeper.id, dup.id);
        db.prepare("DELETE FROM entity_relations WHERE source_entity_id = ?").run(dup.id);
        db.prepare("UPDATE OR IGNORE entity_relations SET target_entity_id = ? WHERE target_entity_id = ?").run(keeper.id, dup.id);
        db.prepare("DELETE FROM entity_relations WHERE target_entity_id = ?").run(dup.id);
        db.prepare("UPDATE entities SET mention_count = mention_count + ? WHERE id = ?").run(dup.mention_count ?? 0, keeper.id);
        db.prepare("DELETE FROM entities WHERE id = ?").run(dup.id);
        merged++;
      }

      if (allAliases.size > 0) {
        db.prepare("UPDATE entities SET aliases = ? WHERE id = ?").run(JSON.stringify([...allAliases]), keeper.id);
      }

      details.push({
        canonical: { id: keeper.id, name: keeper.name, type: keeper.type },
        merged_count: duplicates.length,
      });
    }
  });
  merge();

  const after = (db.prepare("SELECT COUNT(*) as c FROM entities").get() as any)?.c ?? 0;
  return { merged, before, after, details };
}

app.get("/graph/dedup/preview", (c) => {
  const result = mergeEntityDuplicates(true);
  return c.json(result);
});

app.post("/graph/dedup", async (c) => {
  const result = mergeEntityDuplicates(false);
  console.log(`[dedup] Merged ${result.merged} duplicate entities (${result.before} → ${result.after})`);
  sendMatrixNotification(`🔗 Entity Dedup\n━━━━━━━━━━━━━━━━━━━━━━━\n${result.merged} Duplikate gemerged (${result.before} → ${result.after})`);
  return c.json(result);
});

// ─── Entities ────────────────────────────────────────────────────
app.get("/entities", (c) => {
  const type = c.req.query("type");
  const q = c.req.query("q");
  const limit = clampInt(c.req.query("limit"), 1, 100, 50);

  let results: any[];
  if (q) {
    const escaped = q.replace(/[%_\\]/g, "\\$&");
    const pattern = `%${escaped}%`;
    results = stmts.searchEntities.all(pattern, pattern, limit) as any[];
  } else if (type) {
    results = stmts.getEntitiesByType.all(type, limit) as any[];
  } else {
    results = stmts.getAllEntities.all(limit) as any[];
  }

  return c.json({
    entities: results.map((e: any) => ({
      ...e,
      aliases: JSON.parse(e.aliases || "[]"),
      profile: JSON.parse(e.profile || "{}"),
    })),
    total: results.length,
  });
});

app.get("/entities/:id", (c) => {
  const id = c.req.param("id");
  const entity = stmts.getEntity.get(id) as any;
  if (!entity) return c.json({ error: "not found" }, 404);

  const mentions = stmts.getEntityMentions.all(id, 50) as any[];

  return c.json({
    ...entity,
    aliases: JSON.parse(entity.aliases || "[]"),
    profile: JSON.parse(entity.profile || "{}"),
    mentions,
    mention_count: entity.mention_count,
  });
});

app.post("/entities", async (c) => {
  const body = await c.req.json();
  const name = String(body.name || "").trim();
  const type = String(body.type || "");
  const aliases = Array.isArray(body.aliases) ? body.aliases : [];
  const profile = body.profile || {};

  if (!name) return c.json({ error: "name required" }, 400);
  if (!ENTITY_TYPES.includes(type as any)) return c.json({ error: `type must be one of: ${ENTITY_TYPES.join(", ")}` }, 400);

  const result = stmts.upsertEntity.get(name, type, JSON.stringify(aliases), JSON.stringify(profile)) as any;

  return c.json({
    ...result,
    aliases: JSON.parse(result.aliases || "[]"),
    profile: JSON.parse(result.profile || "{}"),
    action: result.mention_count === 1 ? "created" : "updated",
  });
});

app.post("/entities/:id/link", async (c) => {
  const entityId = c.req.param("id");
  const body = await c.req.json();
  const memoryId = String(body.memory_id || "");
  const context = String(body.context || "").slice(0, 200);

  if (!memoryId) return c.json({ error: "memory_id required" }, 400);

  const entity = stmts.getEntity.get(entityId) as any;
  if (!entity) return c.json({ error: "entity not found" }, 404);

  const mem = stmts.getById.get(memoryId) as any;
  if (!mem) return c.json({ error: "memory not found" }, 404);

  stmts.linkEntityMemory.run(entityId, memoryId, context);
  return c.json({ action: "linked", entity_id: entityId, memory_id: memoryId });
});

app.post("/entities/extract", async (c) => {
  const body = await c.req.json();
  const text = String(body.text || "").trim();
  const memoryId = body.memory_id || null;
  if (!text) return c.json({ error: "text required" }, 400);

  if (memoryId) {
    const result = upsertEntitiesForMemory(memoryId, text);
    return c.json({
      extracted: result.entities.map((e: any) => ({
        name: e.name, type: e.type, entity_id: e.id, mention_count: e.mention_count,
      })),
      relations: result.relations.length,
      total: result.entities.length,
      memory_id: memoryId,
    });
  }

  const rawExtracted = extractEntitiesFromText(text);
  const upserted: any[] = [];
  const doUpsert = db.transaction(() => {
    for (const { name, type } of rawExtracted) {
      const entity = stmts.upsertEntity.get(name, type, "[]", "{}") as any;
      upserted.push({ name, type, entity_id: entity.id, mention_count: entity.mention_count });
    }
  });
  doUpsert();

  return c.json({ extracted: upserted, total: upserted.length, memory_id: null });
});

// ─── Contradictions ──────────────────────────────────────────────
app.get("/contradictions", (c) => {
  const status = c.req.query("status") || "open";
  const limit = clampInt(c.req.query("limit"), 1, 200, 50);

  let contradictions: any[];
  if (status === "all") {
    contradictions = stmts.getAllContradictions.all(limit) as any[];
  } else {
    contradictions = stmts.getOpenContradictions.all() as any[];
  }

  const stats = stmts.contradictionStats.all() as any[];

  return c.json({
    contradictions,
    total: contradictions.length,
    stats: Object.fromEntries(stats.map((s: any) => [s.status, s.count])),
  });
});

app.post("/contradictions/:id/resolve", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const agent = String(body.agent || body.resolved_by || "manual").trim();
  const winnerId = body.winner_id || null;
  const id = c.req.param("id");

  const result = stmts.resolveContradiction.get(agent, id) as any;
  if (!result) {
    const existing = stmts.getContradictionById.get(id) as any;
    if (!existing) return c.json({ error: "not found" }, 404);
    return c.json({ error: `contradiction already ${existing.status}` }, 409);
  }

  if (winnerId) {
    db.prepare("UPDATE contradictions SET winner_id = ? WHERE id = ?").run(winnerId, id);
    const loserId = winnerId === result.memory_a_id ? result.memory_b_id : result.memory_a_id;
    stmts.supersedeMemory.run(winnerId, loserId);
    console.log(`[contradiction] Resolved ${id}: winner=${winnerId}, loser=${loserId} (superseded)`);
  }

  return c.json({ action: "resolved", contradiction: { ...result, winner_id: winnerId } });
});

app.post("/contradictions/:id/dismiss", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const agent = String(body.agent || body.resolved_by || "manual").trim();
  const id = c.req.param("id");

  const result = stmts.dismissContradiction.get(agent, id) as any;
  if (!result) {
    const existing = stmts.getContradictionById.get(id) as any;
    if (!existing) return c.json({ error: "not found" }, 404);
    return c.json({ error: `contradiction already ${existing.status}` }, 409);
  }

  return c.json({ action: "dismissed", contradiction: result });
});

app.post("/contradictions/check", async (c) => {
  const body = await c.req.json();
  const id = String(body.id || "").trim();
  if (!id) return c.json({ error: "id required (memory ID to check)" }, 400);

  const mem = stmts.getById.get(id) as any;
  if (!mem) return c.json({ error: "memory not found" }, 404);

  const contradictions = checkContradictions({ id: mem.id, type: mem.type, title: mem.title, content: mem.content });
  const persisted = contradictions.length > 0 ? persistContradictions(contradictions) : [];

  return c.json({
    checked: mem.title,
    found: contradictions.length,
    persisted: persisted.length,
    contradictions: persisted,
  });
});

// ─── LLM-Verified Contradiction Detection ────────────────────────
app.post("/contradictions/verify", async (c) => {
  const body = await c.req.json();
  const contradictionId = String(body.id || "").trim();
  const agent = body.agent || "braindb-verifier";

  if (!contradictionId) return c.json({ error: "id required (contradiction ID to verify)" }, 400);

  const contradiction = stmts.getContradictionById.get(contradictionId) as any;
  if (!contradiction) return c.json({ error: "contradiction not found" }, 404);
  if (contradiction.status !== "open") return c.json({ error: "already resolved/dismissed" }, 409);

  const memA = stmts.getById.get(contradiction.memory_a_id) as any;
  const memB = stmts.getById.get(contradiction.memory_b_id) as any;
  if (!memA || !memB) return c.json({ error: "referenced memory not found" }, 404);

  const prompt = `You are a knowledge base consistency checker. Analyze TWO entries step by step.

ENTRY A — "${memA.title}" (type: ${memA.type}, updated: ${memA.updated_at}):
${memA.content.slice(0, 500)}

ENTRY B — "${memB.title}" (type: ${memB.type}, updated: ${memB.updated_at}):
${memB.content.slice(0, 500)}

A rule-based system flagged this as: "${contradiction.description}"
Conflict type: ${contradiction.type} | Severity: ${contradiction.severity}

Think step by step:
1. What specific claim does Entry A make?
2. What specific claim does Entry B make?
3. Do these claims DIRECTLY contradict each other (not just differ)?
4. Could both be true in different contexts (e.g. different time periods, environments)?
5. If contradictory, which entry is more likely current/correct based on timestamps?

Then respond ONLY with this JSON (no other text):
{"is_contradiction": true/false, "confidence": 0.0-1.0, "explanation": "one sentence", "resolution": "which is correct or how to resolve"}`;

  let llmResponse: any = null;
  let llmProvider = "";

  if (MISTRAL_API_KEY) {
    try {
      const res = await fetch(MISTRAL_API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${MISTRAL_API_KEY}` },
        body: JSON.stringify({
          model: "mistral-small-latest",
          messages: [
            { role: "system", content: "You are a knowledge base consistency checker. Respond ONLY with valid JSON." },
            { role: "user", content: prompt },
          ],
          max_tokens: 256,
          temperature: 0.1,
        }),
      });
      if (res.ok) {
        const data = await res.json() as any;
        const text = data.choices?.[0]?.message?.content || "";
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        if (jsonMatch) llmResponse = JSON.parse(jsonMatch[0]);
        llmProvider = "mistral";
      }
    } catch { /* Mistral unavailable */ }
  }

  if (!llmResponse) {
    try {
      const res = await fetch(`${OLLAMA_URL}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: process.env.OLLAMA_MODEL || "qwen2.5:14b",
          messages: [
            { role: "system", content: "You are a knowledge base consistency checker. Respond ONLY with valid JSON." },
            { role: "user", content: prompt },
          ],
          stream: false,
          options: { num_predict: 256, temperature: 0.1 },
        }),
      });
      if (res.ok) {
        const data = await res.json() as any;
        const text = data.message?.content || "";
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        if (jsonMatch) llmResponse = JSON.parse(jsonMatch[0]);
        llmProvider = "ollama";
      }
    } catch { /* Ollama unavailable */ }
  }

  if (!llmResponse) {
    return c.json({ error: "No LLM available for verification (set MISTRAL_API_KEY or ensure Ollama is running)" }, 503);
  }

  const isContradiction = llmResponse.is_contradiction === true;
  const confidence = typeof llmResponse.confidence === "number" ? llmResponse.confidence : 0.5;

  if (!isContradiction && confidence > 0.7) {
    stmts.dismissContradiction.run(`${agent} (LLM:${llmProvider})`, contradictionId);
  }

  return c.json({
    contradiction_id: contradictionId,
    llm_verdict: llmResponse,
    llm_provider: llmProvider,
    auto_action: !isContradiction && confidence > 0.7 ? "dismissed" : "none",
    status: !isContradiction && confidence > 0.7 ? "dismissed" : "open",
  });
});

// We need the API_KEY for internal calls in verify-all
const API_KEY = process.env.BRAINDB_API_KEY || "";

app.post("/contradictions/verify-all", async (c) => {
  const open = stmts.getOpenContradictions.all() as any[];
  if (open.length === 0) return c.json({ message: "no open contradictions", total: 0 });

  const results: any[] = [];
  let dismissed = 0;
  let confirmed = 0;

  for (const contradiction of open.slice(0, 10)) {
    try {
      const res = await app.request(
        new Request("http://localhost/contradictions/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {}) },
          body: JSON.stringify({ id: contradiction.id }),
        })
      );
      const result = await res.json();
      results.push({ id: contradiction.id, ...result });
      if (result.auto_action === "dismissed") dismissed++;
      else confirmed++;
    } catch { /* skip on error */ }
  }

  return c.json({
    checked: results.length,
    dismissed,
    confirmed_real: confirmed,
    remaining: Math.max(0, open.length - results.length),
    results,
  });
});

// ─── Webhooks ────────────────────────────────────────────────────
app.post("/webhook/:source", async (c) => {
  const source = c.req.param("source");

  // Webhook authentication — ALWAYS required. Set WEBHOOK_SECRET env to configure.
  if (!WEBHOOK_SECRET) {
    return c.json({ error: "webhooks disabled — WEBHOOK_SECRET not configured" }, 503);
  }
  const secret = c.req.header("X-Webhook-Secret");
  if (!secret || secret !== WEBHOOK_SECRET) {
    return c.json({ error: "invalid or missing webhook secret" }, 401);
  }

  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }

  let memoryId: string | null = null;
  let status = "processed";

  try {
    switch (source) {
      case "git": {
        const repo = body.repository?.name || body.repository?.full_name || "unknown-repo";
        const ref = body.ref || "unknown";
        const commits = Array.isArray(body.commits) ? body.commits : [];
        const commitSummary = commits
          .slice(0, 5)
          .map((c: any) => `- ${c.message?.split("\n")[0] || "no message"} (${c.author?.name || "unknown"})`)
          .join("\n");

        if (commits.length > 0) {
          const content = `Repository: ${repo}\nBranch: ${ref}\nCommits (${commits.length}):\n${commitSummary}`;
          const row = stmts.insert.get(
            "note", `Git Push: ${repo} (${commits.length} commits)`,
            content,
            JSON.stringify(["webhook", "git", repo]),
            2, "webhook-git", "webhook"
          ) as any;
          memoryId = row.id;
          try { if (memoryId) upsertEntitiesForMemory(memoryId, content); } catch {}
        }
        break;
      }

      case "grafana": {
        const alerts = Array.isArray(body.alerts) ? body.alerts : [];
        for (const alert of alerts.slice(0, 5)) {
          const labels = alert.labels || {};
          const annotations = alert.annotations || {};
          const alertName = labels.alertname || annotations.summary || "Grafana Alert";
          const content = `Alert: ${alertName}\nStatus: ${alert.status || "firing"}\nLabels: ${JSON.stringify(labels)}\nAnnotation: ${annotations.description || annotations.summary || ""}`;

          const row = stmts.insert.get(
            "issue", `[Grafana] ${alertName}`,
            content,
            JSON.stringify(["webhook", "grafana", "alert", alert.status || "firing"]),
            4, "webhook-grafana", "webhook"
          ) as any;
          memoryId = row.id;
          try { if (memoryId) upsertEntitiesForMemory(memoryId, content); } catch {}
        }
        break;
      }

      case "generic":
      default: {
        const title = String(body.title || `Webhook from ${source}`).trim();
        const content = String(body.content || JSON.stringify(body, null, 2)).trim();
        const type = VALID_TYPES.includes(body.type) ? body.type : "note";
        const importance = clampInt(body.importance, 1, 5, 3);
        const tags = Array.isArray(body.tags) ? body.tags : ["webhook", source];

        const row = stmts.insert.get(
          type, title, content,
          JSON.stringify(tags), importance,
          `webhook-${source}`, "webhook"
        ) as any;
        memoryId = row.id;
        try { if (memoryId) upsertEntitiesForMemory(memoryId, `${title} ${content}`); } catch {}
        break;
      }
    }
  } catch (err: any) {
    status = "error";
    console.error(`[webhook] ${source}: ${err.message}`);
  }

  stmts.insertWebhookLog.get(source, JSON.stringify(body).slice(0, 10000), memoryId, status);

  return c.json({ status, source, memory_id: memoryId });
});

app.get("/webhooks", (c) => {
  const limit = clampInt(c.req.query("limit"), 1, 200, 50);
  const logs = stmts.getWebhookLogs.all(limit) as any[];
  return c.json({
    logs: logs.map((l: any) => ({
      ...l,
      payload: l.payload ? JSON.parse(l.payload) : null,
    })),
    total: logs.length,
  });
});

export default app;
