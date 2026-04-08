/**
 * Memory routes: CRUD for memories (remember, recall, forget, decide, context, etc.)
 */
import { Hono } from "hono";
import {
  db, stmts, VALID_TYPES, sanitizeFtsQuery, clampInt,
  computeRecallMeta, checkContradictions, persistContradictions,
  upsertEntitiesForMemory, sendMatrixNotification, URGENCY_KEYWORDS,
  wordOverlap, CONTRADICTION_SKIP_PREFIXES, isValidMemoryType,
} from "./shared.js";

const app = new Hono();

// ─── Recall Handler (shared by GET and POST) ────────────────────
function recallHandler(query: string, type: string | undefined, limitVal: number) {
  const limit = clampInt(limitVal, 1, 100, 10);
  if (!query) return { error: "query required", status: 400 };
  if (type && !VALID_TYPES.includes(type)) return { error: `invalid type: ${type}`, status: 400 };

  const ftsQuery = sanitizeFtsQuery(query);
  let results: any[];
  try {
    results = type
      ? (stmts.searchByType.all(ftsQuery, type, limit * 2) as any[])
      : (stmts.search.all(ftsQuery, limit * 2) as any[]);
  } catch (err) {
    console.warn(`[recall] FTS query failed, falling back to LIKE: ${err instanceof Error ? err.message : err}`);
    const likeQuery = `%${query}%`;
    const sql = type
      ? `SELECT *, relevance_score(importance, updated_at, access_count) as relevance FROM memories WHERE (title LIKE ? OR content LIKE ?) AND type = ? AND (expires_at IS NULL OR expires_at > datetime('now')) AND superseded_by IS NULL AND valid_to IS NULL ORDER BY relevance DESC LIMIT ?`
      : `SELECT *, relevance_score(importance, updated_at, access_count) as relevance FROM memories WHERE (title LIKE ? OR content LIKE ?) AND (expires_at IS NULL OR expires_at > datetime('now')) AND superseded_by IS NULL AND valid_to IS NULL ORDER BY relevance DESC LIMIT ?`;
    results = type
      ? (db.prepare(sql).all(likeQuery, likeQuery, type, limit * 2) as any[])
      : (db.prepare(sql).all(likeQuery, likeQuery, limit * 2) as any[]);
  }

  // Filter out resolved contradiction losers
  const resolvedContradictions = stmts.getResolvedContradictionLosers.all() as any[];
  const contradictionLoserIds = new Set<string>();
  for (const c of resolvedContradictions) {
    if (c.winner_id) {
      if (c.winner_id === c.memory_a_id) contradictionLoserIds.add(c.memory_b_id);
      else if (c.winner_id === c.memory_b_id) contradictionLoserIds.add(c.memory_a_id);
    }
    if (c.resolved_by && c.resolved_by.startsWith("decision:")) {
      contradictionLoserIds.add(c.memory_a_id);
    }
  }

  results = results
    .filter((r: any) => !contradictionLoserIds.has(r.id))
    .slice(0, limit);

  // Also search handovers
  let handoverResults: any[] = [];
  if (!type) {
    try {
      handoverResults = (stmts.searchHandovers.all(ftsQuery, limit) as any[]).map((h: any) => ({
        ...h,
        source: "handover",
        type: "handover",
        next_steps: JSON.parse(h.next_steps || "[]"),
        blockers: JSON.parse(h.blockers || "[]"),
        files_touched: JSON.parse(h.files_touched || "[]"),
      }));
    } catch {
      const likeQuery = `%${query}%`;
      handoverResults = (stmts.searchHandoversLike.all(likeQuery, likeQuery, likeQuery, likeQuery, limit) as any[]).map((h: any) => ({
        ...h,
        source: "handover",
        type: "handover",
        next_steps: JSON.parse(h.next_steps || "[]"),
        blockers: JSON.parse(h.blockers || "[]"),
        files_touched: JSON.parse(h.files_touched || "[]"),
      }));
    }
  }

  const trackAccess = db.transaction(() => {
    for (const r of results) {
      stmts.incrementAccess.run(r.id);
      stmts.logAccess.run(r.id, query);
      stmts.updateIndexAccess.run(r.id);
    }
  });
  trackAccess();

  const enrichedResults = results.map((r: any) => {
    const idx = stmts.getIndexByMemoryId.get(r.id) as any;
    const enriched = {
      ...r,
      one_liner: idx?.one_liner || null,
      index_last_accessed: idx?.last_accessed || null,
    };
    return {
      ...enriched,
      _meta: {
        ...computeRecallMeta(enriched),
        superseded: enriched.superseded_by ? true : undefined,
        is_decision: enriched.type === "decision" ? true : undefined,
      },
    };
  });

  return {
    results: enrichedResults,
    handovers: handoverResults,
    total: enrichedResults.length + handoverResults.length,
    query,
  };
}

