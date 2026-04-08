/**
 * Orchestrator routes: Task queue, discussions, reviews, smart-router, coordinator, prompt-builder, compact, ask
 */
import { Hono } from "hono";
import {
  db, stmts, VALID_TYPES, sanitizeFtsQuery, clampInt,
  sendMatrixNotification, MISTRAL_API_URL, MISTRAL_API_KEY, OLLAMA_URL, PORT,
} from "./shared.js";

const app = new Hono();

// ═══ TASK QUEUE (Multi-Builder System) ═══════════════════════════

app.post("/tasks/enqueue", async (c) => {
  const body = await c.req.json();
  const title = String(body.title || "").trim();
  const description = String(body.description || "").trim();
  const scope = JSON.stringify(body.scope || []);
  const priority = ["critical", "high", "medium", "low"].includes(body.priority) ? body.priority : "medium";
  const created_by = body.created_by || body.agent || "unknown";

  if (!title) return c.json({ error: "title required" }, 400);
  if (!description) return c.json({ error: "description required" }, 400);

  const task = stmts.enqueueTask.get(title, description, scope, priority, created_by) as any;
  return c.json({ action: "enqueued", task });
});

app.post("/tasks/claim", async (c) => {
  const body = await c.req.json();
  const task_id = String(body.task_id || "").trim();
  const agent = String(body.agent || "").trim();
  const branch = body.branch || `builder-${agent}-${task_id}`;

  if (!task_id || !agent) return c.json({ error: "task_id and agent required" }, 400);

  const task = stmts.claimTask.get(agent, branch, task_id) as any;
  if (!task) {
    const existing = stmts.getTaskById.get(task_id) as any;
    if (!existing) return c.json({ error: "task not found" }, 404);
    return c.json({ error: `task already ${existing.status} by ${existing.assigned_to}` }, 409);
  }

  try {
    const scope = JSON.parse(task.scope || "[]");
    for (const file of scope) {
      stmts.createClaim.get(agent, file, "file", "+30 minutes", JSON.stringify({ task_id }));
    }
  } catch {}

  return c.json({ action: "claimed", task });
});

app.post("/tasks/start", async (c) => {
  const body = await c.req.json();
  const task = stmts.startTask.get(body.task_id, body.agent) as any;
  if (!task) return c.json({ error: "task not found or not assigned to you" }, 404);
  return c.json({ action: "started", task });
});

app.post("/tasks/review", async (c) => {
  const body = await c.req.json();
  const task = stmts.submitForReview.get(body.task_id, body.agent) as any;
  if (!task) return c.json({ error: "task not found or not assigned to you" }, 404);
  return c.json({ action: "submitted_for_review", task });
});

app.post("/tasks/complete", async (c) => {
  const body = await c.req.json();
  const task = stmts.completeTask.get(body.task_id, body.agent) as any;
  if (!task) return c.json({ error: "task not found or not assigned to you" }, 404);
  try { stmts.releaseAllClaims.run(body.agent); } catch {}
  return c.json({ action: "completed", task });
});

app.post("/tasks/fail", async (c) => {
  const body = await c.req.json();
  const task = stmts.failTask.get(body.reason || "unknown error", body.task_id) as any;
  if (!task) return c.json({ error: "task not found" }, 404);
  return c.json({ action: "failed", task });
});

app.post("/tasks/return", async (c) => {
  const body = await c.req.json();
  const task = stmts.returnToQueue.get(body.comment || "Needs rework", body.task_id) as any;
  if (!task) return c.json({ error: "task not found" }, 404);
  return c.json({ action: "returned_to_queue", task });
});

app.get("/tasks", (c) => {
  const status = c.req.query("status");
  const limit = clampInt(c.req.query("limit"), 1, 100, 20);
  const tasks = status
    ? stmts.getTasksByStatus.all(status) as any[]
    : stmts.getAllTasks.all(limit) as any[];
  return c.json({ tasks, total: tasks.length });
});

app.get("/tasks/:id", (c) => {
  const task = stmts.getTaskById.get(c.req.param("id")) as any;
  if (!task) return c.json({ error: "not found" }, 404);
  return c.json(task);
});

// ═══ CODE REVIEW SYSTEM ═════════════════════════════════════════

