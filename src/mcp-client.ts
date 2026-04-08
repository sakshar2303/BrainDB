#!/usr/bin/env node
/**
 * BrainDB MCP Thin-Client — Proxies MCP tool calls to REST API
 *
 * Runs locally as stdio MCP server. All data lives on the remote BrainDB API.
 * Configure in .mcp.json:
 *   { "command": "npx", "args": ["tsx", "src/mcp-client.ts"], "env": { "BRAINDB_URL": "http://localhost:3197" } }
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const BRAINDB_URL = process.env.BRAINDB_URL || "http://localhost:3197";

// TODO: Enable bearer token auth for MCP-to-API calls.
// Set BRAINDB_API_TOKEN in env to activate. The API server should validate
// this token via middleware (see api.ts AUTH_TOKEN check).
const BRAINDB_API_TOKEN = process.env.BRAINDB_API_TOKEN || "";

// Maximum allowed body size for outgoing requests (bytes)
const MAX_BODY_SIZE = 1_048_576; // 1 MB

async function api(path: string, body?: any, method?: "GET" | "POST" | "PUT" | "DELETE"): Promise<any> {
  // Input validation: path must be a relative path starting with /
  if (typeof path !== "string" || !path.startsWith("/") || path.includes("..")) {
    throw new Error(`[mcp-client] Invalid API path: "${path}" — must start with / and not contain ..`);
  }

  // Body validation: must be serializable and within size limits
  let serializedBody: string | undefined;
  if (body !== undefined) {
    if (body === null || (typeof body !== "object" && typeof body !== "string")) {
      throw new Error(`[mcp-client] Invalid request body for ${path}: expected object, got ${typeof body}`);
    }
    serializedBody = JSON.stringify(body);
    if (serializedBody.length > MAX_BODY_SIZE) {
      throw new Error(`[mcp-client] Request body for ${path} exceeds ${MAX_BODY_SIZE} bytes (got ${serializedBody.length})`);
    }
  }

  const resolvedMethod = method || (body !== undefined ? "POST" : "GET");
  const headers: Record<string, string> = {};
  if (serializedBody !== undefined) headers["Content-Type"] = "application/json";
  if (BRAINDB_API_TOKEN) headers["Authorization"] = `Bearer ${BRAINDB_API_TOKEN}`;

  let res: Response;
  try {
    res = await fetch(`${BRAINDB_URL}${path}`, {
      method: resolvedMethod,
      headers,
      body: serializedBody,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`[mcp-client] Failed to reach BrainDB at ${BRAINDB_URL}${path}: ${msg}`);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "(no body)");
    throw new Error(`[mcp-client] BrainDB ${resolvedMethod} ${path} returned ${res.status}: ${text.slice(0, 500)}`);
  }
  return res.json();
}

const server = new McpServer({ name: "braindb", version: "1.3.0" });

// ─── braindb_recall ─────────────────────────────────────────────
server.tool(
  "braindb_recall",
  "Search memories by keyword (FTS5) with optional type filter. Returns ranked results. Automatically filters out superseded memories and contradiction losers. Decisions get priority boost.",
  {
    query: z.string().describe("Search query (keywords, natural language)"),
    type: z.string().optional().describe("Filter: credential, service, project, feedback, lesson, issue, reference, user, note, research, decision"),
    limit: z.number().optional().default(10).describe("Max results (default 10)"),
  },
  async ({ query, type, limit }) => {
    const data = await api("/recall", { query, type, limit });
    const formatted = data.results
      .map((r: any) => {
        const decisionBadge = r.type === "decision" ? " **[DECISION]**" : "";
        return `## ${r.title} [${r.type}]${decisionBadge} (relevance: ${(r.relevance_v2 ?? r.relevance ?? 0).toFixed(2)})\n${r.content}\n_Tags: ${r.tags} | Importance: ${r.importance} | ID: ${r.id}_`;
      })
      .join("\n\n---\n\n");

    // Include handover results if present
    const handovers = (data.handovers || [])
      .map((h: any) => `## [Handover] ${h.project} (${h.status}) — from ${h.from_agent}\n${h.summary}\n**Next Steps:** ${(h.next_steps || []).join(", ")}\n**Blockers:** ${(h.blockers || []).join(", ") || "none"}\n_Created: ${h.created_at} | ID: ${h.id}_`)
      .join("\n\n---\n\n");
    const handoverSection = handovers ? `\n\n---\n\n### Also found in Handovers:\n\n${handovers}` : "";

    return {
      content: [{ type: "text" as const, text: data.total > 0 ? `Found ${data.results.length} memories${data.handovers?.length ? ` + ${data.handovers.length} handovers` : ""}:\n\n${formatted}${handoverSection}` : `No memories found for "${query}".` }],
    };
  }
);

// ─── braindb_remember ───────────────────────────────────────────
server.tool(
  "braindb_remember",
  "Store a new memory or update existing. Deduplicates by title+type. Use supersedes to mark old memories as replaced.",
  {
    type: z.enum(["credential", "service", "project", "feedback", "lesson", "issue", "reference", "user", "note", "research", "decision"]),
    title: z.string().describe("Short title"),
    content: z.string().describe("Full content (markdown)"),
    tags: z.array(z.string()).optional().default([]),
    importance: z.number().optional().default(3).describe("1-5, 5=critical"),
    supersedes: z.array(z.string()).optional().describe("Array of memory IDs this replaces (marks them as superseded)"),
  },
  async ({ type, title, content, tags, importance, supersedes }) => {
    const data = await api("/remember", { type, title, content, tags, importance, supersedes });
    let msg = `${data.action === "updated" ? "Updated" : "Created"} memory "${data.title}" (ID: ${data.id}, type: ${data.type}).`;
    if (data.superseded_count > 0) msg += ` Superseded ${data.superseded_count} old memories.`;
    return {
      content: [{ type: "text" as const, text: msg }],
    };
  }
);

// ─── braindb_decide ─────────────────────────────────────────────
server.tool(
  "braindb_decide",
  "Record a decision that supersedes older memories. Automatically marks old memories as replaced and resolves contradictions.",
  {
    title: z.string().describe("Decision title"),
    content: z.string().describe("Decision content / rationale"),
    supersedes: z.array(z.string()).optional().default([]).describe("Memory IDs this decision replaces"),
    tags: z.array(z.string()).optional().default([]),
    importance: z.number().optional().default(5).describe("1-5, decisions default to 5"),
  },
  async ({ title, content, supersedes, tags, importance }) => {
    const data = await api("/decide", { title, content, supersedes, tags, importance });
    let msg = `Decision recorded: "${data.title}" (ID: ${data.id}).`;
    if (data.superseded_count > 0) msg += ` ${data.superseded_count} old memories superseded.`;
    return {
      content: [{ type: "text" as const, text: msg }],
    };
  }
);

// ─── braindb_forget ─────────────────────────────────────────────
server.tool(
  "braindb_forget",
  "Delete or archive a memory. Soft-delete by default.",
  {
    id: z.string().describe("Memory ID"),
    hard: z.boolean().optional().default(false),
  },
  async ({ id, hard }) => {
    const data = await api("/forget", { id, hard });
    return {
      content: [{ type: "text" as const, text: `${data.action === "deleted" ? "Permanently deleted" : "Archived"} "${data.title}" (${id}).` }],
    };
  }
);

// ─── braindb_context ────────────────────────────────────────────
server.tool(
  "braindb_context",
  "Get relevant context for session start: active project, feedback rules, open issues, stats.",
  {
    project: z.string().optional().describe("Project name to focus on"),
    recent_hours: z.number().optional().default(48),
  },
  async ({ project, recent_hours }) => {
    const data = await api("/context", { project, recent_hours });
    const sections: string[] = [];

    if (data.project?.length > 0) {
      sections.push(`## Active Project: ${project}\n${data.project.map((p: any) => p.content).join("\n\n")}`);
    }
    if (data.recent?.length > 0) {
      sections.push(`## Recent Activity (last ${recent_hours}h)\n${data.recent.map((r: any) => `- **${r.title}** [${r.type}]: ${r.content.slice(0, 100)}...`).join("\n")}`);
    }
    if (data.feedback?.length > 0) {
      sections.push(`## Active Feedback Rules\n${data.feedback.map((f: any) => `- **${f.title}**: ${f.content.split("\n")[0]}`).join("\n")}`);
    }
    if (data.issues?.length > 0) {
      sections.push(`## Open Issues\n${data.issues.map((i: any) => `- **${i.title}**: ${i.content.split("\n")[0]}`).join("\n")}`);
    }
    sections.push(`## Memory Stats\nTotal: ${data.stats.total} memories (${data.stats.byType.map((s: any) => `${s.type}: ${s.count}`).join(", ")})`);

    return {
      content: [{ type: "text" as const, text: sections.join("\n\n---\n\n") || "No context available." }],
    };
  }
);

// ─── braindb_stats ──────────────────────────────────────────────
server.tool(
  "braindb_stats",
  "Get memory system statistics.",
  {},
  async () => {
    const data = await api("/stats");
    const lines = [
      `# BrainDB Stats`,
      ``,
      `**Total memories:** ${data.total}`,
      `**By type:** ${data.byType.map((s: any) => `${s.type} (${s.count})`).join(", ")}`,
      `**Accesses (24h):** ${data.accesses24h}`,
      `**DB size:** ${data.dbSizeKB} KB`,
      `**Relations:** ${data.relations}`,
      ``,
      `## Most Accessed`,
      ...data.topAccessed.map((m: any, i: number) => `${i + 1}. **${m.title}** [${m.type}] — ${m.access_count} accesses`),
    ];
    return { content: [{ type: "text" as const, text: lines.join("\n") }] };
  }
);

// ─── braindb_export ─────────────────────────────────────────────
server.tool(
  "braindb_export",
  "Export all memories as JSON.",
  {
    type: z.string().optional().describe("Export only specific type"),
  },
  async ({ type }) => {
    const data = await api("/export", { type });
    return {
      content: [{ type: "text" as const, text: `Exported ${data.total} memories as JSON.` }],
    };
  }
);

// ═══════════════════════════════════════════════════════════════
// PHASE 2 TOOLS
// ═══════════════════════════════════════════════════════════════

// ─── braindb_learn ──────────────────────────────────────────────
server.tool(
  "braindb_learn",
  "Auto-extract facts from text (ports, URLs, decisions, bugs, credentials). Stores new facts as memories.",
  {
    text: z.string().describe("Text to extract facts from (session log, notes, markdown)"),
    source: z.string().optional().describe("Source label (e.g. 'session-journal', 'chat')"),
  },
  async ({ text, source }) => {
    const data = await api("/learn", { text, source });
    const lines = [`Extracted ${data.extracted} facts, stored ${data.stored} new memories.`];
    if (data.facts.length > 0) {
      lines.push("");
      lines.push("**Stored:**");
      for (const f of data.facts) {
        lines.push(`- [${f.type}] ${f.title} (ID: ${f.id})`);
      }
    }
    return { content: [{ type: "text" as const, text: lines.join("\n") }] };
  }
);

// ─── braindb_link ───────────────────────────────────────────────
server.tool(
  "braindb_link",
  "Create a relation between two memories (knowledge graph edge).",
  {
    from_id: z.string().describe("Source memory ID"),
    to_id: z.string().describe("Target memory ID"),
    relation: z.enum(["uses", "depends_on", "part_of", "replaces", "related_to", "blocks", "owned_by"]).describe("Relation type"),
  },
  async ({ from_id, to_id, relation }) => {
    const data = await api("/link", { from_id, to_id, relation });
    return {
      content: [{ type: "text" as const, text: `Linked: "${data.from}" --[${data.relation}]--> "${data.to}"` }],
    };
  }
);

// ─── braindb_unlink ─────────────────────────────────────────────
server.tool(
  "braindb_unlink",
  "Remove a relation between two memories.",
  {
    from_id: z.string().describe("Source memory ID"),
    to_id: z.string().describe("Target memory ID"),
    relation: z.enum(["uses", "depends_on", "part_of", "replaces", "related_to", "blocks", "owned_by"]).describe("Relation type to remove"),
  },
  async ({ from_id, to_id, relation }) => {
    const data = await api("/link", { from_id, to_id, relation }, "DELETE");
    return {
      content: [{ type: "text" as const, text: `Unlinked: relation "${relation}" between ${from_id} and ${to_id} removed.` }],
    };
  }
);

// ─── braindb_graph ──────────────────────────────────────────────
server.tool(
  "braindb_graph",
  "Show all relations (outgoing + incoming) for a memory. Visualizes knowledge graph connections.",
  {
    id: z.string().describe("Memory ID to show relations for"),
  },
  async ({ id }) => {
    const data = await api(`/graph/${id}`);
    const lines = [`# Relations for: ${data.memory.title} [${data.memory.type}]`, ""];

    if (data.outgoing.length > 0) {
      lines.push("## Outgoing");
      for (const r of data.outgoing) {
        lines.push(`- --[${r.relation}]--> ${r.to_title || r.to_id} [${r.to_type || "?"}]`);
      }
    } else {
      lines.push("## Outgoing\n_none_");
    }

    lines.push("");

    if (data.incoming.length > 0) {
      lines.push("## Incoming");
      for (const r of data.incoming) {
        lines.push(`- <--[${r.relation}]-- ${r.from_title || r.from_id} [${r.from_type || "?"}]`);
      }
    } else {
      lines.push("## Incoming\n_none_");
    }

    return { content: [{ type: "text" as const, text: lines.join("\n") }] };
  }
);

// ─── braindb_decay ──────────────────────────────────────────────
server.tool(
  "braindb_decay",
  "Find and optionally archive stale memories (not accessed recently, low access count). Dry-run by default.",
  {
    days: z.number().optional().default(90).describe("Memories older than N days (default 90)"),
    max_access: z.number().optional().default(3).describe("Max access count threshold (default 3)"),
    dry_run: z.boolean().optional().default(true).describe("If true, only list stale memories without archiving (default true)"),
  },
  async ({ days, max_access, dry_run }) => {
    const data = await api("/decay", { days, max_access, dry_run });
    const lines = [
      `# Decay ${data.action === "dry_run" ? "(DRY RUN)" : "(ARCHIVED)"}`,
      `Criteria: older than ${data.criteria.days} days, max ${data.criteria.maxAccess} accesses`,
      `Found: ${data.count} stale memories`,
      "",
    ];
    if (data.memories.length > 0) {
      for (const m of data.memories) {
        lines.push(`- [${m.type}] ${m.title} (accesses: ${m.access_count}, ID: ${m.id})`);
      }
    }
    if (data.action === "dry_run" && data.count > 0) {
      lines.push("", "_Run with dry_run=false to archive these._");
    }
    return { content: [{ type: "text" as const, text: lines.join("\n") }] };
  }
);

// ─── braindb_smart_context ──────────────────────────────────────
server.tool(
  "braindb_smart_context",
  "CWD/Git-aware context loading. Infers project from working directory and git branch, returns relevant memories.",
  {
    cwd: z.string().describe("Current working directory path"),
    git_branch: z.string().optional().describe("Current git branch name"),
    git_remote: z.string().optional().describe("Git remote URL"),
  },
  async ({ cwd, git_branch, git_remote }) => {
    const data = await api("/smart-context", { cwd, git_branch, git_remote });
    const sections: string[] = [];

    if (data.inferred_project) {
      sections.push(`## Inferred Project: ${data.inferred_project}`);
    } else {
      sections.push("## No project inferred from CWD/branch");
    }

    if (data.project?.length > 0) {
      sections.push(`## Project Memories\n${data.project.map((p: any) => `- **${p.title}**: ${p.content.slice(0, 120)}...`).join("\n")}`);
    }
    if (data.services?.length > 0) {
      sections.push(`## Related Services\n${data.services.map((s: any) => `- **${s.title}**: ${s.content.slice(0, 100)}...`).join("\n")}`);
    }
    if (data.feedback?.length > 0) {
      sections.push(`## Feedback Rules\n${data.feedback.map((f: any) => `- **${f.title}**: ${f.content.split("\n")[0]}`).join("\n")}`);
    }
    if (data.issues?.length > 0) {
      sections.push(`## Open Issues\n${data.issues.map((i: any) => `- **${i.title}**: ${i.content.split("\n")[0]}`).join("\n")}`);
    }
    if (data.recent?.length > 0) {
      sections.push(`## Recent Activity\n${data.recent.map((r: any) => `- **${r.title}** [${r.type}]`).join("\n")}`);
    }
    if (data.active_agents?.length > 0) {
      sections.push(`## Active Agents\n${data.active_agents.map((a: any) => `- **${a.agent_id}** (${a.agent_type}) — ${a.current_task || "idle"} | CWD: ${a.cwd || "?"}`).join("\n")}`);
    }
    if (data.active_claims?.length > 0) {
      sections.push(`## Active Claims\n${data.active_claims.map((cl: any) => `- \`${cl.scope}\` → **${cl.owner}** (expires ${cl.expires_at}) ${cl.meta?.task || ""}`).join("\n")}`);
    }
    if (data.open_handovers?.length > 0) {
      sections.push(`## Open Handovers\n${data.open_handovers.map((h: any) => `- **${h.project}** from ${h.from_agent}: ${h.summary.slice(0, 100)}... [ID: ${h.id}]`).join("\n")}`);
    }
    sections.push(`## Stats\nTotal: ${data.stats.total} memories`);

    return {
      content: [{ type: "text" as const, text: sections.join("\n\n---\n\n") || "No context available." }],
    };
  }
);

// ─── braindb_hybrid_search ──────────────────────────────────────
server.tool(
  "braindb_hybrid_search",
  "Hybrid search combining FTS5 keyword search + semantic embeddings with RRF fusion. Best for natural language queries.",
  {
    query: z.string().describe("Search query (natural language or keywords)"),
    limit: z.number().optional().default(10).describe("Max results (default 10)"),
  },
  async ({ query, limit }) => {
    const data = await api("/hybrid-search", { query, limit });
    const methodLabel = data.method === "hybrid" ? "Hybrid (FTS5 + Semantic)" : "FTS5 only (Ollama unavailable)";
    const formatted = data.results
      .map((r: any) => {
        if (r.source === "handover") {
          return `## [Handover] ${r.project} (${r.status}) — from ${r.from_agent} (score: ${(r.hybrid_score ?? 0).toFixed(4)})\n${r.summary?.slice(0, 300)}...\n**Next Steps:** ${(r.next_steps || []).join(", ")}\n_ID: ${r.id}_`;
        }
        return `## ${r.title} [${r.type}] (score: ${(r.hybrid_score ?? 0).toFixed(4)})\n${r.content?.slice(0, 300)}...\n_Tags: ${r.tags} | ID: ${r.id}_`;
      })
      .join("\n\n---\n\n");

    const header = `Search method: ${methodLabel} | FTS: ${data.fts_count} hits, Semantic: ${data.semantic_count} hits, Handovers: ${data.handover_count ?? 0} hits\n\n`;
    return {
      content: [{ type: "text" as const, text: data.total > 0 ? `${header}Found ${data.total} results:\n\n${formatted}` : `No results for "${query}".` }],
    };
  }
);

// ═══════════════════════════════════════════════════════════════
// PHASE 3: MULTI-AGENT COORDINATION
// ═══════════════════════════════════════════════════════════════

// ─── braindb_claim ──────────────────────────────────────────────
server.tool(
  "braindb_claim",
  "Claim a file/directory/project scope before editing. Other agents will see this claim and avoid conflicts. Advisory lock — auto-expires after TTL.",
  {
    owner: z.string().describe("Your agent ID (e.g. 'claude-code-macbook', 'codex-session-1')"),
    scope: z.string().describe("What you're claiming (e.g. 'file:src/api.ts', 'dir:src/', 'project:braindb')"),
    scope_type: z.enum(["file", "dir", "project"]).default("file").describe("Scope type"),
    ttl: z.string().optional().default("+30 minutes").describe("Time-to-live (SQLite modifier, e.g. '+30 minutes', '+1 hour')"),
    task: z.string().optional().describe("What you're doing (for other agents to see)"),
  },
  async ({ owner, scope, scope_type, ttl, task }) => {
    const data = await api("/claim", { owner, scope, scope_type, ttl, meta: { task } });
    if (data.error) {
      return { content: [{ type: "text" as const, text: `⚠️ CONFLICT: ${data.error}\nClaimed by: ${data.claimed_by}\nExpires: ${data.expires_at}\nTask: ${data.meta?.task || "unknown"}` }] };
    }
    return { content: [{ type: "text" as const, text: `✅ Claimed: ${scope} (${scope_type})\nOwner: ${owner}\nExpires: ${data.expires_at}` }] };
  }
);

// ─── braindb_release ────────────────────────────────────────────
server.tool(
  "braindb_release",
  "Release a previously claimed scope, or release all your claims.",
  {
    owner: z.string().describe("Your agent ID"),
    scope: z.string().optional().describe("Specific scope to release (omit to release all)"),
  },
  async ({ owner, scope }) => {
    const data = await api("/claim", { owner, scope }, "DELETE");
    return { content: [{ type: "text" as const, text: scope ? `Released: ${scope}` : `Released all claims for ${owner}` }] };
  }
);

// ─── braindb_claims ─────────────────────────────────────────────
server.tool(
  "braindb_claims",
  "Check active work claims. Use before editing files to avoid conflicts with other agents.",
  {
    scope: z.string().optional().describe("Check specific scope (e.g. 'file:src/api.ts')"),
  },
  async ({ scope }) => {
    const params = scope ? `?scope=${encodeURIComponent(scope)}` : "";
    const data = await api(`/claims${params}`);

    if (scope) {
      if (!data.claimed) return { content: [{ type: "text" as const, text: `✅ ${scope} is FREE — no active claims.` }] };
      return { content: [{ type: "text" as const, text: `⚠️ ${scope} is CLAIMED by ${data.owner}\nExpires: ${data.expires_at}\nTask: ${JSON.parse(data.meta || "{}").task || "unknown"}` }] };
    }

    if (!data.claims?.length) return { content: [{ type: "text" as const, text: "No active claims." }] };

    const list = data.claims.map((cl: any) =>
      `- **${cl.scope}** (${cl.scope_type}) → ${cl.owner} | expires ${cl.expires_at} | ${cl.meta?.task || ""}`
    ).join("\n");
    return { content: [{ type: "text" as const, text: `# Active Claims (${data.total})\n\n${list}` }] };
  }
);

// ─── braindb_heartbeat ──────────────────────────────────────────
server.tool(
  "braindb_heartbeat",
  "Register/update this agent in the registry. Call at session start and periodically. Other agents can see who is working where.",
  {
    agent_id: z.string().describe("Unique agent ID (e.g. 'claude-code-macbook')"),
    agent_type: z.string().describe("Agent type: claude-code, codex, cursor, custom"),
    cwd: z.string().optional().describe("Current working directory"),
    current_task: z.string().optional().describe("What you're currently doing"),
  },
  async ({ agent_id, agent_type, cwd, current_task }) => {
    const data = await api("/agent/heartbeat", { agent_id, agent_type, cwd, current_task });
    return { content: [{ type: "text" as const, text: `Agent registered: ${agent_id} (${agent_type})` }] };
  }
);

// ─── braindb_agents ─────────────────────────────────────────────
server.tool(
  "braindb_agents",
  "Show all active agents in the registry. See who is working on what.",
  {
    all: z.boolean().optional().default(false).describe("Show inactive agents too"),
  },
  async ({ all }) => {
    const data = await api(`/agents${all ? "?status=all" : ""}`);
    if (!data.agents?.length) return { content: [{ type: "text" as const, text: "No active agents." }] };

    const list = data.agents.map((a: any) =>
      `- **${a.agent_id}** (${a.agent_type}) [${a.status}]\n  CWD: ${a.cwd || "?"} | Task: ${a.current_task || "idle"} | Last seen: ${a.last_seen}`
    ).join("\n");
    return { content: [{ type: "text" as const, text: `# Agent Registry (${data.total})\n\n${list}` }] };
  }
);

// ─── braindb_backup ─────────────────────────────────────────────
server.tool(
  "braindb_backup",
  "Create a full SQLite backup of the BrainDB database. Use before risky operations or at session end.",
  {
    agent: z.string().optional().default("mcp").describe("Who triggered the backup"),
  },
  async ({ agent }) => {
    const data = await api("/backup", { agent, type: "full" });
    if (data.error) return { content: [{ type: "text" as const, text: `❌ Backup failed: ${data.error}` }] };
    return { content: [{ type: "text" as const, text: `✅ Backup created: ${data.path} (${data.size_kb} KB)` }] };
  }
);

// ─── braindb_research ───────────────────────────────────────────
server.tool(
  "braindb_research",
  "Store web research results as a memory. Automatically tagged with sources, query, and search date. Use after any web search to build institutional knowledge.",
  {
    query: z.string().describe("What was searched for"),
    findings: z.string().describe("Key findings / summary of the research"),
    sources: z.array(z.string()).optional().default([]).describe("URLs of sources consulted"),
    importance: z.number().optional().default(3).describe("1-5, how important is this research"),
  },
  async ({ query, findings, sources, importance }) => {
    const content = `## Query\n${query}\n\n## Findings\n${findings}\n\n## Sources\n${sources.map(s => `- ${s}`).join("\n") || "none"}\n\n_Searched: ${new Date().toISOString()}_`;
    const data = await api("/remember", {
      type: "research",
      title: `Research: ${query.slice(0, 80)}`,
      content,
      tags: ["research", "web-search", ...sources.slice(0, 5).map(s => new URL(s).hostname).filter(Boolean)],
      importance,
    });
    return { content: [{ type: "text" as const, text: `📚 Research stored: "${query.slice(0, 60)}..." (ID: ${data.id})` }] };
  }
);

// ─── braindb_handover ───────────────────────────────────────────
server.tool(
  "braindb_handover",
  "Create a handover when finishing work. Passes context to the next AI agent: what was done, next steps, blockers, files touched.",
  {
    from_agent: z.string().describe("Your agent ID"),
    project: z.string().describe("Project name"),
    summary: z.string().describe("What was done in this session"),
    next_steps: z.array(z.string()).optional().default([]).describe("Next steps for the receiving agent"),
    blockers: z.array(z.string()).optional().default([]).describe("Known blockers"),
    files_touched: z.array(z.string()).optional().default([]).describe("Files that were modified"),
    to_agent: z.string().optional().describe("Target agent (omit = anyone)"),
  },
  async ({ from_agent, project, summary, next_steps, blockers, files_touched, to_agent }) => {
    const data = await api("/handover", {
      from_agent, to_agent, project, summary, next_steps, blockers, files_touched,
    });
    const h = data.handover;
    const text = [
      `Handover created (ID: ${h.id})`,
      `From: ${from_agent} → To: ${to_agent || "anyone"}`,
      `Project: ${project} | Expires: ${h.expires_at}`,
      `\n## Summary\n${summary}`,
      next_steps?.length ? `\n## Next Steps\n${next_steps.map((s: string) => `- ${s}`).join("\n")}` : "",
      blockers?.length ? `\n## Blockers\n${blockers.map((b: string) => `- ${b}`).join("\n")}` : "",
      files_touched?.length ? `\n## Files\n${files_touched.map((f: string) => `- \`${f}\``).join("\n")}` : "",
    ].filter(Boolean).join("\n");
    return { content: [{ type: "text" as const, text }] };
  }
);

// ─── braindb_handovers ──────────────────────────────────────────
server.tool(
  "braindb_handovers",
  "List open handovers waiting to be picked up. Call at session start to see if another agent left work for you.",
  {
    agent: z.string().optional().describe("Your agent ID (filters handovers for you)"),
    accept_id: z.string().optional().describe("Handover ID to accept"),
  },
  async ({ agent, accept_id }) => {
    if (accept_id && agent) {
      const data = await api(`/handover/${accept_id}/accept`, { agent });
      if (data.error) return { content: [{ type: "text" as const, text: `Error: ${data.error}` }] };
      const h = data.handover;
      const text = [
        `Accepted handover ${h.id} from ${h.from_agent}`,
        `Project: ${h.project}`,
        `\n## Summary\n${h.summary}`,
        h.next_steps?.length ? `\n## Next Steps\n${h.next_steps.map((s: string) => `- ${s}`).join("\n")}` : "",
        h.blockers?.length ? `\n## Blockers\n${h.blockers.map((b: string) => `- ${b}`).join("\n")}` : "",
      ].filter(Boolean).join("\n");
      return { content: [{ type: "text" as const, text }] };
    }

    const params = agent ? `?agent=${encodeURIComponent(agent)}` : "";
    const data = await api(`/handovers${params}`);
    if (!data.handovers?.length) return { content: [{ type: "text" as const, text: "No open handovers." }] };

    const list = data.handovers.map((h: any) => [
      `### ${h.project} (ID: ${h.id})`,
      `From: **${h.from_agent}** → To: ${h.to_agent || "anyone"} | Expires: ${h.expires_at}`,
      h.summary,
      h.next_steps?.length ? `Next: ${h.next_steps.join(", ")}` : "",
      h.blockers?.length ? `Blockers: ${h.blockers.join(", ")}` : "",
    ].filter(Boolean).join("\n")).join("\n\n---\n\n");

    return { content: [{ type: "text" as const, text: `# Open Handovers (${data.total})\n\n${list}` }] };
  }
);

// ═══════════════════════════════════════════════════════════════
// PHASE 4: CONTRADICTION DETECTION
// ═══════════════════════════════════════════════════════════════

// ─── braindb_contradictions ────────────────────────────────────
server.tool(
  "braindb_contradictions",
  "Show open contradictions in BrainDB. Contradictions are auto-detected when memories conflict (port conflicts, content conflicts, status conflicts, decision reversals).",
  {
    status: z.enum(["open", "all"]).optional().default("open").describe("Filter: 'open' (default) or 'all'"),
    resolve_id: z.string().optional().describe("Contradiction ID to resolve"),
    dismiss_id: z.string().optional().describe("Contradiction ID to dismiss"),
    check_id: z.string().optional().describe("Memory ID to manually check for contradictions"),
    agent: z.string().optional().default("mcp").describe("Agent resolving/dismissing"),
  },
  async ({ status, resolve_id, dismiss_id, check_id, agent }) => {
    // Resolve action
    if (resolve_id) {
      const data = await api(`/contradictions/${resolve_id}/resolve`, { agent: agent || "mcp" });
      if (data.error) return { content: [{ type: "text" as const, text: `Error: ${data.error}` }] };
      return { content: [{ type: "text" as const, text: `Resolved contradiction ${resolve_id}: ${data.contradiction.description}` }] };
    }

    // Dismiss action
    if (dismiss_id) {
      const data = await api(`/contradictions/${dismiss_id}/dismiss`, { agent: agent || "mcp" });
      if (data.error) return { content: [{ type: "text" as const, text: `Error: ${data.error}` }] };
      return { content: [{ type: "text" as const, text: `Dismissed contradiction ${dismiss_id}: ${data.contradiction.description}` }] };
    }

    // Manual check
    if (check_id) {
      const data = await api("/contradictions/check", { id: check_id });
      if (data.error) return { content: [{ type: "text" as const, text: `Error: ${data.error}` }] };
      if (data.found === 0) return { content: [{ type: "text" as const, text: `No contradictions found for "${data.checked}".` }] };
      const list = data.contradictions.map((c: any) =>
        `- [${c.severity.toUpperCase()}] ${c.type}: ${c.description} (ID: ${c.id})`
      ).join("\n");
      return { content: [{ type: "text" as const, text: `Found ${data.found} contradictions for "${data.checked}":\n\n${list}` }] };
    }

    // List contradictions
    const params = status === "all" ? "?status=all" : "";
    const data = await api(`/contradictions${params}`);

    if (!data.contradictions?.length) {
      const statsLine = data.stats ? ` (${Object.entries(data.stats).map(([k, v]) => `${k}: ${v}`).join(", ")})` : "";
      return { content: [{ type: "text" as const, text: `No ${status === "all" ? "" : "open "}contradictions.${statsLine}` }] };
    }

    const severityIcon = (s: string) => s === "high" ? "!!!" : s === "medium" ? "!!" : "!";

    const list = data.contradictions.map((c: any) => [
      `### ${severityIcon(c.severity)} [${c.type}] (${c.severity})`,
      c.description,
      `Memory A: "${c.memory_a_title}" [${c.memory_a_type}] (${c.memory_a_id})`,
      `Memory B: "${c.memory_b_title}" [${c.memory_b_type}] (${c.memory_b_id})`,
      `Status: ${c.status} | Created: ${c.created_at} | ID: ${c.id}`,
    ].join("\n")).join("\n\n---\n\n");

    const statsLine = data.stats ? `\n\nStats: ${Object.entries(data.stats).map(([k, v]) => `${k}: ${v}`).join(", ")}` : "";

    return {
      content: [{
        type: "text" as const,
        text: `# Contradictions (${data.total})\n\n${list}${statsLine}`,
      }],
    };
  }
);

// ─── braindb_capabilities ──────────────────────────────────────
server.tool(
  "braindb_capabilities",
  "Show BrainDB API capabilities — all endpoints, features, memory types, relation types. Useful for discovering what BrainDB can do.",
  {},
  async () => {
    const data = await api("/capabilities");
    const sections = Object.entries(data.endpoints as Record<string, Record<string, string>>)
      .map(([category, endpoints]) => {
        const lines = Object.entries(endpoints).map(([route, desc]) => `  ${route} — ${desc}`).join("\n");
        return `## ${category}\n${lines}`;
      }).join("\n\n");

    const features = (data.features as string[]).map((f) => `- ${f}`).join("\n");

    return {
      content: [{
        type: "text" as const,
        text: `# BrainDB ${data.version}\n${data.description}\n\n${sections}\n\n## Features\n${features}\n\n## Memory Types\n${(data.memory_types as string[]).join(", ")}\n\n## Relation Types\n${(data.relation_types as string[]).join(", ")}`,
      }],
    };
  }
);

// ─── braindb_entities ─────────────────────────────────────────
server.tool(
  "braindb_entities",
  "List or search entities (people, services, projects, technologies) tracked across memories. Shows mention counts and profiles.",
  {
    type: z.string().optional().describe("Filter: person, service, project, organization, technology"),
    query: z.string().optional().describe("Search name/aliases"),
    limit: z.number().optional().default(30).describe("Max results"),
  },
  async ({ type, query, limit }) => {
    const params = new URLSearchParams();
    if (type) params.set("type", type);
    if (query) params.set("q", query);
    if (limit) params.set("limit", String(limit));
    const data = await api(`/entities?${params}`);
    if (!data.entities?.length) return { content: [{ type: "text" as const, text: "No entities found." }] };
    const list = data.entities.map((e: any) => `- **${e.name}** [${e.type}] — ${e.mention_count} mentions (ID: ${e.id})`).join("\n");
    return { content: [{ type: "text" as const, text: `# Entities (${data.total})\n\n${list}` }] };
  }
);

// ─── braindb_entity_extract ──────────────────────────────────
server.tool(
  "braindb_entity_extract",
  "Auto-extract entities (people, services, projects, tech) from text. Optionally link to a memory.",
  {
    text: z.string().describe("Text to extract entities from"),
    memory_id: z.string().optional().describe("Memory ID to link extracted entities to"),
  },
  async ({ text, memory_id }) => {
    const data = await api("/entities/extract", { text, memory_id });
    if (!data.extracted?.length) return { content: [{ type: "text" as const, text: "No entities found in text." }] };
    const list = data.extracted.map((e: any) => `- **${e.name}** [${e.type}] (mentions: ${e.mention_count})`).join("\n");
    return { content: [{ type: "text" as const, text: `Extracted ${data.total} entities:\n\n${list}` }] };
  }
);

// ─── braindb_graph_view ──────────────────────────────────────
server.tool(
  "braindb_graph_view",
  "View the Knowledge Graph: all entities and their relations in a visualization-ready format. Shows how services, people, projects, IPs, devices, and technologies are connected.",
  {
    type: z.string().optional().describe("Filter entities by type: person, service, project, device, ip, domain, technology, organization"),
    limit: z.number().optional().default(200).describe("Max entities to return (default 200)"),
  },
  async ({ type, limit }) => {
    const params = new URLSearchParams();
    if (type) params.set("type", type);
    if (limit) params.set("limit", String(limit));
    const data = await api(`/graph?${params}`);

    const nodesByType: Record<string, string[]> = {};
    for (const node of data.nodes || []) {
      if (!nodesByType[node.type]) nodesByType[node.type] = [];
      nodesByType[node.type].push(`${node.label} (${node.mentions} mentions)`);
    }

    const sections: string[] = [
      `# Knowledge Graph`,
      `Entities: ${data.stats.total_entities} | Relations: ${data.stats.total_relations}`,
      `Showing: ${data.stats.nodes_returned} nodes, ${data.stats.edges_returned} edges`,
      "",
    ];

    for (const [type, names] of Object.entries(nodesByType)) {
      sections.push(`## ${type} (${names.length})`);
      sections.push(names.map(n => `- ${n}`).join("\n"));
    }

    if ((data.edges || []).length > 0) {
      sections.push("\n## Relations");
      const edgeLines = (data.edges || []).slice(0, 50).map((e: any) => {
        const srcNode = data.nodes.find((n: any) => n.id === e.source);
        const tgtNode = data.nodes.find((n: any) => n.id === e.target);
        return `- ${srcNode?.label || e.source} --[${e.label}]--> ${tgtNode?.label || e.target} (weight: ${e.weight})`;
      });
      sections.push(edgeLines.join("\n"));
    }

    if (data.stats.top_entities?.length > 0) {
      sections.push("\n## Top Entities");
      sections.push(data.stats.top_entities.map((e: any) => `- **${e.name}** [${e.type}] — ${e.mentions} mentions`).join("\n"));
    }

    return { content: [{ type: "text" as const, text: sections.join("\n") }] };
  }
);

// ─── braindb_graph_entity ────────────────────────────────────
server.tool(
  "braindb_graph_entity",
  "Get details of a specific entity in the Knowledge Graph: all its relations, connected entities, and memory mentions.",
  {
    id: z.string().describe("Entity ID to look up"),
  },
  async ({ id }) => {
    const data = await api(`/graph/entity/${id}`);
    if (data.error) return { content: [{ type: "text" as const, text: `Error: ${data.error}` }] };

    const lines = [
      `# ${data.entity.name} [${data.entity.type}]`,
      `Mentions: ${data.entity.mention_count} | First seen: ${data.entity.first_seen} | Last seen: ${data.entity.last_seen}`,
    ];

    if (data.relations.outgoing.length > 0) {
      lines.push("\n## Outgoing Relations");
      for (const r of data.relations.outgoing) {
        lines.push(`- --[${r.relation}]--> **${r.target.name}** [${r.target.type}] (weight: ${r.weight})`);
      }
    }

    if (data.relations.incoming.length > 0) {
      lines.push("\n## Incoming Relations");
      for (const r of data.relations.incoming) {
        lines.push(`- <--[${r.relation}]-- **${r.source.name}** [${r.source.type}] (weight: ${r.weight})`);
      }
    }

    if (data.mentions.length > 0) {
      lines.push(`\n## Mentioned in (${data.mentions.length} memories)`);
      for (const m of data.mentions.slice(0, 10)) {
        lines.push(`- **${m.title}** [${m.type}] — "${m.context?.slice(0, 80) || ""}" (${m.memory_id})`);
      }
    }

    return { content: [{ type: "text" as const, text: lines.join("\n") }] };
  }
);

// ─── braindb_graph_extract ──────────────────────────────────
server.tool(
  "braindb_graph_extract",
  "Run entity extraction (backfill) over all memories. Extracts people, services, projects, IPs, devices, domains, technologies and infers relations between them. Regex-based, no LLM needed.",
  {
    batch_size: z.number().optional().default(100).describe("How many memories to process (default 100)"),
  },
  async ({ batch_size }) => {
    const data = await api("/graph/extract", { batch_size });
    return {
      content: [{
        type: "text" as const,
        text: `Knowledge Graph extraction complete:\n- Memories processed: ${data.memories_processed}\n- Entities found: ${data.entities_found}\n- Relations inferred: ${data.relations_inferred}\n\nGraph stats: ${data.stats.total_entities} entities, ${data.stats.total_relations} relations, ${data.stats.total_mentions} mentions`,
      }],
    };
  }
);

// ─── braindb_webhook ─────────────────────────────────────────
server.tool(
  "braindb_webhook",
  "View recent webhook logs. Webhooks allow external systems (Git, Grafana, etc.) to push events into BrainDB as memories.",
  {
    limit: z.number().optional().default(20).describe("Max log entries to return"),
  },
  async ({ limit }) => {
    const data = await api(`/webhooks?limit=${limit}`);
    if (!data.logs?.length) return { content: [{ type: "text" as const, text: "No webhook events received yet.\n\nWebhook URL: POST /webhook/:source (git, grafana, generic)" }] };
    const list = data.logs.map((l: any) =>
      `- [${l.source}] ${l.status} — memory: ${l.memory_id || "none"} | ${l.created_at}`
    ).join("\n");
    return { content: [{ type: "text" as const, text: `# Webhook Log (${data.total})\n\n${list}\n\nWebhook URL: POST /webhook/:source (git, grafana, generic)` }] };
  }
);

// ─── braindb_embeddings ──────────────────────────────────────
server.tool(
  "braindb_embeddings",
  "Manage embedding cache — check coverage stats or trigger reindexing of uncached memories.",
  {
    action: z.enum(["stats", "reindex"]).describe("stats = show coverage, reindex = compute missing embeddings"),
    batch_size: z.number().optional().default(50).describe("Batch size for reindex (default 50)"),
  },
  async ({ action, batch_size }) => {
    if (action === "stats") {
      const data = await api("/embeddings/stats");
      return { content: [{ type: "text" as const, text: `Embedding Cache: ${data.coverage} coverage (${data.indexable_memories} indexable)\n${JSON.stringify(data.models, null, 2)}` }] };
    }
    const data = await api("/embeddings/reindex", { batch_size });
    return { content: [{ type: "text" as const, text: `Reindex: ${data.newly_indexed} newly indexed. ${data.remaining || 0} remaining.\n${JSON.stringify(data.cache, null, 2)}` }] };
  }
);

// ─── braindb_invalidate ──────────────────────────────────────
server.tool(
  "braindb_invalidate",
  "Invalidate a fact (mark as no longer current). Optionally link to a successor memory.",
  {
    id: z.string().describe("Memory ID to invalidate"),
    successor_id: z.string().optional().describe("ID of the newer/replacement memory"),
  },
  async ({ id, successor_id }) => {
    const data = await api("/invalidate", { id, successor_id });
    return { content: [{ type: "text" as const, text: `Invalidated: ${data.id} (valid_to: ${data.valid_to})${data.successor_id ? ` → successor: ${data.successor_id}` : ""}` }] };
  }
);

// ─── braindb_confirm ─────────────────────────────────────────
server.tool(
  "braindb_confirm",
  "Confirm a fact is still valid — resets freshness/confidence to 1.0.",
  {
    id: z.string().describe("Memory ID to confirm"),
    agent: z.string().optional().default("claude").describe("Who confirms"),
  },
  async ({ id, agent }) => {
    const data = await api("/confirm", { id, agent });
    return { content: [{ type: "text" as const, text: `Confirmed: ${data.id} — confidence reset to 1.0 (valid_from: ${data.valid_from})` }] };
  }
);

// ─── braindb_verify_contradiction ────────────────────────────
server.tool(
  "braindb_verify_contradiction",
  "Use LLM (Mistral/Ollama) to verify if a detected contradiction is real or a false positive. Auto-dismisses if confidence > 0.7 and not a real contradiction.",
  {
    id: z.string().describe("Contradiction ID to verify"),
  },
  async ({ id }) => {
    const data = await api("/contradictions/verify", { id });
    const verdict = data.llm_verdict;
    return { content: [{ type: "text" as const, text: `LLM Verdict (${data.llm_provider}):\n- Contradiction: ${verdict.is_contradiction}\n- Confidence: ${verdict.confidence}\n- Explanation: ${verdict.explanation}\n- Resolution: ${verdict.resolution}\n\nAuto-action: ${data.auto_action} | Status: ${data.status}` }] };
  }
);

// ─── braindb_stale ───────────────────────────────────────────
server.tool(
  "braindb_stale",
  "Find stale facts with low freshness scores that need review or confirmation.",
  {
    threshold: z.number().optional().default(0.3).describe("Freshness threshold (0-1, default 0.3)"),
    limit: z.number().optional().default(20).describe("Max results"),
  },
  async ({ threshold, limit }) => {
    const data = await api(`/stale?threshold=${threshold}&limit=${limit}`);
    if (!data.stale?.length) return { content: [{ type: "text" as const, text: `No stale facts below threshold ${threshold}.` }] };
    const list = data.stale.map((s: any) => `- **${s.title}** [${s.type}] — freshness: ${s.freshness?.toFixed(2)} (${s.days_since_valid}d old, ID: ${s.id})`).join("\n");
    return { content: [{ type: "text" as const, text: `# Stale Facts (${data.total}, threshold: ${threshold})\n\n${list}` }] };
  }
);

// ─── braindb_review_start ───────────────────────────────────
server.tool(
  "braindb_review_start",
  "Start a new code review session. Returns session ID for tracking findings.",
  {
    project: z.string().describe("Project name (e.g. 'BrainDB', 'Bo-Jitsu Tracker')"),
    description: z.string().optional().describe("What is being reviewed"),
    files: z.array(z.string()).describe("Files being reviewed"),
    agents: z.array(z.string()).optional().default(["codestral", "mistral-architect", "security"]).describe("Which agents to use"),
  },
  async ({ project, description, files, agents }) => {
    const data = await api("/api/review/session", { project, description, files, agents });
    return {
      content: [{ type: "text" as const, text: `Review session created: ${data.session.id}\nProject: ${project}\nFiles: ${files.join(", ")}\nAgents: ${agents.join(", ")}\n\nUse braindb_review_findings to submit findings for this session.` }],
    };
  }
);

// ─── braindb_review_findings ────────────────────────────────
server.tool(
  "braindb_review_findings",
  "Submit code review findings (batch). Each finding has severity, category, title, description.",
  {
    session_id: z.string().describe("Review session ID from braindb_review_start"),
    agent: z.string().describe("Agent name submitting findings (e.g. 'codestral', 'claude')"),
    findings: z.array(z.object({
      severity: z.enum(["critical", "high", "medium", "low", "info"]),
      category: z.enum(["security", "bug", "performance", "architecture", "ux", "style"]),
      file_path: z.string().optional(),
      line_number: z.number().optional(),
      title: z.string(),
      description: z.string(),
      fix_suggestion: z.string().optional(),
    })).describe("Array of findings"),
  },
  async ({ session_id, agent, findings }) => {
    const batch = findings.map(f => ({ ...f, session_id, agent }));
    const data = await api("/api/review/findings/batch", { findings: batch });
    return {
      content: [{ type: "text" as const, text: `Submitted ${data.created} findings for session ${session_id} (agent: ${agent}, duplicates skipped: ${data.duplicates}).` }],
    };
  }
);

// ─── braindb_review_decide ──────────────────────────────────
server.tool(
  "braindb_review_decide",
  "Accept, reject, or mark a finding as duplicate/fixed. Updates finding status and tracks agent stats.",
  {
    finding_id: z.string().describe("Finding ID to decide on"),
    status: z.enum(["accepted", "rejected", "duplicate", "fixed"]).describe("Decision"),
    decided_by: z.string().optional().default("claude").describe("Who made the decision"),
    duplicate_of: z.string().optional().describe("If duplicate, ID of the original finding"),
  },
  async ({ finding_id, status, decided_by, duplicate_of }) => {
    const body: any = { status, decided_by };
    if (duplicate_of) body.duplicate_of = duplicate_of;
    const data = await api(`/api/review/finding/${finding_id}`, body, "PUT" as any);
    return {
      content: [{ type: "text" as const, text: `Finding ${finding_id}: ${status}${duplicate_of ? ` (duplicate of ${duplicate_of})` : ""} — decided by ${decided_by}` }],
    };
  }
);

// ─── braindb_review_stats ───────────────────────────────────
server.tool(
  "braindb_review_stats",
  "Get review statistics per agent: total findings, acceptance rate, false positive rate.",
  {},
  async () => {
    const data = await api("/api/review/stats");
    if (!data.agents?.length) return { content: [{ type: "text" as const, text: "No review data yet." }] };
    const lines = data.agents.map((a: any) =>
      `**${a.agent}**: ${a.total} findings (accepted: ${a.accepted}, rejected: ${a.rejected}, duplicates: ${a.duplicates}, fixed: ${a.fixed}, false-positive: ${a.false_positive_pct}%)`
    );
    return { content: [{ type: "text" as const, text: `# Review Agent Stats\n\n${lines.join("\n")}` }] };
  }
);

// ─── braindb_review_sessions ────────────────────────────────
server.tool(
  "braindb_review_sessions",
  "List recent review sessions with status and finding counts.",
  {
    limit: z.number().optional().default(10).describe("Max sessions to return"),
  },
  async ({ limit }) => {
    const data = await api(`/api/review/sessions?limit=${limit}`);
    if (!data.sessions?.length) return { content: [{ type: "text" as const, text: "No review sessions yet." }] };
    const lines = data.sessions.map((s: any) =>
      `- **${s.project}** (${s.id.slice(0, 8)}...) — ${s.status} | ${s.finding_count || "?"} findings | ${s.created_at}`
    );
    return { content: [{ type: "text" as const, text: `# Review Sessions\n\n${lines.join("\n")}` }] };
  }
);

// ─── braindb_context_get ────────────────────────────────────
server.tool(
  "braindb_context_get",
  "Get agent context prompts for a project. Returns stored system prompts, instructions, and project-specific context that agents should use.",
  {
    project: z.string().describe("Project name (e.g. 'BrainDB', 'IRM-SaaS')"),
    agent: z.string().optional().describe("Filter by agent name (e.g. 'codestral', 'claude')"),
  },
  async ({ project, agent }) => {
    const url = agent ? `/api/context/${encodeURIComponent(project)}?agent=${encodeURIComponent(agent)}` : `/api/context/${encodeURIComponent(project)}`;
    const data = await api(url);
    if (!data.contexts?.length) return { content: [{ type: "text" as const, text: `No context prompts for project "${project}"${agent ? ` agent "${agent}"` : ""}.` }] };
    const lines = data.contexts.map((ctx: any) =>
      `## ${ctx.title}\n_Importance: ${ctx.importance}_\n\n${ctx.content}`
    );
    return { content: [{ type: "text" as const, text: `# Context: ${project}${agent ? ` (${agent})` : ""}\n\n${lines.join("\n\n---\n\n")}` }] };
  }
);

// ─── braindb_context_set ────────────────────────────────────
server.tool(
  "braindb_context_set",
  "Store a context prompt for a project+agent combination. Use this to save system prompts, instructions, or project-specific context.",
  {
    project: z.string().describe("Project name"),
    agent: z.string().describe("Agent name (e.g. 'codestral', 'claude', 'all')"),
    title: z.string().describe("Short title for this context"),
    content: z.string().describe("The context/prompt content"),
    importance: z.number().optional().default(3).describe("Importance 1-5"),
  },
  async ({ project, agent, title, content, importance }) => {
    const data = await api("/api/context", { project, agent, title, content, importance });
    return { content: [{ type: "text" as const, text: `Context saved: "${title}" for ${project}/${agent} (ID: ${data.id})` }] };
  }
);

// ═══════════════════════════════════════════════════════════════
// PHASE 2 v1.0: Context Budget + autoDream
// ═══════════════════════════════════════════════════════════════

// ─── braindb_compact ───────────────────────────────────────────
server.tool(
  "braindb_compact",
  "Get relevant memories packed into a token budget. Returns compressed context optimized for LLM consumption. Use when you need focused context within a specific token limit.",
  {
    query: z.string().describe("Search query to find relevant memories"),
    max_tokens: z.number().optional().default(4000).describe("Target token budget (default 4000)"),
    min_importance: z.number().optional().default(1).describe("Minimum importance filter (1-5, default 1)"),
    types: z.array(z.string()).optional().describe("Filter by memory types (e.g. ['project','note'])"),
  },
  async ({ query, max_tokens, min_importance, types }) => {
    const body: any = { query, max_tokens, min_importance };
    if (types && types.length > 0) body.types = types;
    const data = await api("/compact", body);
    const header = `Context Budget: ${data.used_tokens}/${max_tokens} tokens | ${data.sources.length} sources${data.truncated ? " | TRUNCATED" : ""}\n\n`;
    const sourceList = data.sources.map((s: any) => `- ${s.title} (similarity: ${(s.similarity ?? 0).toFixed(2)}, ID: ${s.id})`).join("\n");
    return {
      content: [{ type: "text" as const, text: `${header}${data.context}\n\n---\n## Sources\n${sourceList}` }],
    };
  }
);

// ─── braindb_dream ─────────────────────────────────────────────
server.tool(
  "braindb_dream",
  "Memory consolidation (autoDream). Trigger manually or check status. Merges duplicates, archives stale memories, adjusts importance.",
  {
    action: z.enum(["trigger", "status"]).describe("trigger = start dream, status = check last run"),
  },
  async ({ action }) => {
    if (action === "trigger") {
      const data = await api("/dream/trigger");
      if (data.error) return { content: [{ type: "text" as const, text: `Dream error: ${data.error}` }] };
      const s = data.stats;
      return {
        content: [{ type: "text" as const, text: `Dream completed:\n- Duplicates merged: ${s.duplicates_merged}\n- Stale archived: ${s.stale_archived}\n- Importance adjusted: ${s.importance_adjusted}\n- Needs review: ${s.needs_review}` }],
      };
    }
    // status
    const data = await api("/dream/status");
    const lines = [
      `# autoDream Status`,
      ``,
      `**Status:** ${data.status}`,
      `**Last run:** ${data.last_run || "never"}`,
      `**Next scheduled:** ${data.next_scheduled || "unknown"}`,
      `**New memories since last dream:** ${data.new_since_last_dream}`,
    ];
    if (data.stats) {
      lines.push(``, `## Last Run Stats`);
      lines.push(`- Duplicates merged: ${data.stats.duplicates_merged}`);
      lines.push(`- Stale archived: ${data.stats.stale_archived}`);
      lines.push(`- Importance adjusted: ${data.stats.importance_adjusted}`);
      lines.push(`- Needs review: ${data.stats.needs_review}`);
    }
    if (data.error) lines.push(``, `**Error:** ${data.error}`);
    return { content: [{ type: "text" as const, text: lines.join("\n") }] };
  }
);

// ═══════════════════════════════════════════════════════════════
// PHASE 3 v1.0: COORDINATOR + PROMPT BUILDER
// ═══════════════════════════════════════════════════════════════

// ─── braindb_coordinate ────────────────────────────────────────
server.tool(
  "braindb_coordinate",
  "Multi-step task coordination. Create a task, submit step results, or check status. BrainDB manages the pipeline state — agents execute externally and post results back.",
  {
    action: z.enum(["create", "step", "status", "fail", "list"]).describe("create = new task, step = submit result, status = check, fail = mark failed, list = list tasks"),
    task: z.string().optional().describe("Task description (for 'create')"),
    task_id: z.string().optional().describe("Task ID (for 'step', 'status', 'fail')"),
    pipeline: z.array(z.string()).optional().describe("Pipeline steps (for 'create', default: research/synthesis/verify)"),
    context_budget: z.number().optional().default(4000).describe("Token budget for context (for 'create')"),
    agent: z.string().optional().describe("Agent name (for 'step')"),
    content: z.string().optional().describe("Step result content (for 'step')"),
    reason: z.string().optional().describe("Failure reason (for 'fail')"),
  },
  async ({ action, task, task_id, pipeline, context_budget, agent, content, reason }) => {
    switch (action) {
      case "create": {
        if (!task) return { content: [{ type: "text" as const, text: "Error: task description required for 'create'" }] };
        const body: any = { task };
        if (pipeline) body.pipeline = pipeline;
        if (context_budget) body.context_budget = context_budget;
        const data = await api("/coordinate", body);
        return {
          content: [{ type: "text" as const, text: `Task created: ${data.task_id}\nPipeline: ${data.pipeline.join(" → ")}\nStatus: ${data.status}\n\nUse braindb_coordinate(action='step', task_id='${data.task_id}', agent='your-name', content='...') to submit results.` }],
        };
      }
      case "step": {
        if (!task_id || !content) return { content: [{ type: "text" as const, text: "Error: task_id and content required for 'step'" }] };
        const data = await api(`/coordinate/${task_id}/step`, { agent: agent || "unknown", content });
        if (data.action === "completed") {
          return { content: [{ type: "text" as const, text: `Pipeline COMPLETE!\nStep: ${data.step_completed}\nTask: ${data.task_id}\nResult stored.` }] };
        }
        return {
          content: [{ type: "text" as const, text: `Step completed: ${data.step_completed}\nNext step: ${data.next_step}\nStatus: ${data.status}` }],
        };
      }
      case "status": {
        if (!task_id) return { content: [{ type: "text" as const, text: "Error: task_id required for 'status'" }] };
        const data = await api(`/coordinate/${task_id}`);
        const scratchpadText = Object.entries(data.scratchpad || {})
          .map(([step, val]: [string, any]) => `### ${step}\n${val ? `Agent: ${val.agent}\n${val.content?.slice(0, 300)}...` : "_pending_"}`)
          .join("\n\n");
        return {
          content: [{ type: "text" as const, text: `# Task: ${data.task_description}\nStatus: ${data.status} | Step: ${data.current_step}/${data.pipeline.length}\nPipeline: ${data.pipeline.join(" → ")}\n\n## Scratchpad\n${scratchpadText}${data.result ? `\n\n## Result\n${data.result.slice(0, 500)}` : ""}` }],
        };
      }
      case "fail": {
        if (!task_id) return { content: [{ type: "text" as const, text: "Error: task_id required for 'fail'" }] };
        const data = await api(`/coordinate/${task_id}/fail`, { reason: reason || "unknown" });
        return { content: [{ type: "text" as const, text: `Task ${data.task_id} marked as FAILED: ${data.reason}` }] };
      }
      case "list": {
        const data = await api("/coordinate?active=true&limit=20");
        if (!data.tasks?.length) return { content: [{ type: "text" as const, text: "No active coordination tasks." }] };
        const list = data.tasks.map((t: any) =>
          `- **${t.id}** [${t.status}] — ${t.task_description.slice(0, 80)}... (pipeline: ${t.pipeline.join("→")})`
        ).join("\n");
        return { content: [{ type: "text" as const, text: `# Active Coordination Tasks (${data.total})\n\n${list}` }] };
      }
    }
  }
);

// ─── braindb_prompt_build ─────────────────────────────────────
server.tool(
  "braindb_prompt_build",
  "Build a modular system prompt from BrainDB data. Includes role template, project context, feedback rules, open issues, and active claims — all packed within a token budget.",
  {
    role: z.enum(["coordinator", "worker", "monitor", "explorer"]).describe("Agent role template"),
    project: z.string().optional().describe("Project name for context"),
    context_budget: z.number().optional().default(3000).describe("Max tokens for memory context"),
    include_feedback: z.boolean().optional().default(true).describe("Include feedback rules"),
    include_issues: z.boolean().optional().default(true).describe("Include open issues"),
  },
  async ({ role, project, context_budget, include_feedback, include_issues }) => {
    const data = await api("/prompt-build", {
      role, project, context_budget, include_feedback, include_issues,
    });
    return {
      content: [{ type: "text" as const, text: `# Prompt Built (${data.token_count} tokens, ${data.sources_used} sources)\n\n---\n\n${data.system_prompt}` }],
    };
  }
);

// ─── braindb_route ──────────────────────────────────────────────
server.tool(
  "braindb_route",
  "Smart Agent Routing: Empfiehlt basierend auf einer Aufgabenbeschreibung den besten Agent-Typ (explorer/worker/monitor/coordinator). Keyword-basiert, kein LLM noetig.",
  {
    task: z.string().describe("Aufgabenbeschreibung (z.B. 'Analysiere die IRM-SaaS UI und finde Bugs')"),
    context: z.string().optional().describe("Optionaler Projekt-Kontext (z.B. 'irm-saas')"),
  },
  async ({ task, context }) => {
    const data = await api("/route", { task, context });
    const alt = data.alternative ? ` | Alternative: ${data.alternative}` : "";
    return {
      content: [{ type: "text" as const, text: `# Smart Routing Result\n\n**Empfohlene Rolle:** ${data.recommended_role} (Confidence: ${(data.confidence * 100).toFixed(0)}%)\n**Grund:** ${data.reason}${alt}\n\n${data.suggested_prompt ? `## Suggested Prompt\n\n${data.suggested_prompt.slice(0, 500)}...` : '(Kein Prompt generiert)'}` }],
    };
  }
);

// ═══════════════════════════════════════════════════════════════
// v1.4: RAG Pipeline + Entity Deduplication
// ═══════════════════════════════════════════════════════════════

// ─── braindb_ask ──────────────────────────────────────────────
server.tool(
  "braindb_ask",
  "Ask BrainDB a question. Uses RAG pipeline: finds relevant memories, builds context, and answers via Ollama LLM. Returns answer with sources.",
  {
    question: z.string().describe("The question to ask (natural language, German or English)"),
    max_context: z.number().optional().default(3000).describe("Max tokens for context budget (default 3000)"),
    model: z.string().optional().default("mistral:7b-instruct-v0.3-q4_K_M").describe("Ollama model (default mistral:7b-instruct, or qwen2.5:14b-instruct-q4_K_M for quality)"),
  },
  async ({ question, max_context, model }) => {
    const data = await api("/ask", { question, max_context, model });
    if (data.error) {
      const sourcesText = data.sources?.length
        ? `\n\n## Sources Found (${data.sources.length})\n${data.sources.map((s: any) => `- ${s.title} (relevance: ${s.relevance})`).join("\n")}`
        : "";
      return { content: [{ type: "text" as const, text: `Error: ${data.error}${sourcesText}\n\n${data.context_preview ? `Context Preview:\n${data.context_preview}` : ""}` }] };
    }
    const sourcesText = data.sources?.length
      ? data.sources.map((s: any) => `- ${s.title} (relevance: ${s.relevance}, ID: ${s.id})`).join("\n")
      : "none";
    return {
      content: [{ type: "text" as const, text: `# BrainDB Answer\n\n${data.answer}\n\n---\n## Sources (${data.sources?.length || 0})\n${sourcesText}\n\n_Model: ${data.model} | Tokens: ${data.tokens_used} | ${data.duration_ms}ms_` }],
    };
  }
);

// ─── braindb_dedup ──────────────────────────────────────────────
server.tool(
  "braindb_dedup",
  "Find and merge duplicate entities in the Knowledge Graph. Case-insensitive name matching, keeps entity with most mentions.",
  {
    preview: z.boolean().optional().default(true).describe("true = dry-run preview (default), false = actually merge"),
  },
  async ({ preview }) => {
    if (preview) {
      const data = await api("/graph/dedup/preview");
      if (data.merged === 0) return { content: [{ type: "text" as const, text: "No duplicate entities found." }] };
      const list = data.details.map((d: any) =>
        `- **${d.canonical.name}** [${d.canonical.type}] (${d.canonical.mentions} mentions) ← ${d.duplicates.map((dup: any) => `"${dup.name}" [${dup.type}] (${dup.mentions})`).join(", ")}`
      ).join("\n");
      return { content: [{ type: "text" as const, text: `# Dedup Preview: ${data.merged} duplicates found\n\nBefore: ${data.before} entities → After: ${data.after}\n\n${list}\n\n_Use preview=false to merge._` }] };
    } else {
      const data = await api("/graph/dedup", {});
      return { content: [{ type: "text" as const, text: `# Dedup Complete\n\nMerged: ${data.merged} duplicates\nBefore: ${data.before} → After: ${data.after}\n\n${data.details.map((d: any) => `- ${d.canonical.name}: ${d.merged_count} merged`).join("\n")}` }] };
    }
  }
);

// ─── braindb_inception ────────────────────────────────────────
server.tool(
  "braindb_inception",
  "Inception Knowledge Agent — validates and enriches existing memories against internet sources (SearXNG + LLM analysis). Use action=run to start, status to check, findings to list results.",
  {
    action: z.enum(["run", "status", "findings"]).describe("run=start enrichment, status=check last run, findings=list results"),
    max_memories: z.number().optional().default(20).describe("Max memories to check (default 20, only for 'run')"),
    dry_run: z.boolean().optional().default(false).describe("Preview what would be checked without actually searching (only for 'run')"),
    depth: z.number().optional().describe("Filter findings by depth level (only for 'findings')"),
    finding_type: z.string().optional().describe("Filter: confirmation, update, contradiction, new_knowledge (only for 'findings')"),
    limit: z.number().optional().default(20).describe("Max findings to return (only for 'findings')"),
  },
  async ({ action, max_memories, dry_run, depth, finding_type, limit }) => {
    if (action === "run") {
      try {
        const data = await api("/inception/run", { max_memories, dry_run });
        if (data.error) return { content: [{ type: "text" as const, text: `Inception error: ${data.error} (run_id: ${data.run_id || "?"})` }] };
        if (data.status === "started") {
          return { content: [{ type: "text" as const, text: `Inception started in background (${max_memories} memories). Use action=status to check progress.` }] };
        }
        // Synchronous result (small/dry run)
        const lines = [
          `# Inception Run Complete`,
          ``,
          `- Memories checked: ${data.memories_checked || 0}`,
          `- Findings created: ${data.findings_created || 0}`,
          `- Contradictions: ${data.contradictions_found || 0}`,
          `- Graph links added: ${data.graph_links_added || 0}`,
          `- Cost estimate: ${(data.cost_estimate_eur || 0).toFixed(3)} EUR`,
          `- Duration: ${Math.round((data.duration_ms || 0) / 1000)}s`,
        ];
        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Inception API error: ${err.message}` }] };
      }
    }

    if (action === "status") {
      const data = await api("/inception/status");
      const run = data.last_run;
      const lines = [
        `# Inception Status`,
        ``,
        `**Total findings:** ${data.total_findings}`,
      ];
      if (run) {
        lines.push(
          ``,
          `## Last Run`,
          `- Status: ${run.status}`,
          `- Started: ${run.started_at}`,
          `- Completed: ${run.completed_at || "still running"}`,
          `- Memories checked: ${run.memories_checked || 0}`,
          `- Findings: ${run.findings_created || 0}`,
          `- Contradictions: ${run.contradictions_found || 0}`,
          `- Cost: ${(run.cost_estimate_eur || 0).toFixed(3)} EUR`,
        );
        if (run.error_message) lines.push(`- **Error:** ${run.error_message}`);
      } else {
        lines.push(``, `_No inception runs yet._`);
      }
      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    }

    // findings
    let path = `/inception/findings?limit=${limit || 20}`;
    if (depth !== undefined) path += `&depth=${depth}`;
    if (finding_type) path += `&type=${finding_type}`;
    const data = await api(path);
    if (!data.findings?.length) {
      return { content: [{ type: "text" as const, text: "No inception findings yet." }] };
    }
    const formatted = data.findings.map((f: any) =>
      `## ${f.finding_type} (confidence: ${f.confidence}/5, depth: ${f.depth})\n` +
      `Source: ${f.source_title || f.source_memory_id}\n` +
      `Status: ${f.validation_status}\n` +
      (f.result_title ? `Result memory: ${f.result_title}\n` : "") +
      `URLs: ${f.source_urls}\n` +
      `_Created: ${f.created_at}_`
    ).join("\n\n---\n\n");
    return { content: [{ type: "text" as const, text: `# Inception Findings (${data.total})\n\n${formatted}` }] };
  }
);

// ─── Start ──────────────────────────────────────────────────────
server.version = "1.4.0";
const transport = new StdioServerTransport();
await server.connect(transport);