app.get("/recall", (c) => {
  const query = String(c.req.query("q") || c.req.query("query") || "").trim();
  const type = c.req.query("type");
  const limit = parseInt(c.req.query("limit") || "10");
  const result = recallHandler(query, type || undefined, limit);
  if (result.error) return c.json({ error: result.error }, result.status as any);
  return c.json(result);
});

app.post("/recall", async (c) => {
  const body = await c.req.json();
  const result = recallHandler(
    String(body.query || body.q || "").trim(),
    body.type,
    body.limit ?? 10
  );
  if (result.error) return c.json({ error: result.error }, result.status as any);
  return c.json(result);
});

// ─── Remember (Create/Update) ────────────────────────────────────
app.post("/remember", async (c) => {
  const body = await c.req.json();
  const type = String(body.type || "");
  const title = String(body.title || "").trim();
  const content = String(body.content || "").trim();
  const tags = Array.isArray(body.tags) ? body.tags : [];
  const importance = clampInt(body.importance, 1, 5, 3);
  const source = body.source || null;
  const agent = body.agent || "unknown";

  if (!isValidMemoryType(type)) return c.json({ error: `invalid type: "${type}" — valid types: ${VALID_TYPES.join(", ")}` }, 400);
  if (!title) return c.json({ error: "title required" }, 400);
  if (!content) return c.json({ error: "content required" }, 400);

  let finalImportance = importance;
  if (URGENCY_KEYWORDS.test(content) || URGENCY_KEYWORDS.test(title)) {
    finalImportance = Math.max(finalImportance, 4);
    if (finalImportance !== importance) {
      console.log(`[sentiment] Urgency detected in "${title}" — importance boosted ${importance} → ${finalImportance}`);
    }
  }

  const needsReview = type === "credential" || (finalImportance >= 5 && type !== "note" && type !== "research");
  if (needsReview) {
    tags.push("review:pending");
    console.log(`[review-gate] Kritischer Write markiert: [${type}] "${title}" (imp:${importance}) — review:pending`);
  }

  const tagsJson = JSON.stringify(tags.map(String).slice(0, 20));
  const confidence = typeof body.confidence === "number" ? Math.max(0, Math.min(1, body.confidence)) : 1.0;
  const rawSupersedes = body.supersedes || null;
  const supersedesArray: string[] = Array.isArray(rawSupersedes)
    ? rawSupersedes.map(String)
    : rawSupersedes ? [String(rawSupersedes)] : [];

  const { result, persisted, superseded_ids } = db.transaction(() => {
    const existing = stmts.getByTypeTitle.get(type, title) as any;
    let res;
    if (existing) {
      if (supersedesArray.length > 0 || (existing.content !== content && type !== "note")) {
        stmts.invalidateFact.run(null, existing.id);
        const row = stmts.insert.get(type, title, content, tagsJson, finalImportance, source, agent) as any;
        db.prepare("UPDATE memories SET superseded_by = ?, confidence = ? WHERE id = ?").run(row.id, confidence, existing.id);
        db.prepare("UPDATE memories SET confidence = ? WHERE id = ?").run(confidence, row.id);
        res = { id: row.id, action: "superseded" as const, title, type, version: 1, superseded_id: existing.id };
      } else {
        stmts.update.run(title, content, tagsJson, finalImportance, agent, existing.id);
        db.prepare("UPDATE memories SET confidence = ? WHERE id = ?").run(confidence, existing.id);
        res = { id: existing.id, action: "updated" as const, title, type, version: (existing.version || 1) + 1 };
      }
    } else {
      const row = stmts.insert.get(type, title, content, tagsJson, finalImportance, source, agent) as any;
      db.prepare("UPDATE memories SET confidence = ? WHERE id = ?").run(confidence, row.id);
      res = { id: row.id, action: "created" as const, title, type, version: 1 };
    }

    const actualSuperseded: string[] = [];
    for (const oldId of supersedesArray) {
      const oldMem = stmts.getById.get(oldId) as any;
      if (!oldMem) {
        console.warn(`[supersedes] Memory ${oldId} not found, skipping`);
        continue;
      }
      stmts.supersedeMemory.run(res.id, oldId);
      actualSuperseded.push(oldId);
      console.log(`[supersedes] Memory "${oldMem.title}" (${oldId}) superseded by "${title}" (${res.id})`);
      stmts.resolveContradictionBetween.run(`decision:${res.id}`, oldId, res.id, res.id, oldId);
      for (const otherId of supersedesArray) {
        if (otherId !== oldId) {
          stmts.resolveContradictionBetween.run(`decision:${res.id}`, oldId, otherId, otherId, oldId);
        }
      }
    }

    const contradictions = checkContradictions({ id: res.id, type, title, content });
    const stored = contradictions.length > 0 ? persistContradictions(contradictions) : [];
    return { result: res, persisted: stored, superseded_ids: actualSuperseded };
  })();

  if (persisted.length > 0) {
    const flagContradictions = db.transaction(() => {
      for (const c of persisted) {
        stmts.setHasContradiction.run(c.memory_a_id);
        stmts.setHasContradiction.run(c.memory_b_id);
      }
    });
    flagContradictions();
  }

  let graphExtracted: { entities: any[]; relations: any[] } = { entities: [], relations: [] };
  try {
    graphExtracted = upsertEntitiesForMemory(result.id, `${title} ${content}`);
  } catch (err) {
    console.error(`[graph] Entity extraction failed for ${result.id}: ${err instanceof Error ? err.message : err}`);
  }

  if (finalImportance >= 4 && (result.action === "created" || result.action === "superseded")) {
    sendMatrixNotification(`BrainDB | New memory (importance ${finalImportance})\nTitle: ${title}\nType: ${type} | Tags: ${tags.join(", ") || "none"}`);
  }

  return c.json({
    ...result,
    superseded_ids: superseded_ids.length > 0 ? superseded_ids : undefined,
    superseded_count: superseded_ids.length > 0 ? superseded_ids.length : undefined,
    contradictions: persisted.length > 0 ? persisted : undefined,
    contradiction_count: persisted.length,
    contradiction_candidates: persisted.length > 0
      ? persisted.map((c: any) => ({ id: c.memory_b_id, title: c.memory_b_title || c.description }))
      : undefined,
    graph_entities: graphExtracted.entities.length > 0 ? graphExtracted.entities.length : undefined,
    graph_relations: graphExtracted.relations.length > 0 ? graphExtracted.relations.length : undefined,
  });
});