app.post("/api/review/session", async (c) => {
  const { project, description, diff_summary, files, agents } = await c.req.json();
  if (!project) return c.json({ error: "project required" }, 400);

  const result = stmts.createReviewSession.get(
    project, description || "", diff_summary || "",
    JSON.stringify(files || []), JSON.stringify(agents || ["codestral", "mistral", "security"])
  ) as any;

  return c.json({ session: result });
});

app.get("/api/review/sessions", (c) => {
  const limit = clampInt(c.req.query("limit"), 1, 50, 20);
  const sessions = stmts.getReviewSessions.all(limit);
  return c.json({ sessions });
});

app.get("/api/review/session/:id", (c) => {
  const session = stmts.getReviewSession.get(c.req.param("id")) as any;
  if (!session) return c.json({ error: "not found" }, 404);
  const findings = stmts.getFindings.all(session.id);
  return c.json({ session, findings });
});

app.post("/api/review/finding", async (c) => {
  const body = await c.req.json();
  const { session_id, agent, severity, category, file_path, line_number, title, description, fix_suggestion } = body;

  if (!session_id || !agent || !severity || !category || !title || !description) {
    return c.json({ error: "session_id, agent, severity, category, title, description required" }, 400);
  }

  if (file_path) {
    const dupes = stmts.findDuplicateFindings.all(session_id, file_path, category, "") as any[];
    if (dupes.length > 0) {
      const similar = dupes.find((d: any) => d.title.toLowerCase().includes(title.toLowerCase().split(" ")[0]));
      if (similar) {
        return c.json({
          finding: similar,
          action: "duplicate_detected",
          message: `Similar finding already exists: "${similar.title}" by ${similar.agent}`,
        });
      }
    }
  }

  const result = stmts.addFinding.get(
    session_id, agent, severity, category,
    file_path || null, line_number || null,
    title, description.replace(/<[^>]*>/g, ""), fix_suggestion || null
  ) as any;

  return c.json({ finding: result, action: "created" });
});

app.post("/api/review/findings/batch", async (c) => {
  const { session_id, findings } = await c.req.json();
  if (!session_id || !Array.isArray(findings)) return c.json({ error: "session_id + findings[] required" }, 400);

  const results: any[] = [];
  const created = db.transaction(() => {
    for (const f of findings) {
      if (!f.agent || !f.severity || !f.category || !f.title || !f.description) continue;
      const result = stmts.addFinding.get(
        session_id, f.agent, f.severity, f.category,
        f.file_path || null, f.line_number || null,
        f.title, f.description.replace(/<[^>]*>/g, ""), f.fix_suggestion || null
      );
      results.push(result);
    }
    return results;
  });

  const inserted = created();
  return c.json({ created: inserted.length, findings: inserted });
});

app.put("/api/review/finding/:id", async (c) => {
  const { status, decided_by, duplicate_of } = await c.req.json();
  if (!status || !["accepted", "rejected", "fixed", "duplicate"].includes(status)) {
    return c.json({ error: "status must be accepted/rejected/fixed/duplicate" }, 400);
  }

  const result = stmts.decideFinding.get(status, decided_by || "unknown", duplicate_of || null, c.req.param("id")) as any;
  if (!result) return c.json({ error: "not found" }, 404);

  return c.json({ finding: result });
});

app.get("/api/review/stats", (c) => {
  const stats = stmts.getReviewStats.all();
  return c.json({ agents: stats });
});

// ═══ AGENT CONTEXT PROMPTS ══════════════════════════════════════

app.get("/api/context/:project", (c) => {
  const project = c.req.param("project");
  const agent = c.req.query("agent");
  const results = db.prepare(
    agent
      ? `SELECT * FROM memories WHERE type = 'context' AND tags LIKE ? AND tags LIKE ? ORDER BY importance DESC, updated_at DESC`
      : `SELECT * FROM memories WHERE type = 'context' AND tags LIKE ? ORDER BY importance DESC, updated_at DESC`
  ).all(...(agent ? [`%project:${project}%`, `%agent:${agent}%`] : [`%project:${project}%`])) as any[];

  return c.json({
    project,
    agent: agent || "all",
    contexts: results.map((r: any) => ({ id: r.id, title: r.title, content: r.content, tags: r.tags, importance: r.importance })),
    total: results.length,
  });
});

