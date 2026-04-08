#!/usr/bin/env bun
/**
 * BrainDB MCP Server — Database-backed memory for AI agents
 *
 * Tools: braindb_recall, braindb_remember, braindb_forget, braindb_context, braindb_stats, braindb_export
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { stmts, db } from "./db.js";
import { writeFileSync, mkdirSync, existsSync } from "fs";
import { join } from "path";

const server = new McpServer({
  name: "braindb",
  version: "0.1.0",
});

// ─── braindb_recall ─────────────────────────────────────────────
server.tool(
  "braindb_recall",
  "Search memories by keyword (FTS5) with optional type filter. Returns ranked results.",
  {
    query: z.string().describe("Search query (keywords, natural language)"),
    type: z.string().optional().describe("Filter by type: credential, service, project, feedback, lesson, issue, reference, user, note"),
    limit: z.number().optional().default(10).describe("Max results (default 10)"),
  },
  async ({ query, type, limit }) => {
    // Sanitize FTS5 query: wrap words in quotes to avoid syntax errors
    const ftsQuery = query
      .split(/\s+/)
      .filter(w => w.length > 0)
      .map(w => `"${w.replace(/"/g, '')}"`)
      .join(" OR ");

    let results;
    try {
      results = type
        ? stmts.searchByType.all(ftsQuery, type, limit ?? 10)
        : stmts.search.all(ftsQuery, limit ?? 10);
    } catch {
      // Fallback: LIKE search if FTS fails
      const likeQuery = `%${query}%`;
      const sql = type
        ? `SELECT * FROM memories WHERE (title LIKE ? OR content LIKE ?) AND type = ? AND (expires_at IS NULL OR expires_at > datetime('now')) ORDER BY importance DESC LIMIT ?`
        : `SELECT * FROM memories WHERE (title LIKE ? OR content LIKE ?) AND (expires_at IS NULL OR expires_at > datetime('now')) ORDER BY importance DESC LIMIT ?`;
      results = type
        ? db.prepare(sql).all(likeQuery, likeQuery, type, limit ?? 10)
        : db.prepare(sql).all(likeQuery, likeQuery, limit ?? 10);
    }

    // Track access
    for (const r of results as any[]) {
      stmts.incrementAccess.run(r.id);
      stmts.logAccess.run(r.id, query);
    }

    const formatted = (results as any[]).map(r => `## ${r.title} [${r.type}]\n${r.content}\n_Tags: ${r.tags} | Importance: ${r.importance} | ID: ${r.id}_`).join("\n\n---\n\n");

    return {
      content: [{
        type: "text" as const,
        text: results.length > 0
          ? `Found ${results.length} memories:\n\n${formatted}`
          : `No memories found for "${query}"${type ? ` (type: ${type})` : ""}.`,
      }],
    };
  }
);

// ─── braindb_remember ───────────────────────────────────────────
server.tool(
  "braindb_remember",
  "Store a new memory or update an existing one. Deduplicates by title+type.",
  {
    type: z.enum(["credential", "service", "project", "feedback", "lesson", "issue", "reference", "user", "note"]).describe("Memory type"),
    title: z.string().describe("Short title for the memory"),
    content: z.string().describe("Full content (markdown supported)"),
    tags: z.array(z.string()).optional().default([]).describe("Tags for categorization"),
    importance: z.number().optional().default(3).describe("1-5, where 5 is critical"),
  },
  async ({ type, title, content, tags, importance }) => {
    const tagsJson = JSON.stringify(tags ?? []);

    // Check for existing memory with same title+type
    const existing = stmts.getByTypeTitle.get(type, title) as any;

    if (existing) {
      stmts.update.run(title, content, tagsJson, importance ?? 3, existing.id);
      return {
        content: [{
          type: "text" as const,
          text: `Updated memory "${title}" (ID: ${existing.id}, type: ${type}).`,
        }],
      };
    }

    const result = stmts.insert.get(type, title, content, tagsJson, importance ?? 3, null) as any;
    return {
      content: [{
        type: "text" as const,
        text: `Created memory "${title}" (ID: ${result.id}, type: ${type}).`,
      }],
    };
  }
);

// ─── braindb_forget ─────────────────────────────────────────────
server.tool(
  "braindb_forget",
  "Delete or archive a memory. Soft-delete by default (sets expiry), hard-delete if specified.",
  {
    id: z.string().describe("Memory ID to forget"),
    hard: z.boolean().optional().default(false).describe("True = permanent delete, false = soft-delete (archive)"),
  },
  async ({ id, hard }) => {
    const mem = stmts.getById.get(id) as any;
    if (!mem) {
      return { content: [{ type: "text" as const, text: `Memory "${id}" not found.` }] };
    }

    if (hard) {
      stmts.hardDelete.run(id);
      return { content: [{ type: "text" as const, text: `Permanently deleted "${mem.title}" (${id}).` }] };
    }

    stmts.softDelete.run(id);
    return { content: [{ type: "text" as const, text: `Archived "${mem.title}" (${id}). Will be hidden from searches.` }] };
  }
);

// ─── braindb_context ────────────────────────────────────────────
server.tool(
  "braindb_context",
  "Get relevant context for current work. Call at session start to load credentials, services, active project, and recent feedback.",
  {
    project: z.string().optional().describe("Project name to focus on"),
    recent_hours: z.number().optional().default(48).describe("How many hours back to look for recent activity"),
  },
  async ({ project, recent_hours }) => {
    const hours = recent_hours ?? 48;
    const sections: string[] = [];

    // Active project
    if (project) {
      const projectMems = stmts.searchByType.all(`"${project}"`, "project", 3) as any[];
      if (projectMems.length > 0) {
        sections.push(`## Active Project: ${project}\n${projectMems.map(p => p.content).join("\n\n")}`);
        for (const p of projectMems) {
          stmts.incrementAccess.run(p.id);
        }
      }
    }

    // Recent activity
    const recent = stmts.recent.all(`-${hours} hours`, 10) as any[];
    if (recent.length > 0) {
      sections.push(`## Recent Activity (last ${hours}h)\n${recent.map(r => `- **${r.title}** [${r.type}]: ${r.content.slice(0, 100)}...`).join("\n")}`);
    }

    // Top feedback rules
    const feedback = stmts.listByType.all("feedback", 10) as any[];
    if (feedback.length > 0) {
      sections.push(`## Active Feedback Rules\n${feedback.map(f => `- **${f.title}**: ${f.content.split("\n")[0]}`).join("\n")}`);
    }

    // Open issues
    const issues = stmts.listByType.all("issue", 5) as any[];
    if (issues.length > 0) {
      sections.push(`## Open Issues\n${issues.map(i => `- **${i.title}**: ${i.content.split("\n")[0]}`).join("\n")}`);
    }

    // Stats
    const total = (stmts.total.get() as any).total;
    const byType = stmts.stats.all() as any[];
    const statsLine = byType.map(s => `${s.type}: ${s.count}`).join(", ");
    sections.push(`## Memory Stats\nTotal: ${total} memories (${statsLine})`);

    return {
      content: [{
        type: "text" as const,
        text: sections.join("\n\n---\n\n") || "No context available. Memory is empty.",
      }],
    };
  }
);

// ─── braindb_stats ──────────────────────────────────────────────
server.tool(
  "braindb_stats",
  "Get statistics about the memory system.",
  {},
  async () => {
    const total = (stmts.total.get() as any).total;
    const byType = stmts.stats.all() as any[];
    const recentAccess = db.prepare(`
      SELECT COUNT(*) as count FROM access_log WHERE accessed_at > datetime('now', '-24 hours')
    `).get() as any;

    const topAccessed = db.prepare(`
      SELECT title, type, access_count FROM memories
      WHERE expires_at IS NULL OR expires_at > datetime('now')
      ORDER BY access_count DESC LIMIT 5
    `).all() as any[];

    const dbSize = db.prepare(`
      SELECT page_count * page_size as size FROM pragma_page_count(), pragma_page_size()
    `).get() as any;

    const lines = [
      `# BrainDB Stats`,
      ``,
      `**Total memories:** ${total}`,
      `**By type:** ${byType.map(s => `${s.type} (${s.count})`).join(", ")}`,
      `**Accesses (24h):** ${recentAccess.count}`,
      `**DB size:** ${Math.round((dbSize?.size || 0) / 1024)} KB`,
      ``,
      `## Most Accessed`,
      ...topAccessed.map((m, i) => `${i + 1}. **${m.title}** [${m.type}] — ${m.access_count} accesses`),
    ];

    return { content: [{ type: "text" as const, text: lines.join("\n") }] };
  }
);

// ─── braindb_export ─────────────────────────────────────────────
server.tool(
  "braindb_export",
  "Export all memories as Markdown files (disaster recovery). Creates one .md file per memory.",
  {
    output_dir: z.string().optional().default("./export").describe("Output directory"),
    type: z.string().optional().describe("Export only specific type"),
  },
  async ({ output_dir, type }) => {
    const outDir = output_dir ?? "./export";
    if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });

    const memories = type
      ? stmts.listByType.all(type, 9999) as any[]
      : db.prepare(`SELECT * FROM memories WHERE expires_at IS NULL OR expires_at > datetime('now') ORDER BY type, title`).all() as any[];

    let count = 0;
    for (const m of memories) {
      const filename = `${m.type}_${m.title.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 50)}.md`;
      const content = [
        `---`,
        `id: ${m.id}`,
        `type: ${m.type}`,
        `title: ${m.title}`,
        `tags: ${m.tags}`,
        `importance: ${m.importance}`,
        `created: ${m.created_at}`,
        `updated: ${m.updated_at}`,
        `---`,
        ``,
        m.content,
      ].join("\n");

      writeFileSync(join(outDir, filename), content);
      count++;
    }

    return {
      content: [{
        type: "text" as const,
        text: `Exported ${count} memories to ${outDir}.`,
      }],
    };
  }
);

// ─── Start server ───────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);
