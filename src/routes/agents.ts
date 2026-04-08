/**
 * Agent routes: Agent registry, heartbeats, signals, claims, coordination, handovers, inbox
 */
import { Hono } from "hono";
import { db, stmts, clampInt } from "./shared.js";

const app = new Hono();

// ─── Claims (Advisory File Locks) ────────────────────────────────
app.post("/claim", async (c) => {
  const body = await c.req.json();
  const owner = String(body.owner || "").trim();
  const scope = String(body.scope || "").trim();
  const scope_type = body.scope_type || "file";
  const ttl = body.ttl || "+30 minutes";
  const meta = body.meta || {};

  if (!owner) return c.json({ error: "owner required (agent_id)" }, 400);
  if (!scope) return c.json({ error: "scope required (e.g. file:/src/api.ts)" }, 400);
  if (!["file", "dir", "project"].includes(scope_type)) {
    return c.json({ error: "scope_type must be file, dir, or project" }, 400);
  }

  stmts.cleanExpiredClaims.run();

  const existing = stmts.getClaimByScope.get(scope) as any;
  if (existing && existing.owner !== owner) {
    return c.json({
      error: "scope already claimed",
      claimed_by: existing.owner,
      expires_at: existing.expires_at,
      meta: JSON.parse(existing.meta || "{}"),
    }, 409);
  }

  const claim = stmts.createClaim.get(owner, scope, scope_type, ttl, JSON.stringify(meta)) as any;
  return c.json({ action: "claimed", ...claim, meta: JSON.parse(claim.meta || "{}") });
});

app.delete("/claim", async (c) => {
  const body = await c.req.json();
  const owner = String(body.owner || "").trim();
  const scope = body.scope;

  if (!owner) return c.json({ error: "owner required" }, 400);

  if (scope) {
    stmts.releaseClaim.run(scope, owner);
    return c.json({ action: "released", scope, owner });
  }
  stmts.releaseAllClaims.run(owner);
  return c.json({ action: "released_all", owner });
});

app.get("/claims", (c) => {
  const scope = c.req.query("scope");

  stmts.cleanExpiredClaims.run();

  if (scope) {
    const claim = stmts.getClaimByScope.get(scope) as any;
    if (!claim) return c.json({ claimed: false, scope });
    return c.json({ claimed: true, ...claim, meta: JSON.parse(claim.meta || "{}") });
  }

  const claims = stmts.getActiveClaims.all() as any[];
  return c.json({
    claims: claims.map((cl) => ({ ...cl, meta: JSON.parse(cl.meta || "{}") })),
    total: claims.length,
  });
});

// ─── Agent Registry ──────────────────────────────────────────────
app.post("/agent/heartbeat", async (c) => {
  const body = await c.req.json();
  const agent_id = String(body.agent_id || "").trim();
  const agent_type = String(body.agent_type || "unknown").trim();
  const cwd = body.cwd || null;
  const current_task = body.current_task || null;
  const agent_state = body.state || null;

  if (!agent_id) return c.json({ error: "agent_id required" }, 400);

  stmts.markInactiveAgents.run();
  stmts.upsertAgent.run(agent_id, agent_type, cwd, current_task, agent_state);
  return c.json({ status: "ok", agent_id, state: agent_state, last_seen: new Date().toISOString() });
});

app.get("/agents", (c) => {
  stmts.markInactiveAgents.run();
  const active = c.req.query("status") !== "all";
  const agents = active ? stmts.getActiveAgents.all() : stmts.getAllAgents.all();
  return c.json({ agents, total: (agents as any[]).length });
});

app.delete("/agents/:id", (c) => {
  const agentId = c.req.param("id");
  const result = stmts.deleteAgent.run(agentId);
  if (result.changes === 0) return c.json({ error: "agent not found" }, 404);
  return c.json({ status: "deleted", agent_id: agentId });
});