app.post("/api/context", async (c) => {
  const body = await c.req.json() as { project: string; agent: string; title: string; content: string; importance?: number };
  if (!body.project || !body.agent || !body.title || !body.content) {
    return c.json({ error: "project, agent, title, content required" }, 400);
  }

  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const tags = JSON.stringify(["context", `project:${body.project}`, `agent:${body.agent}`]);

  db.prepare(
    `INSERT INTO memories (id, type, title, content, tags, importance, created_at, updated_at, version, confidence)
     VALUES (?, 'context', ?, ?, ?, ?, datetime('now'), datetime('now'), 1, 1.0)`
  ).run(id, body.title, body.content, tags, body.importance ?? 3);

  return c.json({ id, status: "created" }, 201);
});

app.delete("/api/context/:id", (c) => {
  const id = c.req.param("id");
  db.prepare(`DELETE FROM memories WHERE id = ? AND type = 'context'`).run(id);
  return c.json({ status: "deleted" });
});

// ─── POST /compact — Context Budget API ──────────────────────────
app.post("/compact", async (c) => {
  const body = await c.req.json();
  const query = String(body.query || "").trim();
  const maxTokens = clampInt(body.max_tokens, 100, 100000, 4000);
  const minImportance = clampInt(body.min_importance, 1, 5, 1);
  const types: string[] | undefined = Array.isArray(body.types) ? body.types.filter((t: string) => VALID_TYPES.includes(t)) : undefined;

  if (!query) return c.json({ error: "query required" }, 400);

  const ftsQuery = sanitizeFtsQuery(query);
  let results: any[] = [];
  try {
    results = stmts.search.all(ftsQuery, 50) as any[];
  } catch {
    const likeQuery = `%${query}%`;
    results = db.prepare(
      `SELECT *, relevance_score(importance, updated_at, access_count) as relevance
       FROM memories WHERE (title LIKE ? OR content LIKE ?)
       AND (expires_at IS NULL OR expires_at > datetime('now'))
       ORDER BY relevance DESC LIMIT 50`
    ).all(likeQuery, likeQuery) as any[];
  }

  results = results.filter((r: any) => r.importance >= minImportance);
  if (types && types.length > 0) {
    results = results.filter((r: any) => types.includes(r.type));
  }

  results.sort((a: any, b: any) => (b.relevance ?? 0) - (a.relevance ?? 0));

  const maxChars = maxTokens * 4;
  const perMemoryMaxChars = results.length > 0 ? Math.max(200, Math.floor(maxChars / results.length)) : maxChars;
  const sources: any[] = [];
  const contextParts: string[] = [];
  let usedChars = 0;
  let truncated = false;

  for (const mem of results) {
    if (usedChars >= maxChars) {
      truncated = true;
      break;
    }

    const remaining = maxChars - usedChars;
    let memContent = `## ${mem.title} [${mem.type}]\n${mem.content}`;
    const allowedChars = Math.min(remaining, perMemoryMaxChars);
    if (memContent.length > allowedChars) {
      memContent = memContent.slice(0, allowedChars - 3) + "...";
      truncated = true;
    }

    contextParts.push(memContent);
    usedChars += memContent.length;
    sources.push({ id: mem.id, title: mem.title, similarity: mem.relevance ?? 0 });
  }

  const context = contextParts.join("\n\n---\n\n");
  const usedTokens = Math.ceil(context.length / 4);

  const trackAccess = db.transaction(() => {
    for (const s of sources) {
      stmts.incrementAccess.run(s.id);
      stmts.logAccess.run(s.id, `compact: ${query}`);
      stmts.updateIndexAccess.run(s.id);
    }
  });
  trackAccess();

  return c.json({ context, used_tokens: usedTokens, sources, truncated });
});