// ─── Forget (Delete/Archive) ─────────────────────────────────────
app.post("/forget", async (c) => {
  const { id, hard = false } = await c.req.json();
  if (!id) return c.json({ error: "id required" }, 400);

  const mem = stmts.getById.get(id) as any;
  if (!mem) return c.json({ error: "not found" }, 404);

  if (hard) {
    stmts.hardDelete.run(id);
    return c.json({ action: "deleted", id, title: mem.title });
  }
  stmts.softDelete.run(id);
  return c.json({ action: "archived", id, title: mem.title });
});

// ─── Decide (Shortcut for decision + supersedes) ────────────────
app.post("/decide", async (c) => {
  const body = await c.req.json();
  const title = String(body.title || "").trim();
  const content = String(body.content || body.decision || "").trim();
  const supersedes = body.supersedes || [];
  const tags = Array.isArray(body.tags) ? body.tags : [];
  const importance = body.importance ?? 5;
  const agent = body.agent || "unknown";
  const source = body.source || "decision";

  if (!title) return c.json({ error: "title required" }, 400);
  if (!content) return c.json({ error: "content/decision required" }, 400);

  const supersedesArray: string[] = Array.isArray(supersedes) ? supersedes.map(String) : supersedes ? [String(supersedes)] : [];
  const notFound: string[] = [];
  for (const sid of supersedesArray) {
    const mem = stmts.getById.get(sid) as any;
    if (!mem) notFound.push(sid);
  }
  if (notFound.length > 0) {
    return c.json({ error: `superseded memory IDs not found: ${notFound.join(", ")}` }, 400);
  }

  if (!tags.includes("decision")) tags.push("decision");

  const rememberReq = new Request("http://localhost/remember", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "decision",
      title, content, tags, importance,
      supersedes: supersedesArray,
      agent, source, confidence: 1.0,
    }),
  });
  // Use the parent app's fetch — we call our own /remember handler
  const rememberRes = await app.fetch(rememberReq);
  const result = await rememberRes.json();

  return c.json({
    ...result,
    endpoint: "/decide",
    decision: true,
  }, rememberRes.status as any);
});