// ─── Inbox (Efficient Signal Retrieval) ──────────────────────────
app.get("/inbox", (c) => {
  const agent = c.req.query("agent");
  if (!agent) return c.json({ error: "agent query param required (e.g. ?agent=mistral)" }, 400);

  const since = (c.req.query("since") || "2000-01-01 00:00:00").replace("T", " ");
  const limit = clampInt(c.req.query("limit"), 1, 200, 50);

  const cleanAgent = agent.replace(/["%]/g, "");
  const toPattern = `%"to:${cleanAgent}"%`;
  const fromPattern = `%"from:${cleanAgent}"%`;

  const results = stmts.getSignalsForAgent.all({
    toPattern, fromPattern, since, limit,
  }) as any[];

  return c.json({
    signals: results,
    total: results.length,
    agent,
    since,
  });
});

// ─── Handover: Create ────────────────────────────────────────────
app.post("/handover", async (c) => {
  const body = await c.req.json();
  const from_agent = String(body.from_agent || "").trim();
  const to_agent = body.to_agent ? String(body.to_agent).trim() : null;
  const project = String(body.project || "").trim();
  const summary = String(body.summary || "").trim();
  const next_steps = Array.isArray(body.next_steps) ? body.next_steps : [];
  const blockers = Array.isArray(body.blockers) ? body.blockers : [];
  const files_touched = Array.isArray(body.files_touched) ? body.files_touched : [];
  const ttl = body.ttl || "+7 days";

  if (!from_agent) return c.json({ error: "from_agent required" }, 400);
  if (!project) return c.json({ error: "project required" }, 400);
  if (!summary) return c.json({ error: "summary required" }, 400);

  stmts.expireOldHandovers.run();

  const handover = stmts.createHandover.get(
    from_agent, to_agent, project, summary,
    JSON.stringify(next_steps), JSON.stringify(blockers),
    JSON.stringify(files_touched), ttl
  ) as any;

  return c.json({ action: "created", handover });
});

// ─── Handover: List Open ─────────────────────────────────────────
app.get("/handovers", (c) => {
  const agent = c.req.query("agent");
  stmts.expireOldHandovers.run();

  const handovers = agent
    ? (stmts.getOpenHandovers.all(agent, agent) as any[])
    : (stmts.getOpenHandoversAll.all() as any[]);

  return c.json({
    handovers: handovers.map((h: any) => ({
      ...h,
      next_steps: JSON.parse(h.next_steps || "[]"),
      blockers: JSON.parse(h.blockers || "[]"),
      files_touched: JSON.parse(h.files_touched || "[]"),
    })),
    total: handovers.length,
  });
});

// ─── Handover: Get Single ────────────────────────────────────────
app.get("/handover/:id", (c) => {
  stmts.expireOldHandovers.run();
  const handover = stmts.getHandoverById.get(c.req.param("id")) as any;
  if (!handover) return c.json({ error: "not found" }, 404);
  return c.json({
    ...handover,
    next_steps: JSON.parse(handover.next_steps || "[]"),
    blockers: JSON.parse(handover.blockers || "[]"),
    files_touched: JSON.parse(handover.files_touched || "[]"),
  });
});

// ─── Handover: Accept ────────────────────────────────────────────
app.post("/handover/:id/accept", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const agent = String(body.agent || "").trim();
  if (!agent) return c.json({ error: "agent required" }, 400);

  const handover = stmts.acceptHandover.get(agent, c.req.param("id")) as any;
  if (!handover) {
    const existing = stmts.getHandoverById.get(c.req.param("id")) as any;
    if (!existing) return c.json({ error: "not found" }, 404);
    return c.json({ error: `handover already ${existing.status}` }, 409);
  }

  return c.json({
    action: "accepted",
    handover: {
      ...handover,
      next_steps: JSON.parse(handover.next_steps || "[]"),
      blockers: JSON.parse(handover.blockers || "[]"),
      files_touched: JSON.parse(handover.files_touched || "[]"),
    },
  });
});

export default app;