// ─── POST /ask — RAG Pipeline ────────────────────────────────────
app.post("/ask", async (c) => {
  const body = await c.req.json();
  const question = String(body.question || "").trim();
  const maxContext = clampInt(body.max_context, 100, 100000, 3000);
  const model = String(body.model || "mistral:7b-instruct-v0.3-q4_K_M").trim();

  if (!question) return c.json({ error: "question required" }, 400);

  const startTime = Date.now();

  const ftsQuery = sanitizeFtsQuery(question);
  let results: any[] = [];
  try {
    results = stmts.search.all(ftsQuery, 50) as any[];
  } catch {
    const likeQuery = `%${question}%`;
    results = db.prepare(
      `SELECT *, relevance_score(importance, updated_at, access_count) as relevance
       FROM memories WHERE (title LIKE ? OR content LIKE ?)
       AND (expires_at IS NULL OR expires_at > datetime('now'))
       ORDER BY relevance DESC LIMIT 50`
    ).all(likeQuery, likeQuery) as any[];
  }

  results.sort((a: any, b: any) => (b.relevance ?? 0) - (a.relevance ?? 0));

  const maxChars = maxContext * 4;
  const sources: any[] = [];
  const contextParts: string[] = [];
  let usedChars = 0;

  for (const mem of results) {
    if (usedChars >= maxChars) break;
    const remaining = maxChars - usedChars;
    let memContent = `## ${mem.title} [${mem.type}]\n${mem.content}`;
    if (memContent.length > remaining) {
      memContent = memContent.slice(0, remaining - 3) + "...";
    }
    contextParts.push(memContent);
    usedChars += memContent.length;
    sources.push({ id: mem.id, title: mem.title, relevance: Math.round((mem.relevance ?? 0) * 100) / 100 });
  }

  const context = contextParts.join("\n\n---\n\n");

  const trackAccess = db.transaction(() => {
    for (const s of sources) {
      stmts.incrementAccess.run(s.id);
      stmts.logAccess.run(s.id, `ask: ${question}`);
      stmts.updateIndexAccess.run(s.id);
    }
  });
  trackAccess();

  const systemPrompt = `You are BrainDB, an AI memory system. Answer the question based ONLY on the following context. If the context does not answer the question, say so honestly.

## Kontext
${context}

## Frage
${question}

Answer precisely.`;

  try {
    let answer = "";
    let tokensUsed = 0;
    let usedModel = model;

    if (MISTRAL_API_KEY) {
      const mistralModel = model.includes("ollama") || model.includes("qwen")
        ? "mistral-small-latest"
        : (model.startsWith("mistral-") ? model : "mistral-small-latest");

      const mistralRes = await fetch(MISTRAL_API_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${MISTRAL_API_KEY}`,
        },
        body: JSON.stringify({
          model: mistralModel,
          messages: [
            { role: "system", content: `You are BrainDB, an AI memory system. Answer the question based ONLY on the following context. If the context does not answer the question, say so honestly.\n\n## Context\n${context}` },
            { role: "user", content: question },
          ],
          max_tokens: 2048,
          temperature: 0.3,
        }),
        signal: AbortSignal.timeout(30000),
      });

      if (!mistralRes.ok) {
        const errText = await mistralRes.text().catch(() => "unknown");
        throw new Error(`Mistral API ${mistralRes.status}: ${errText}`);
      }

      const mistralData = await mistralRes.json() as any;
      answer = mistralData.choices?.[0]?.message?.content || "";
      tokensUsed = mistralData.usage?.total_tokens || 0;
      usedModel = mistralModel;
    } else {
      const ollamaRes = await fetch(`${OLLAMA_URL}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          prompt: systemPrompt,
          stream: false,
          options: { temperature: 0.3 },
        }),
        signal: AbortSignal.timeout(60000),
      });

      if (!ollamaRes.ok) {
        const errText = await ollamaRes.text().catch(() => "unknown");
        return c.json({
          error: `Ollama error: ${ollamaRes.status} ${errText}`,
          sources,
          context_preview: context.slice(0, 500),
        }, 502);
      }

      const ollamaData = await ollamaRes.json() as any;
      answer = ollamaData.response || "";
      tokensUsed = (ollamaData.eval_count || 0) + (ollamaData.prompt_eval_count || 0);
    }

    const durationMs = Date.now() - startTime;
    return c.json({ answer, sources, model: usedModel, tokens_used: tokensUsed, duration_ms: durationMs });
  } catch (err: any) {
    const durationMs = Date.now() - startTime;
    const isTimeout = err.name === "TimeoutError" || err.name === "AbortError";
    return c.json({
      error: isTimeout ? "LLM timeout" : `LLM unreachable: ${err.message}`,
      sources,
      context_preview: context.slice(0, 500),
      duration_ms: durationMs,
    }, 503);
  }
});

// ─── Coordinator API ─────────────────────────────────────────────

function checkCoordinatorTimeouts(): number {
  const result = stmts.timeoutCoordinationTasks.run();
  if (result.changes > 0) {
    console.log(`[coordinator] Timed out ${result.changes} stuck task(s)`);
  }
  return result.changes;
}

// Export for use in api.ts startup scheduling
export { checkCoordinatorTimeouts };

app.post("/coordinate", async (c) => {
  const body = await c.req.json();
  const task = String(body.task || "").trim();
  const pipeline: string[] = Array.isArray(body.pipeline) ? body.pipeline : ["research", "synthesis", "verify"];
  const contextBudget = clampInt(body.context_budget, 100, 100000, 4000);

  if (!task) return c.json({ error: "task required" }, 400);
  if (pipeline.length === 0) return c.json({ error: "pipeline must have at least one step" }, 400);

  let context = "";
  try {
    const ftsQuery = sanitizeFtsQuery(task);
    let results: any[] = [];
    try {
      results = stmts.search.all(ftsQuery, 30) as any[];
    } catch {
      const likeQuery = `%${task}%`;
      results = db.prepare(
        `SELECT *, relevance_score(importance, updated_at, access_count) as relevance
         FROM memories WHERE (title LIKE ? OR content LIKE ?)
         AND (expires_at IS NULL OR expires_at > datetime('now'))
         ORDER BY relevance DESC LIMIT 30`
      ).all(likeQuery, likeQuery) as any[];
    }

    const maxChars = contextBudget * 4;
    const parts: string[] = [];
    let usedChars = 0;
    for (const mem of results) {
      if (usedChars >= maxChars) break;
      const entry = `## ${mem.title} [${mem.type}]\n${mem.content}`;
      const slice = entry.slice(0, Math.min(maxChars - usedChars, 500));
      parts.push(slice);
      usedChars += slice.length;
    }
    context = parts.join("\n\n---\n\n");
  } catch { /* context loading failed */ }

  const result = stmts.createCoordinationTask.get(
    task, JSON.stringify(pipeline), context, pipeline[0]
  ) as any;

  return c.json({
    task_id: result.id,
    status: result.status,
    pipeline,
    created_at: result.created_at,
  });
});