// ─── Context (Session Start) ─────────────────────────────────────
app.all("/context", async (c) => {
  const body = c.req.method === "POST" ? await c.req.json().catch(() => ({})) : {};
  const project = body.project || c.req.query("project");
  const recent_hours = clampInt(body.recent_hours || c.req.query("recent_hours"), 1, 720, 48);

  const sections: Record<string, any> = {};

  if (project) {
    try {
      const projectMems = stmts.searchByType.all(`"${sanitizeFtsQuery(project)}"`, "project", 3) as any[];
      if (projectMems.length > 0) {
        sections.project = projectMems;
        for (const p of projectMems) stmts.incrementAccess.run(p.id);
      }
    } catch { /* ignore FTS errors */ }
  }

  sections.recent = stmts.recent.all(`-${recent_hours} hours`, 10) as any[];
  sections.feedback = stmts.listByType.all("feedback", 10) as any[];
  sections.issues = stmts.listByType.all("issue", 5) as any[];

  const total = (stmts.total.get() as any).total;
  const byType = stmts.stats.all() as any[];
  sections.stats = { total, byType };

  return c.json(sections);
});

// ─── List Memories ───────────────────────────────────────────────
app.get("/memories", (c) => {
  const type = c.req.query("type");
  const limit = clampInt(c.req.query("limit"), 1, 200, 50);
  const offset = clampInt(c.req.query("offset"), 0, 100000, 0);

  if (type && !VALID_TYPES.includes(type)) return c.json({ error: `invalid type` }, 400);

  let results: any[];
  let total: number;

  if (type) {
    results = db
      .prepare(`SELECT * FROM memories WHERE type = ? AND (expires_at IS NULL OR expires_at > datetime('now')) ORDER BY importance DESC, updated_at DESC LIMIT ? OFFSET ?`)
      .all(type, limit, offset) as any[];
    total = (db.prepare("SELECT COUNT(*) as c FROM memories WHERE type = ? AND (expires_at IS NULL OR expires_at > datetime('now'))").get(type) as any).c;
  } else {
    results = db
      .prepare(`SELECT * FROM memories WHERE expires_at IS NULL OR expires_at > datetime('now') ORDER BY importance DESC, updated_at DESC LIMIT ? OFFSET ?`)
      .all(limit, offset) as any[];
    total = (stmts.total.get() as any).total;
  }

  return c.json({ results, total, limit, offset });
});