app.get("/coordinate/:id", (c) => {
  const task = stmts.getCoordinationTask.get(c.req.param("id")) as any;
  if (!task) return c.json({ error: "task not found" }, 404);

  const scratchpadRows = stmts.getScratchpad.all(task.id) as any[];
  const pipeline: string[] = JSON.parse(task.pipeline || "[]");

  const scratchpad: Record<string, any> = {};
  for (const step of pipeline) {
    const row = scratchpadRows.find((r: any) => r.step_name === step);
    scratchpad[step] = row ? { agent: row.agent, content: row.content, created_at: row.created_at } : null;
  }

  return c.json({
    task_id: task.id,
    status: task.status,
    current_step: task.current_step,
    task_description: task.task_description,
    pipeline,
    scratchpad,
    context: task.context,
    result: task.result,
    created_at: task.created_at,
    updated_at: task.updated_at,
  });
});

app.post("/coordinate/:id/step", async (c) => {
  const body = await c.req.json();
  const agent = String(body.agent || "unknown").trim();
  const content = String(body.content || "").trim();

  if (!content) return c.json({ error: "content required" }, 400);

  const task = stmts.getCoordinationTask.get(c.req.param("id")) as any;
  if (!task) return c.json({ error: "task not found" }, 404);
  if (task.status === "done" || task.status === "failed") {
    return c.json({ error: `task already ${task.status}` }, 409);
  }

  const pipeline: string[] = JSON.parse(task.pipeline || "[]");
  const currentStep = task.current_step;

  if (currentStep >= pipeline.length) {
    return c.json({ error: "all pipeline steps already completed" }, 409);
  }

  const stepName = pipeline[currentStep];
  stmts.upsertScratchpad.run(task.id, stepName, agent, content);

  const nextStep = currentStep + 1;
  if (nextStep >= pipeline.length) {
    stmts.setCoordinationResult.run(content, task.id);
    sendMatrixNotification(`✅ BrainDB | Coordinator Task erledigt\n━━━━━━━━━━━━━━━━━━━━━━━\n📋 ${task.task}\nPipeline: ${pipeline.join(" → ")}\nAgent: ${agent}`);
    return c.json({
      action: "completed",
      task_id: task.id,
      step_completed: stepName,
      status: "done",
      result: content,
    });
  } else {
    const nextStepName = pipeline[nextStep];
    stmts.updateCoordinationStatus.run(nextStepName, nextStep, task.id);
    return c.json({
      action: "step_completed",
      task_id: task.id,
      step_completed: stepName,
      next_step: nextStepName,
      status: nextStepName,
      current_step: nextStep,
    });
  }
});

app.post("/coordinate/:id/fail", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const reason = String(body.reason || "unknown error").trim();

  const task = stmts.getCoordinationTask.get(c.req.param("id")) as any;
  if (!task) return c.json({ error: "task not found" }, 404);

  stmts.failCoordinationTask.run(reason, task.id);
  return c.json({ action: "failed", task_id: task.id, reason });
});

app.get("/coordinate", (c) => {
  checkCoordinatorTimeouts();

  const active = c.req.query("active") !== "false";
  const limit = clampInt(c.req.query("limit"), 1, 100, 20);

  const tasks = active
    ? stmts.getActiveCoordinationTasks.all(limit) as any[]
    : stmts.getRecentCoordinationTasks.all(limit) as any[];

  return c.json({
    tasks: tasks.map((t: any) => ({
      ...t,
      pipeline: JSON.parse(t.pipeline || "[]"),
    })),
    total: tasks.length,
  });
});

// ─── Prompt Builder ──────────────────────────────────────────────
const ROLE_TEMPLATES: Record<string, string> = {
  coordinator: "Du bist der Coordinator. Deine Aufgabe: Tasks verteilen, Ergebnisse synthesisieren, Qualität sicherstellen. Du führst NICHT selbst aus, du orchestrierst.",
  worker: "Du bist ein Worker-Agent. Führe die zugewiesene Aufgabe aus. Berichte Ergebnisse strukturiert zurück. Spawne keine Sub-Agents.",
  monitor: "Du bist der Security/Quality Monitor. Prüfe Ergebnisse auf Korrektheit, Sicherheit und Vollständigkeit. Antworte mit PASS oder FAIL + Begründung.",
  explorer: "Du bist ein Explorer-Agent. Durchsuche Code, Daten und Dokumentation. Du darfst NUR lesen, NICHT schreiben. Berichte Findings strukturiert.",
};

const BASE_RULES = "Antworte auf Deutsch. Technische Begriffe dürfen Englisch bleiben.\nRead before write — Status prüfen bevor etwas geändert wird.\nDestruktive Aktionen ankündigen — Löschen, Neustarts bestätigen lassen.\nKeine Secrets in Logs — Tokens/Passwörter immer [REDACTED].";