// ─── List Signals ────────────────────────────────────────────────
app.get("/signals", (c) => {
  const limit = clampInt(c.req.query("limit"), 1, 500, 200);
  const thread = c.req.query("thread");

  let results: any[];
  if (thread) {
    results = db
      .prepare(`SELECT * FROM memories WHERE type = 'note' AND title LIKE 'signal:%' AND tags LIKE ? ORDER BY created_at DESC LIMIT ?`)
      .all(`%thread:${thread}%`, limit) as any[];
  } else {
    results = db
      .prepare(`SELECT * FROM memories WHERE type = 'note' AND title LIKE 'signal:%' ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as any[];
  }

  return c.json({ results, total: results.length });
});

// ─── Get Single Memory ──────────────────────────────────────────
app.get("/memories/:id", (c) => {
  const mem = stmts.getById.get(c.req.param("id")) as any;
  if (!mem) return c.json({ error: "not found" }, 404);

  const relFrom = stmts.getRelationsFrom.all(mem.id) as any[];
  const relTo = stmts.getRelationsTo.all(mem.id) as any[];

  return c.json({ ...mem, relations: { outgoing: relFrom, incoming: relTo } });
});

// ─── PATCH /memories/:id ─────────────────────────────────────────
app.patch("/memories/:id", async (c) => {
  const id = c.req.param("id");
  const mem = stmts.getById.get(id) as any;
  if (!mem) return c.json({ error: "not found" }, 404);

  const body = await c.req.json();
  const updates: string[] = [];
  const params: any[] = [];

  if (body.importance !== undefined) {
    const imp = Math.max(1, Math.min(5, Number(body.importance)));
    updates.push("importance = ?");
    params.push(imp);
  }
  if (body.tags !== undefined) {
    if (!Array.isArray(body.tags)) {
      return c.json({ error: "tags must be an array" }, 400);
    }
    updates.push("tags = ?");
    params.push(JSON.stringify(body.tags.map(String).slice(0, 20)));
  }
  if (body.type !== undefined) {
    if (!isValidMemoryType(body.type)) {
      return c.json({ error: `invalid type: "${body.type}" — valid types: ${VALID_TYPES.join(", ")}` }, 400);
    }
    updates.push("type = ?");
    params.push(body.type);
  }

  if (updates.length === 0) return c.json({ error: "nothing to update" }, 400);

  updates.push("updated_at = datetime('now')");
  params.push(id);

  db.prepare(`UPDATE memories SET ${updates.join(", ")} WHERE id = ?`).run(...params);
  const updated = stmts.getById.get(id) as any;
  return c.json({ ...updated, action: "patched" });
});

// ─── Export ──────────────────────────────────────────────────────
app.all("/export", async (c) => {
  const body = c.req.method === "POST" ? await c.req.json().catch(() => ({})) : {};
  const type = body.type || c.req.query("type");

  const memories = type
    ? (stmts.listByType.all(type, 9999) as any[])
    : (db.prepare("SELECT * FROM memories WHERE expires_at IS NULL OR expires_at > datetime('now') ORDER BY type, title").all() as any[]);

  return c.json({ memories, total: memories.length });
});

// ─── Auto-Learn (Fact Extraction) ────────────────────────────────
app.post("/learn", async (c) => {
  const body = await c.req.json();
  const text = String(body.text || "").trim();
  const source = body.source || "auto-learn";
  const agent = body.agent || "unknown";

  if (!text) return c.json({ error: "text required" }, 400);

  const extracted: any[] = [];

  const portMatches = text.matchAll(/(?:port\s+|:)(\d{4,5})\b/gi);
  for (const m of portMatches) {
    const port = m[1];
    const context = text.slice(Math.max(0, m.index! - 60), m.index! + 80).trim();
    extracted.push({ type: "service", title: `Service Port ${port}`, content: context, tags: ["port", port], importance: 3 });
  }

  const urlMatches = text.matchAll(/https?:\/\/[^\s"'<>]+/gi);
  for (const m of urlMatches) {
    const url = m[0].replace(/[.,;)]+$/, "");
    if (url.includes("localhost") || url.includes("192.168")) { // Security: detect local/private network URLs
      extracted.push({ type: "service", title: `URL ${new URL(url).hostname}:${new URL(url).port || 80}`, content: url, tags: ["url"], importance: 2 });
    }
  }

  const decisionPatterns = /(?:decided|decision:)\s*(.{10,150})/gi;
  for (const m of text.matchAll(decisionPatterns)) {
    extracted.push({ type: "lesson", title: `Decision: ${m[1].slice(0, 60)}`, content: m[1], tags: ["decision"], importance: 4 });
  }

  const bugPatterns = /(?:bug|problem|root cause|issue):\s*(.{10,200})/gi;
  for (const m of text.matchAll(bugPatterns)) {
    extracted.push({ type: "issue", title: m[1].slice(0, 60), content: m[1], tags: ["auto-detected"], importance: 3 });
  }

  const credPatterns = /(?:api[_-]?key|token|password|secret)\s*[:=]\s*\S+/gi;
  for (const m of text.matchAll(credPatterns)) {
    extracted.push({ type: "credential", title: `Credential detected near: ${text.slice(Math.max(0, m.index! - 30), m.index!).trim().slice(-40)}`, content: "[REDACTED — detected credential pattern, store manually]", tags: ["auto-detected", "security"], importance: 5 });
  }

  const stored: any[] = [];
  const storeAll = db.transaction(() => {
    for (const fact of extracted) {
      const existing = stmts.getByTypeTitle.get(fact.type, fact.title) as any;
      if (!existing) {
        const row = stmts.insert.get(fact.type, fact.title, fact.content, JSON.stringify(fact.tags), fact.importance, source, agent) as any;
        stored.push({ id: row.id, ...fact });
      }
    }
  });
  storeAll();

  return c.json({ extracted: extracted.length, stored: stored.length, facts: stored });
});

// ─── Validation Status ───────────────────────────────────────────
app.post("/validate", async (c) => {
  const body = await c.req.json();
  const id = String(body.id || "").trim();
  const status = String(body.status || "").trim();
  const validStatuses = ["unchecked", "valid", "outdated", "incorrect"];

  if (!id) return c.json({ error: "id required" }, 400);
  if (!validStatuses.includes(status)) return c.json({ error: `invalid status. Valid: ${validStatuses.join(", ")}` }, 400);

  const mem = stmts.getById.get(id) as any;
  if (!mem) return c.json({ error: "not found" }, 404);

  const result = stmts.setValidationStatus.get(status, id) as any;

  if (status === "incorrect") {
    sendMatrixNotification(`⚠️ BrainDB | Memory als INKORREKT markiert\n━━━━━━━━━━━━━━━━━━━━━━━\n❌ ${mem.title}\nType: ${mem.type} | ID: ${id}`);
  }

  return c.json({ action: "validated", id, title: mem.title, validation_status: status, last_validated: result?.last_validated });
});

app.get("/unvalidated", (c) => {
  const limit = clampInt(c.req.query("limit"), 1, 200, 50);
  const results = stmts.getUnvalidated.all(limit) as any[];
  return c.json({ results, total: results.length });
});

// ─── Smart Context (CWD + Git aware) ────────────────────────────
app.all("/smart-context", async (c) => {
  const body = c.req.method === "POST" ? await c.req.json().catch(() => ({})) : {};
  const cwd = String(body.cwd || c.req.query("cwd") || "").replace(/[^\w/.\-~@ ]/g, "");
  const gitBranch = String(body.git_branch || c.req.query("git_branch") || "").replace(/[^\w/.\-]/g, "");
  const gitRemote = String(body.git_remote || c.req.query("git_remote") || "").replace(/[^\w/:@.\-]/g, "");
  const recent_hours = clampInt(body.recent_hours || c.req.query("recent_hours"), 1, 720, 48);
  const layer = String(body.layer || c.req.query("layer") || "index");

  const sections: Record<string, any> = {};

  let inferredProject = "";
  const projectMap: Record<string, string> = {
    "braindb": "braindb",
    ...(process.env.BRAINDB_PROJECT_MAP ? JSON.parse(process.env.BRAINDB_PROJECT_MAP) : {}),
  };
  for (const [pathPart, project] of Object.entries(projectMap)) {
    if (cwd.includes(pathPart)) { inferredProject = project; break; }
  }

  if (!inferredProject && gitBranch) {
    const branchProject = gitBranch.replace(/^feature\//, "").replace(/^fix\//, "").split("-")[0];
    for (const [, project] of Object.entries(projectMap)) {
      if (branchProject.includes(project)) { inferredProject = project; break; }
    }
  }

  sections.inferred_project = inferredProject || null;
  sections.layer = layer;

  if (layer === "index") {
    if (inferredProject) {
      const allIndex = stmts.getIndex.all(200) as any[];
      const projectIndex = allIndex.filter((i: any) =>
        i.title?.toLowerCase().includes(inferredProject.toLowerCase()) ||
        i.tags?.toLowerCase().includes(inferredProject.toLowerCase()) ||
        i.one_liner?.toLowerCase().includes(inferredProject.toLowerCase())
      );
      if (projectIndex.length > 0) sections.project_index = projectIndex;

      const serviceIndex = (stmts.getIndexByType.all("service", 20) as any[]).filter((i: any) =>
        i.title?.toLowerCase().includes(inferredProject.toLowerCase()) ||
        i.one_liner?.toLowerCase().includes(inferredProject.toLowerCase())
      );
      if (serviceIndex.length > 0) sections.services_index = serviceIndex;
    }

    sections.feedback_index = stmts.getIndexByType.all("feedback", 15) as any[];
    sections.issues_index = stmts.getIndexByType.all("issue", 5) as any[];

    const recentAll = stmts.getIndex.all(50) as any[];
    const cutoff = new Date(Date.now() - recent_hours * 3600 * 1000).toISOString();
    sections.recent_index = recentAll.filter((i: any) => i.updated_at > cutoff).slice(0, 10);
  } else {
    if (inferredProject) {
      try {
        const projectMems = stmts.searchByType.all(`"${inferredProject}"`, "project", 5) as any[];
        if (projectMems.length > 0) {
          sections.project = projectMems;
          for (const p of projectMems) stmts.incrementAccess.run(p.id);
        }
      } catch { /* ignore */ }

      try {
        const services = stmts.searchByType.all(`"${inferredProject}"`, "service", 5) as any[];
        if (services.length > 0) sections.services = services;
      } catch { /* ignore */ }
    }

    sections.feedback = stmts.listByType.all("feedback", 15) as any[];
    sections.issues = stmts.listByType.all("issue", 5) as any[];
    sections.recent = stmts.recent.all(`-${recent_hours} hours`, 10) as any[];
  }

  stmts.markInactiveAgents.run();
  stmts.cleanExpiredClaims.run();
  sections.active_agents = stmts.getActiveAgents.all();
  sections.active_claims = (stmts.getActiveClaims.all() as any[]).map((cl: any) => ({
    ...cl, meta: JSON.parse(cl.meta || "{}")
  }));

  stmts.expireOldHandovers.run();
  const openHandovers = stmts.getOpenHandoversAll.all() as any[];
  if (openHandovers.length > 0) {
    sections.open_handovers = openHandovers.map((h: any) => ({
      ...h,
      next_steps: JSON.parse(h.next_steps || "[]"),
      blockers: JSON.parse(h.blockers || "[]"),
      files_touched: JSON.parse(h.files_touched || "[]"),
    }));
  }

  const total = (stmts.total.get() as any).total;
  const indexByType = stmts.indexStats.all() as any[];
  const rawStats = stmts.rawStats.get() as any;
  sections.stats = {
    total,
    index_by_type: indexByType,
    raw_total: rawStats?.total ?? 0,
    raw_bytes: rawStats?.total_bytes ?? 0,
  };

  return c.json(sections);
});

// ─── Deep Search (Raw Layer FTS5) ────────────────────────────────
app.post("/deep-search", async (c) => {
  const body = await c.req.json();
  const query = String(body.query || body.q || "").trim();
  const limit = clampInt(body.limit, 1, 100, 20);
  const type = body.type;

  if (!query) return c.json({ error: "query required" }, 400);
  if (type && !VALID_TYPES.includes(type)) return c.json({ error: `invalid type: ${type}` }, 400);

  const ftsQuery = sanitizeFtsQuery(query);

  let results: any[];
  try {
    results = stmts.deepSearchRaw.all(ftsQuery, limit) as any[];
  } catch {
    const likeQuery = `%${query}%`;
    results = db.prepare(`
      SELECT mr.*, mi.title, mi.type, mi.importance, mi.one_liner, mi.tags
      FROM memories_raw mr
      LEFT JOIN memories_index mi ON mi.memory_id = mr.memory_id
      WHERE mr.raw_content LIKE ?
      ORDER BY mi.importance DESC
      LIMIT ?
    `).all(likeQuery, limit) as any[];
  }

  if (type) {
    results = results.filter((r: any) => r.type === type);
  }

  return c.json({
    results: results.map((r: any) => ({
      memory_id: r.memory_id,
      title: r.title,
      type: r.type,
      importance: r.importance,
      one_liner: r.one_liner,
      raw_content: r.raw_content,
      metadata: r.metadata ? JSON.parse(r.metadata) : null,
      tags: r.tags,
    })),
    total: results.length,
    query,
    layer: "raw",
  });
});

// ─── Memory Index (Layer 1 direct access) ────────────────────────
app.get("/index", (c) => {
  const type = c.req.query("type");
  const limit = clampInt(c.req.query("limit"), 1, 500, 100);

  if (type && !VALID_TYPES.includes(type)) return c.json({ error: `invalid type` }, 400);

  const results = type
    ? stmts.getIndexByType.all(type, limit) as any[]
    : stmts.getIndex.all(limit) as any[];

  return c.json({ results, total: results.length, layer: "index" });
});

// ─── Temporal Facts ──────────────────────────────────────────────
app.post("/invalidate", async (c) => {
  const { id, successor_id, agent } = await c.req.json();
  if (!id) return c.json({ error: "id required" }, 400);

  const mem = stmts.getById.get(id) as any;
  if (!mem) return c.json({ error: "not found" }, 404);

  const result = stmts.invalidateFact.get(successor_id || null, id) as any;
  if (!result) return c.json({ error: "already invalidated" }, 409);

  return c.json({ action: "invalidated", id, valid_to: result.valid_to, successor_id: successor_id || null });
});

app.post("/confirm", async (c) => {
  const { id, agent } = await c.req.json();
  if (!id) return c.json({ error: "id required" }, 400);

  const result = stmts.confirmFact.get(agent || "unknown", id) as any;
  if (!result) return c.json({ error: "not found or already invalidated" }, 404);

  return c.json({ action: "confirmed", id, confidence: 1.0, valid_from: result.valid_from });
});

app.get("/history", (c) => {
  const title = c.req.query("title");
  const type = c.req.query("type");
  if (!title || !type) return c.json({ error: "title and type query params required" }, 400);

  const results = stmts.getFactHistory.all(title, type) as any[];
  return c.json({
    title, type,
    versions: results.map((r: any) => ({
      id: r.id,
      content: r.content,
      confidence: r.confidence,
      freshness: r.freshness,
      valid_from: r.valid_from,
      valid_to: r.valid_to,
      superseded_by: r.superseded_by,
      updated_by: r.updated_by,
      created_at: r.created_at,
    })),
    current: results.find((r: any) => !r.valid_to) || null,
    total_versions: results.length,
  });
});

// ─── Stop Thread ─────────────────────────────────────────────────
app.post("/stop-thread", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const thread = String(body.thread || "ops-main").trim();

  const content = [
    `kind: command`, `from: admin`, `to: all`, `thread: ${thread}`,
    `created_at: ${new Date().toISOString()}`, "", `subject: STOP`, "", "STOP",
  ].join("\n");

  const result = stmts.insert.get(
    "note", `signal:${thread}:admin->all:STOP`, content,
    JSON.stringify(["signal", "signal-kind:command", "to:all", "from:admin", `thread:${thread}`]),
    5, null, null
  );

  return c.json({ action: "stopped", thread, signal_id: (result as any)?.id });
});

export default app;