app.post("/prompt-build", async (c) => {
  const body = await c.req.json();
  const role = String(body.role || "worker").trim();
  const project = body.project || null;
  const contextBudget = clampInt(body.context_budget, 100, 50000, 3000);
  const includeFeedback = body.include_feedback !== false;
  const includeIssues = body.include_issues !== false;

  if (!ROLE_TEMPLATES[role]) {
    return c.json({ error: `invalid role. Valid: ${Object.keys(ROLE_TEMPLATES).join(", ")}` }, 400);
  }

  const promptParts: string[] = [];
  let sourcesUsed = 0;

  promptParts.push(`# Rolle\n${ROLE_TEMPLATES[role]}`);
  promptParts.push(`# Basis-Regeln\n${BASE_RULES}`);

  if (project) {
    try {
      const ftsQuery = sanitizeFtsQuery(project);
      let projectMems: any[] = [];
      try {
        projectMems = stmts.searchByType.all(ftsQuery, "project", 5) as any[];
      } catch { /* FTS failed */ }
      if (projectMems.length === 0) {
        projectMems = db.prepare(
          `SELECT * FROM memories WHERE type = 'project' AND (title LIKE ? OR content LIKE ?)
           AND (expires_at IS NULL OR expires_at > datetime('now'))
           ORDER BY importance DESC LIMIT 5`
        ).all(`%${project}%`, `%${project}%`) as any[];
      }

      if (projectMems.length > 0) {
        const maxProjectChars = contextBudget * 2;
        let usedChars = 0;
        const projectParts: string[] = [];
        for (const mem of projectMems) {
          if (usedChars >= maxProjectChars) break;
          const entry = `## ${mem.title}\n${mem.content}`;
          const slice = entry.slice(0, Math.min(maxProjectChars - usedChars, 1000));
          projectParts.push(slice);
          usedChars += slice.length;
          sourcesUsed++;
        }
        promptParts.push(`# Projekt-Kontext: ${project}\n${projectParts.join("\n\n")}`);
      }
    } catch { /* ignore */ }
  }

  if (includeFeedback) {
    const feedback = stmts.listByType.all("feedback", 15) as any[];
    if (feedback.length > 0) {
      const maxFeedbackChars = contextBudget;
      let usedChars = 0;
      const feedbackLines: string[] = [];
      for (const fb of feedback) {
        if (usedChars >= maxFeedbackChars) break;
        const line = `- **${fb.title}**: ${fb.content.split("\n")[0]}`;
        feedbackLines.push(line);
        usedChars += line.length;
        sourcesUsed++;
      }
      promptParts.push(`# Feedback-Regeln\n${feedbackLines.join("\n")}`);
    }
  }

  if (includeIssues) {
    const issues = db.prepare(
      `SELECT * FROM memories WHERE type = 'issue' AND importance >= 3
       AND (expires_at IS NULL OR expires_at > datetime('now'))
       ORDER BY importance DESC, updated_at DESC LIMIT 10`
    ).all() as any[];
    if (issues.length > 0) {
      const issueLines = issues.map((i: any) => `- [${i.importance}/5] **${i.title}**: ${i.content.split("\n")[0]}`);
      promptParts.push(`# Offene Issues\n${issueLines.join("\n")}`);
      sourcesUsed += issues.length;
    }
  }

  stmts.cleanExpiredClaims.run();
  const claims = stmts.getActiveClaims.all() as any[];
  if (claims.length > 0) {
    const claimLines = claims.map((cl: any) => {
      const meta = JSON.parse(cl.meta || "{}");
      return `- \`${cl.scope}\` → ${cl.owner} (${meta.task || "unbekannt"})`;
    });
    promptParts.push(`# Aktive Claims\n${claimLines.join("\n")}`);
  }

  const systemPrompt = promptParts.join("\n\n---\n\n");
  const tokenCount = Math.ceil(systemPrompt.length / 4);

  return c.json({ system_prompt: systemPrompt, token_count: tokenCount, sources_used: sourcesUsed });
});

// ─── Smart Agent Routing ─────────────────────────────────────────
const ROLE_KEYWORDS: Record<string, string[]> = {
  explorer: ['analysiere', 'finde', 'suche', 'prüfe', 'untersuche', 'recherchiere', 'scan', 'explore', 'check', 'list', 'zeige', 'lies'],
  worker: ['baue', 'erstelle', 'implementiere', 'fixe', 'ändere', 'update', 'deploy', 'schreibe', 'build', 'create', 'fix', 'refactor', 'migrate'],
  monitor: ['überwache', 'prüfe sicherheit', 'review', 'audit', 'validiere', 'teste', 'verify', 'security', 'pentest', 'härte'],
  coordinator: ['plane', 'organisiere', 'koordiniere', 'verteile', 'orchestriere', 'strategie', 'konzept', 'plan', 'roadmap', 'priorisiere'],
};

app.post("/route", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const task = String((body as any).task || "").trim().toLowerCase();
  const context = (body as any).context || null;

  if (!task) {
    return c.json({ error: "task is required" }, 400);
  }

  const scores: Record<string, number> = {};
  let totalHits = 0;
  for (const [role, keywords] of Object.entries(ROLE_KEYWORDS)) {
    let score = 0;
    for (const kw of keywords) {
      if (task.includes(kw)) {
        score += kw.includes(' ') ? 2 : 1;
      }
    }
    scores[role] = score;
    totalHits += score;
  }

  const sorted = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [bestRole, bestScore] = sorted[0];
  const [altRole] = sorted.length > 1 ? sorted[1] : [null];

  const confidence = totalHits > 0
    ? Math.min(0.95, 0.5 + (bestScore / totalHits) * 0.45)
    : 0.3;

  const recommendedRole = totalHits === 0 ? "worker" : bestRole;
  const alternativeRole = totalHits === 0 ? "explorer" : (altRole || "worker");

  const matchedKws = ROLE_KEYWORDS[recommendedRole]?.filter(kw => task.includes(kw)) || [];
  const reason = matchedKws.length > 0
    ? `Task enthält '${matchedKws.join("', '")}' → ${recommendedRole === 'explorer' ? 'Exploration' : recommendedRole === 'worker' ? 'Umsetzungs' : recommendedRole === 'monitor' ? 'Monitoring' : 'Koordinations'}-Aufgabe`
    : `Kein spezifisches Keyword erkannt → Default: worker`;

  let suggestedPrompt: string | null = null;
  try {
    const promptRes = await fetch(`http://localhost:${PORT}/prompt-build`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: recommendedRole, project: context, context_budget: 2000 }),
    });
    if (promptRes.ok) {
      const promptData = await promptRes.json() as any;
      suggestedPrompt = promptData.system_prompt || null;
    }
  } catch { /* prompt build optional */ }

  return c.json({
    recommended_role: recommendedRole,
    confidence: Math.round(confidence * 100) / 100,
    reason,
    alternative: alternativeRole,
    suggested_prompt: suggestedPrompt,
    keyword_scores: scores,
  });
});

// ─── Auto-Validation ─────────────────────────────────────────────
async function runAutoValidation(maxMemories: number = 50) {
  const stats = { total_checked: 0, valid: 0, outdated: 0, errors: 0 };

  const memories = stmts.getMemoriesWithUrls.all(maxMemories) as any[];

  for (const mem of memories) {
    const urlMatches = mem.content.matchAll(/https?:\/\/[^\s"'<>)]+/gi);
    const urls: string[] = [];
    for (const m of urlMatches) {
      urls.push(m[0].replace(/[.,;]+$/, ""));
    }
    if (urls.length === 0) continue;

    let allOk = true;
    let anyFailed = false;

    for (const url of urls) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        const res = await fetch(url, { method: "HEAD", signal: controller.signal, redirect: "follow" });
        clearTimeout(timeout);
        if (res.status === 404 || res.status === 410) {
          anyFailed = true;
          allOk = false;
        } else if (!res.ok && res.status >= 400) {
          allOk = false;
        }
      } catch {
        allOk = false;
        stats.errors++;
      }
    }

    stats.total_checked++;

    if (anyFailed) {
      stmts.setValidationStatus.run("outdated", mem.id);
      stats.outdated++;
    } else if (allOk) {
      stmts.setValidationStatus.run("valid", mem.id);
      stats.valid++;
    } else {
      db.prepare("UPDATE memories SET last_validated = datetime('now') WHERE id = ?").run(mem.id);
    }
  }

  return stats;
}

// Export for use in api.ts startup scheduling
export { runAutoValidation };

app.post("/validate/auto", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const maxMemories = clampInt((body as any).limit, 1, 100, 50);

  try {
    const stats = await runAutoValidation(maxMemories);
    return c.json({ action: "completed", stats });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.get("/validate/stats", (c) => {
  const counts = db.prepare(`
    SELECT validation_status, COUNT(*) as count
    FROM memories
    WHERE (expires_at IS NULL OR expires_at > datetime('now'))
    GROUP BY validation_status
  `).all() as any[];

  const lastRun = db.prepare(`
    SELECT last_validated FROM memories
    WHERE last_validated IS NOT NULL
    ORDER BY last_validated DESC LIMIT 1
  `).get() as any;

  const statusMap: Record<string, number> = {};
  let total = 0;
  for (const row of counts) {
    statusMap[row.validation_status || "unchecked"] = row.count;
    total += row.count;
  }

  return c.json({
    total,
    valid: statusMap["valid"] || 0,
    outdated: statusMap["outdated"] || 0,
    incorrect: statusMap["incorrect"] || 0,
    unchecked: statusMap["unchecked"] || 0,
    last_run: lastRun?.last_validated || null,
  });
});

export default app;
