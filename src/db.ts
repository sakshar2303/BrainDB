import Database from "better-sqlite3";
import { existsSync, mkdirSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DB_PATH = process.env.BRAINDB_PATH || join(__dirname, "..", "data", "memories.db");

// Ensure data directory exists
const dir = dirname(DB_PATH);
if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

const db = new Database(DB_PATH);

// WAL mode for better concurrent reads + multi-agent safety
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000"); // Wait up to 5s on write lock (multi-agent)
db.pragma("wal_autocheckpoint = 1000"); // Auto-checkpoint after 1000 pages

// ─── Safe Date Parser ─────────────────────────────────────────
// Validates ISO-8601 date strings before parsing to prevent unexpected NaN propagation.
// Returns epoch ms or Date.now() as fallback for malformed input.
function safeParseDateMs(dateStr: string | null | undefined): number {
  if (!dateStr || typeof dateStr !== "string") return Date.now();
  // Only allow ISO-8601 format (YYYY-MM-DDTHH:MM:SS with optional fractional seconds and Z suffix)
  const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?Z?$/;
  const normalized = dateStr.trim();
  if (!ISO_PATTERN.test(normalized)) return Date.now();
  const ts = new Date(normalized + (normalized.endsWith("Z") ? "" : "Z")).getTime();
  return isNaN(ts) ? Date.now() : ts;
}

// ─── Relevance Scoring Function ───────────────────────────────
// relevance = importance * 0.4 + recency * 0.3 + access_freq * 0.2 + base 0.1
// Decision type gets +0.3 boost, superseded memories get score 0
db.function("relevance_score", { deterministic: true }, (importance: number, updated_at: string, access_count: number) => {
  const now = Date.now();
  const updated = safeParseDateMs(updated_at);
  const daysSince = Math.max(0, (now - updated) / (1000 * 60 * 60 * 24));
  const recency = Math.max(0.1, 1.0 - (daysSince / 30) * 0.9);
  const accessFreq = Math.min(1.0, Math.log(access_count + 1) / Math.log(50));
  return (importance / 5) * 0.4 + recency * 0.3 + accessFreq * 0.2 + 0.1;
});

// ─── Decision-aware Relevance Score ──────────────────────────
// Same as relevance_score but with decision boost and superseded penalty
db.function("relevance_score_v2", { deterministic: true }, (importance: number, updated_at: string, access_count: number, memType: string | null, superseded_by: string | null) => {
  // Superseded memories get zero relevance
  if (superseded_by) return 0;
  const now = Date.now();
  const updated = safeParseDateMs(updated_at);
  const daysSince = Math.max(0, (now - updated) / (1000 * 60 * 60 * 24));
  const recency = Math.max(0.1, 1.0 - (daysSince / 30) * 0.9);
  const accessFreq = Math.min(1.0, Math.log(access_count + 1) / Math.log(50));
  let score = (importance / 5) * 0.4 + recency * 0.3 + accessFreq * 0.2 + 0.1;
  // Decision type gets a boost to dominate over older conflicting memories
  if (memType === "decision") score = Math.min(1.0, score + 0.3);
  return score;
});

// ─── Type-aware Relevance Score v3 ──────────────────────────
// v2 + type-based boosts/penalties to surface real knowledge over noise
db.function("relevance_score_v3", { deterministic: true }, (importance: number, updated_at: string, access_count: number, memType: string | null, superseded_by: string | null) => {
  if (superseded_by) return 0;
  const now = Date.now();
  const updated = safeParseDateMs(updated_at);
  const daysSince = Math.max(0, (now - updated) / (1000 * 60 * 60 * 24));
  const recency = Math.max(0.1, 1.0 - (daysSince / 30) * 0.9);
  const accessFreq = Math.min(1.0, Math.log(access_count + 1) / Math.log(50));
  let score = (importance / 5) * 0.4 + recency * 0.3 + accessFreq * 0.2 + 0.1;
  // Type-based boosts/penalties — keyed by MemoryType + "handover" (virtual type from search)
  const typeBoost: Readonly<Record<MemoryType | "handover", number>> = {
    decision:   0.3,   // authoritative
    project:    0.1,   // real project knowledge
    feedback:   0.1,   // behavioral rules
    reference:  0.05,  // lookup material
    service:    0.05,  // infrastructure
    credential: 0,     // retrieved directly, not via search
    lesson:     0.05,  // learned lessons
    user:       0,     // user profile
    note:      -0.1,   // often temporary
    issue:     -0.1,   // often resolved
    research:  -0.1,   // often outdated
    handover:  -0.15,  // archive character
  };
  const normalizedType = (memType || "note") as keyof typeof typeBoost;
  const boost = typeBoost[normalizedType] ?? 0;
  score = Math.min(1.0, score + boost);
  return Math.max(0, score);
});

// Freshness decay: exponential with type-dependent half-life (inspired by Lorien + Mistral feedback)
// confidence * 0.5^(days/halfLife) — halfLife varies by memory type
db.function("freshness_score", { deterministic: true }, (confidence: number | null, valid_from: string | null, memType: string | null) => {
  const conf = confidence ?? 1.0;
  if (!valid_from) return conf;

  // Dynamic half-life per memory type (Mistral's recommendation)
  const halfLifeDays: Readonly<Record<MemoryType, number>> = {
    credential: 90,      // credentials change less often
    service: 30,         // services change regularly
    project: 60,         // project status evolves moderately
    feedback: 365,       // user preferences are stable
    lesson: 180,         // lessons learned stay relevant
    issue: 14,           // issues should be resolved quickly
    reference: 120,      // docs/links change slowly
    user: 365,           // user profile is stable
    note: 7,             // notes/signals are ephemeral
    research: 60,        // research findings age moderately
    decision: 365,       // decisions are long-lived authoritative facts
  };
  const normalizedType = (memType || "service") as MemoryType;
  const halfLife = halfLifeDays[normalizedType] || 30;

  const now = Date.now();
  const from = safeParseDateMs(valid_from);
  const daysSince = Math.max(0, (now - from) / (1000 * 60 * 60 * 24));
  return conf * Math.pow(0.5, daysSince / halfLife);
});

// ─── Memory Type Union ──────────────────────────────────────────
// Type-safe union for all valid memory types. Use instead of bare strings.
export type MemoryType =
  | "credential" | "service" | "project" | "feedback"
  | "lesson" | "issue" | "reference" | "user"
  | "note" | "research" | "decision";

export const MEMORY_TYPES: readonly MemoryType[] = [
  "credential", "service", "project", "feedback",
  "lesson", "issue", "reference", "user",
  "note", "research", "decision",
] as const;

export function isValidMemoryType(value: unknown): value is MemoryType {
  return typeof value === "string" && (MEMORY_TYPES as readonly string[]).includes(value);
}

// Re-export safeParseDateMs for use in shared.ts / route modules
export { safeParseDateMs };

// ─── Schema ───────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    type TEXT NOT NULL CHECK (type IN (
      'credential', 'service', 'project', 'feedback',
      'lesson', 'issue', 'reference', 'user', 'note', 'research', 'decision'
    )),
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    tags TEXT DEFAULT '[]',
    importance INTEGER DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
    access_count INTEGER DEFAULT 0,
    source TEXT,
    related_to TEXT DEFAULT '[]',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    expires_at TEXT
  )
`);

// Schema migration: add version + updated_by columns if missing
const cols = db.prepare("PRAGMA table_info(memories)").all() as any[];
const colNames = cols.map((c: any) => c.name);
if (!colNames.includes("version")) {
  db.exec("ALTER TABLE memories ADD COLUMN version INTEGER DEFAULT 1");
}
if (!colNames.includes("updated_by")) {
  db.exec("ALTER TABLE memories ADD COLUMN updated_by TEXT DEFAULT 'unknown'");
}

// FTS5 index (unicode61: handles short tokens like "IRM", removes_diacritics=2 for German umlauts)
db.exec(`
  CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    title, content, tags,
    content=memories,
    content_rowid=rowid,
    tokenize="unicode61 remove_diacritics 2 tokenchars '-_'"
  )
`);

// ─── FTS5 Migration: Ensure unicode61 tokenizer ──────────────────────
{
  // Check if FTS already has correct tokenizer — skip rebuild if so
  const ftsExists = db.prepare("SELECT count(*) as cnt FROM sqlite_master WHERE type='table' AND name='memories_fts'").get() as any;
  const ftsInfo = ftsExists?.cnt ? db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='memories_fts'").get() as any : null;
  const needsRebuild = !ftsExists?.cnt || !ftsInfo?.sql?.includes("unicode61");

  if (needsRebuild) {
    console.log("[fts] Recreating memories_fts with unicode61 tokenizer...");
    db.exec("DROP TABLE IF EXISTS memories_fts");
    db.exec(`
      CREATE VIRTUAL TABLE memories_fts USING fts5(
        title, content, tags,
        content=memories,
        content_rowid=rowid,
        tokenize="unicode61 remove_diacritics 2 tokenchars '-_'"
      )
    `);
    db.exec("DROP TRIGGER IF EXISTS memories_ai");
    db.exec("DROP TRIGGER IF EXISTS memories_ad");
    db.exec("DROP TRIGGER IF EXISTS memories_au");
    db.exec(`
      CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, title, content, tags)
        VALUES (new.rowid, new.title, new.content, new.tags);
      END
    `);
    db.exec(`
      CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, title, content, tags)
        VALUES ('delete', old.rowid, old.title, old.content, old.tags);
      END
    `);
    db.exec(`
      CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, title, content, tags)
        VALUES ('delete', old.rowid, old.title, old.content, old.tags);
        INSERT INTO memories_fts(rowid, title, content, tags)
        VALUES (new.rowid, new.title, new.content, new.tags);
      END
    `);
    db.exec(`
      INSERT INTO memories_fts(rowid, title, content, tags)
      SELECT rowid, title, content, tags FROM memories
    `);
    const memCount = (db.prepare("SELECT COUNT(*) as c FROM memories").get() as any)?.c ?? 0;
    console.log(`[fts] memories_fts recreated (${memCount} memories, unicode61 tokenizer)`);
  } else {
    console.log("[fts] memories_fts exists with unicode61 tokenizer, skipping rebuild");
  }
}

// Access log
db.exec(`
  CREATE TABLE IF NOT EXISTS access_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    memory_id TEXT REFERENCES memories(id) ON DELETE CASCADE,
    accessed_at TEXT DEFAULT (datetime('now')),
    query TEXT
  )
`);

// Migration: access_log FK CASCADE (AP-N2)
try {
  const hasOldFk = db.prepare("SELECT sql FROM sqlite_master WHERE name='access_log'").get() as any;
  if (hasOldFk?.sql && !hasOldFk.sql.includes("ON DELETE CASCADE")) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS access_log_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        memory_id TEXT REFERENCES memories(id) ON DELETE CASCADE,
        accessed_at TEXT DEFAULT (datetime('now')),
        query TEXT
      );
      INSERT INTO access_log_new SELECT * FROM access_log;
      DROP TABLE access_log;
      ALTER TABLE access_log_new RENAME TO access_log;
    `);
    console.log("[migration] access_log: ON DELETE CASCADE added");
  }
} catch { /* Table may not exist yet */ }

// Relations (graph edges between memories)
db.exec(`
  CREATE TABLE IF NOT EXISTS relations (
    from_id TEXT REFERENCES memories(id) ON DELETE CASCADE,
    to_id TEXT REFERENCES memories(id) ON DELETE CASCADE,
    relation TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (from_id, to_id, relation)
  )
`);

// Migration: add created_at to relations if missing
const relCols = db.prepare("PRAGMA table_info(relations)").all() as any[];
if (!relCols.some((c: any) => c.name === "created_at")) {
  db.exec("ALTER TABLE relations ADD COLUMN created_at TEXT DEFAULT (datetime('now'))");
}

// ─── Agent Coordination Tables ────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS claims (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    owner TEXT NOT NULL,
    scope TEXT NOT NULL,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('file', 'dir', 'project')),
    started_at TEXT DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    meta TEXT DEFAULT '{}',
    UNIQUE(scope, owner)
  )
`);
db.exec("CREATE INDEX IF NOT EXISTS idx_claims_scope ON claims(scope)");
db.exec("CREATE INDEX IF NOT EXISTS idx_claims_expires ON claims(expires_at)");

db.exec(`
  CREATE TABLE IF NOT EXISTS agents (
    agent_id TEXT PRIMARY KEY,
    agent_type TEXT NOT NULL,
    cwd TEXT,
    current_task TEXT,
    last_seen TEXT DEFAULT (datetime('now')),
    status TEXT DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
    state TEXT
  )
`);

// Migration: add state column if missing (backwards compat)
try {
  const agentCols = db.prepare("PRAGMA table_info(agents)").all() as any[];
  if (!agentCols.find((c: any) => c.name === "state")) {
    db.exec("ALTER TABLE agents ADD COLUMN state TEXT");
  }
} catch { /* column already exists or table fresh */ }

db.exec(`
  CREATE TABLE IF NOT EXISTS backups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT DEFAULT (datetime('now')),
    path TEXT NOT NULL,
    size_kb INTEGER,
    type TEXT CHECK (type IN ('full', 'export', 'snapshot')),
    agent TEXT
  )
`);

// ─── Handovers (Agent Context Transfer) ──────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS handovers (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    from_agent TEXT NOT NULL,
    to_agent TEXT,
    project TEXT NOT NULL,
    summary TEXT NOT NULL,
    next_steps TEXT DEFAULT '[]',
    blockers TEXT DEFAULT '[]',
    files_touched TEXT DEFAULT '[]',
    status TEXT DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'expired')),
    created_at TEXT DEFAULT (datetime('now')),
    expires_at TEXT DEFAULT (datetime('now', '+7 days'))
  )
`);
db.exec("CREATE INDEX IF NOT EXISTS idx_handovers_status ON handovers(status)");
db.exec("CREATE INDEX IF NOT EXISTS idx_handovers_project ON handovers(project)");

// Migration: Reopen expired handovers that are younger than 7 days (TTL was changed from 24h to 7d)
{
  const reopened = db.prepare(`
    UPDATE handovers SET status = 'open', expires_at = datetime(created_at, '+7 days')
    WHERE status = 'expired' AND created_at > datetime('now', '-7 days')
  `).run();
  if (reopened.changes > 0) {
    console.log(`[migration] Reopened ${reopened.changes} expired handovers (TTL 24h -> 7d)`);
  }
}

// FTS5 index for handovers — enables keyword search across summary, next_steps, project, blockers
db.exec(`
  CREATE VIRTUAL TABLE IF NOT EXISTS handovers_fts USING fts5(
    project, summary, next_steps, blockers,
    content=handovers,
    content_rowid=rowid
  )
`);

// Triggers for handovers FTS sync
db.exec(`
  CREATE TRIGGER IF NOT EXISTS handovers_ai AFTER INSERT ON handovers BEGIN
    INSERT INTO handovers_fts(rowid, project, summary, next_steps, blockers)
    VALUES (new.rowid, new.project, new.summary, new.next_steps, new.blockers);
  END
`);

db.exec(`
  CREATE TRIGGER IF NOT EXISTS handovers_ad AFTER DELETE ON handovers BEGIN
    INSERT INTO handovers_fts(handovers_fts, rowid, project, summary, next_steps, blockers)
    VALUES ('delete', old.rowid, old.project, old.summary, old.next_steps, old.blockers);
  END
`);

db.exec(`
  CREATE TRIGGER IF NOT EXISTS handovers_au AFTER UPDATE ON handovers BEGIN
    INSERT INTO handovers_fts(handovers_fts, rowid, project, summary, next_steps, blockers)
    VALUES ('delete', old.rowid, old.project, old.summary, old.next_steps, old.blockers);
    INSERT INTO handovers_fts(rowid, project, summary, next_steps, blockers)
    VALUES (new.rowid, new.project, new.summary, new.next_steps, new.blockers);
  END
`);

// Backfill existing handovers into FTS index (rebuild on every start — handovers are small)
{
  const total = (db.prepare("SELECT COUNT(*) as c FROM handovers").get() as any)?.c ?? 0;
  if (total > 0) {
    console.log(`[fts] Rebuilding handovers FTS index (${total} handovers)...`);
    db.exec("INSERT INTO handovers_fts(handovers_fts) VALUES('delete-all')");
    db.exec(`
      INSERT INTO handovers_fts(rowid, project, summary, next_steps, blockers)
      SELECT rowid, project, summary, next_steps, blockers FROM handovers
    `);
    console.log("[fts] Handovers FTS rebuild complete.");
  }
}

// ─── Contradictions Table ─────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS contradictions (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    memory_a_id TEXT REFERENCES memories(id) ON DELETE CASCADE,
    memory_b_id TEXT REFERENCES memories(id) ON DELETE CASCADE,
    type TEXT NOT NULL CHECK (type IN (
      'port_conflict', 'content_conflict', 'url_conflict',
      'status_conflict', 'decision_reversal'
    )),
    description TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high')),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
    created_at TEXT DEFAULT (datetime('now')),
    resolved_at TEXT,
    resolved_by TEXT
  )
`);
db.exec("CREATE INDEX IF NOT EXISTS idx_contradictions_status ON contradictions(status)");

// ─── Migration: Add winner_id column to contradictions ────────
{
  const contraCols2 = (db.prepare("PRAGMA table_info(contradictions)").all() as any[]).map((c: any) => c.name);
  if (!contraCols2.includes("winner_id")) {
    db.exec("ALTER TABLE contradictions ADD COLUMN winner_id TEXT REFERENCES memories(id)");
    console.log("[migration] Added winner_id column to contradictions.");
  }
}

// ─── Migration: Add 'research' to type CHECK constraint ─────
// SQLite can't ALTER CHECK constraints, so recreate table if needed
const checkInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='memories'").get() as any;
if (checkInfo?.sql && !checkInfo.sql.includes("'research'")) {
  console.log("[migrate] Adding 'research' type to memories table...");
  db.exec("PRAGMA foreign_keys=OFF");
  db.exec(`
    CREATE TABLE memories_new (
      id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
      type TEXT NOT NULL CHECK (type IN (
        'credential', 'service', 'project', 'feedback',
        'lesson', 'issue', 'reference', 'user', 'note', 'research'
      )),
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      tags TEXT DEFAULT '[]',
      importance INTEGER DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
      access_count INTEGER DEFAULT 0,
      source TEXT,
      related_to TEXT DEFAULT '[]',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      expires_at TEXT,
      version INTEGER DEFAULT 1,
      updated_by TEXT DEFAULT 'unknown',
      created_by TEXT DEFAULT 'unknown',
      session_id TEXT
    )
  `);
  db.exec("INSERT INTO memories_new SELECT id, type, title, content, tags, importance, access_count, source, related_to, created_at, updated_at, expires_at, version, updated_by, created_by, session_id FROM memories");
  db.exec("DROP TABLE memories");
  db.exec("ALTER TABLE memories_new RENAME TO memories");
  db.exec("PRAGMA foreign_keys=ON");
  // Recreate FTS triggers (they reference the old table)
  db.exec("DROP TRIGGER IF EXISTS memories_ai");
  db.exec("DROP TRIGGER IF EXISTS memories_ad");
  db.exec("DROP TRIGGER IF EXISTS memories_au");
  db.exec(`CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, title, content, tags) VALUES (new.rowid, new.title, new.content, new.tags);
  END`);
  db.exec(`CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, title, content, tags) VALUES ('delete', old.rowid, old.title, old.content, old.tags);
  END`);
  db.exec(`CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, title, content, tags) VALUES ('delete', old.rowid, old.title, old.content, old.tags);
    INSERT INTO memories_fts(rowid, title, content, tags) VALUES (new.rowid, new.title, new.content, new.tags);
  END`);
  console.log("[migrate] Done — 'research' type available.");
}

// ─── Migration: Add 'decision' to type CHECK constraint ──────
const checkInfo2 = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='memories'").get() as any;
if (checkInfo2?.sql && !checkInfo2.sql.includes("'decision'")) {
  console.log("[migrate] Adding 'decision' type to memories table...");
  db.exec("PRAGMA foreign_keys=OFF");
  // Get current column list dynamically
  const currentCols = (db.prepare("PRAGMA table_info(memories)").all() as any[]).map((c: any) => c.name);
  const colList = currentCols.join(", ");
  db.exec(`
    CREATE TABLE memories_new (
      id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
      type TEXT NOT NULL CHECK (type IN (
        'credential', 'service', 'project', 'feedback',
        'lesson', 'issue', 'reference', 'user', 'note', 'research', 'decision'
      )),
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      tags TEXT DEFAULT '[]',
      importance INTEGER DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
      access_count INTEGER DEFAULT 0,
      source TEXT,
      related_to TEXT DEFAULT '[]',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      expires_at TEXT,
      version INTEGER DEFAULT 1,
      updated_by TEXT DEFAULT 'unknown',
      created_by TEXT DEFAULT 'unknown',
      session_id TEXT
    )
  `);
  // Copy only the columns that exist in both old and new table
  const newCols = (db.prepare("PRAGMA table_info(memories_new)").all() as any[]).map((c: any) => c.name);
  const safeCols = currentCols.filter((c: string) => newCols.includes(c)).join(", ");
  db.exec(`INSERT INTO memories_new (${safeCols}) SELECT ${safeCols} FROM memories`);
  db.exec("DROP TABLE memories");
  db.exec("ALTER TABLE memories_new RENAME TO memories");
  db.exec("PRAGMA foreign_keys=ON");
  // Recreate FTS triggers
  db.exec("DROP TRIGGER IF EXISTS memories_ai");
  db.exec("DROP TRIGGER IF EXISTS memories_ad");
  db.exec("DROP TRIGGER IF EXISTS memories_au");
  db.exec(`CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, title, content, tags) VALUES (new.rowid, new.title, new.content, new.tags);
  END`);
  db.exec(`CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, title, content, tags) VALUES ('delete', old.rowid, old.title, old.content, old.tags);
  END`);
  db.exec(`CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, title, content, tags) VALUES ('delete', old.rowid, old.title, old.content, old.tags);
    INSERT INTO memories_fts(rowid, title, content, tags) VALUES (new.rowid, new.title, new.content, new.tags);
  END`);
  console.log("[migrate] Done — 'decision' type available.");
}

// ─── Task Queue (Multi-Builder System) ───────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS task_queue (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    scope TEXT DEFAULT '[]',
    branch_name TEXT,
    assigned_to TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
      'pending', 'claimed', 'in_progress', 'review', 'done', 'failed'
    )),
    priority TEXT DEFAULT 'medium' CHECK (priority IN ('critical', 'high', 'medium', 'low')),
    created_by TEXT DEFAULT 'unknown',
    review_comment TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    completed_at TEXT
  )
`);
db.exec("CREATE INDEX IF NOT EXISTS idx_task_queue_status ON task_queue(status)");
db.exec("CREATE INDEX IF NOT EXISTS idx_task_queue_assigned ON task_queue(assigned_to)");

// ─── Code Review System (v0.6.0) ────────────────────────────
// Structured findings from multi-agent code reviews
db.exec(`
  CREATE TABLE IF NOT EXISTS review_sessions (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    project TEXT NOT NULL,
    description TEXT,
    diff_summary TEXT,
    files_reviewed TEXT DEFAULT '[]',
    agents_used TEXT DEFAULT '[]',
    status TEXT DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'completed')),
    created_at TEXT DEFAULT (datetime('now')),
    completed_at TEXT
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS findings (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    session_id TEXT REFERENCES review_sessions(id) ON DELETE CASCADE,
    agent TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
    category TEXT NOT NULL CHECK (category IN ('security', 'bug', 'performance', 'architecture', 'ux', 'style')),
    file_path TEXT,
    line_number INTEGER,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    fix_suggestion TEXT,
    status TEXT DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'rejected', 'fixed', 'duplicate')),
    duplicate_of TEXT,
    decided_by TEXT,
    decided_at TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  )
`);
db.exec("CREATE INDEX IF NOT EXISTS idx_findings_session ON findings(session_id)");
db.exec("CREATE INDEX IF NOT EXISTS idx_findings_status ON findings(status)");
db.exec("CREATE INDEX IF NOT EXISTS idx_findings_severity ON findings(severity)");
db.exec("CREATE INDEX IF NOT EXISTS idx_findings_agent ON findings(agent)");

// ─── Embedding Cache (v0.4.0) ────────────────────────────────
// Persistent vector storage — avoids re-computing embeddings on every search
db.exec(`
  CREATE TABLE IF NOT EXISTS embeddings (
    memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    vector BLOB NOT NULL,
    dims INTEGER NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    content_hash TEXT NOT NULL
  )
`);
db.exec("CREATE INDEX IF NOT EXISTS idx_embeddings_model ON embeddings(model)");

// ─── Entity Profiles (v0.4.0 → v1.2 Knowledge Graph) ───────
// Tracks entities (people, services, projects, devices, domains, IPs) mentioned across memories
db.exec(`
  CREATE TABLE IF NOT EXISTS entities (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('person', 'service', 'project', 'organization', 'technology', 'device', 'domain', 'ip')),
    aliases TEXT DEFAULT '[]',
    first_seen TEXT DEFAULT (datetime('now')),
    last_seen TEXT DEFAULT (datetime('now')),
    mention_count INTEGER DEFAULT 1,
    profile TEXT DEFAULT '{}',
    UNIQUE(name, type)
  )
`);
db.exec("CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(type)");
db.exec("CREATE INDEX IF NOT EXISTS idx_entities_name ON entities(name)");

// Migration: expand entities CHECK constraint to include new types (device, domain, ip)
{
  const entCheck = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='entities'").get() as any;
  if (entCheck?.sql && !entCheck.sql.includes("'device'")) {
    console.log("[migrate] Expanding entities type CHECK to include device, domain, ip...");
    db.exec("PRAGMA foreign_keys=OFF");
    db.exec(`
      CREATE TABLE entities_new (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('person', 'service', 'project', 'organization', 'technology', 'device', 'domain', 'ip')),
        aliases TEXT DEFAULT '[]',
        first_seen TEXT DEFAULT (datetime('now')),
        last_seen TEXT DEFAULT (datetime('now')),
        mention_count INTEGER DEFAULT 1,
        profile TEXT DEFAULT '{}',
        UNIQUE(name, type)
      )
    `);
    db.exec("INSERT INTO entities_new SELECT * FROM entities");
    db.exec("DROP TABLE entities");
    db.exec("ALTER TABLE entities_new RENAME TO entities");
    db.exec("CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(type)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_entities_name ON entities(name)");
    db.exec("PRAGMA foreign_keys=ON");
    console.log("[migrate] entities type expanded.");
  }
}

// Entity-Memory links (many-to-many)
db.exec(`
  CREATE TABLE IF NOT EXISTS entity_mentions (
    entity_id TEXT REFERENCES entities(id) ON DELETE CASCADE,
    memory_id TEXT REFERENCES memories(id) ON DELETE CASCADE,
    context TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (entity_id, memory_id)
  )
`);

// ─── Entity Relations (v1.2 Knowledge Graph) ───────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS entity_relations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_entity_id TEXT REFERENCES entities(id) ON DELETE CASCADE,
    target_entity_id TEXT REFERENCES entities(id) ON DELETE CASCADE,
    relation_type TEXT NOT NULL,
    context TEXT,
    weight INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(source_entity_id, target_entity_id, relation_type)
  )
`);
db.exec("CREATE INDEX IF NOT EXISTS idx_entity_relations_source ON entity_relations(source_entity_id)");
db.exec("CREATE INDEX IF NOT EXISTS idx_entity_relations_target ON entity_relations(target_entity_id)");

// ─── Webhook Log (v1.2) ────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS webhook_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    payload TEXT,
    memory_id TEXT,
    status TEXT DEFAULT 'processed',
    created_at TEXT DEFAULT (datetime('now'))
  )
`);
db.exec("CREATE INDEX IF NOT EXISTS idx_webhook_log_source ON webhook_log(source)");

// ─── Performance Indices (v0.3.1) ────────────────────────────
// Speeds up listByType, searchByType, /context, /inbox, /decay, /stats
db.exec("CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(type)");
db.exec("CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(updated_at)");
db.exec("CREATE INDEX IF NOT EXISTS idx_memories_type_updated ON memories(type, updated_at)");
db.exec("CREATE INDEX IF NOT EXISTS idx_memories_expires ON memories(expires_at)");
db.exec("CREATE INDEX IF NOT EXISTS idx_memories_importance ON memories(importance DESC, updated_at DESC)");
db.exec("CREATE INDEX IF NOT EXISTS idx_access_log_time ON access_log(accessed_at)");
db.exec("CREATE INDEX IF NOT EXISTS idx_contradictions_memory_a ON contradictions(memory_a_id)");
db.exec("CREATE INDEX IF NOT EXISTS idx_contradictions_memory_b ON contradictions(memory_b_id)");

// ─── Provenance: add created_by + session_id if missing ──────
const memCols2 = db.prepare("PRAGMA table_info(memories)").all() as any[];
const memColNames2 = memCols2.map((c: any) => c.name);
if (!memColNames2.includes("created_by")) {
  db.exec("ALTER TABLE memories ADD COLUMN created_by TEXT DEFAULT 'unknown'");
}
if (!memColNames2.includes("session_id")) {
  db.exec("ALTER TABLE memories ADD COLUMN session_id TEXT");
}

// ─── Temporal Facts: valid_from, valid_to, confidence ────────
// Enables fact invalidation instead of deletion (like Graphiti/Zep)
if (!memColNames2.includes("valid_from")) {
  db.exec("ALTER TABLE memories ADD COLUMN valid_from TEXT");
  // Backfill: set valid_from to created_at for existing rows
  db.exec("UPDATE memories SET valid_from = created_at WHERE valid_from IS NULL");
}
if (!memColNames2.includes("valid_to")) {
  db.exec("ALTER TABLE memories ADD COLUMN valid_to TEXT");  // NULL = still valid
}
if (!memColNames2.includes("confidence")) {
  db.exec("ALTER TABLE memories ADD COLUMN confidence REAL DEFAULT 1.0");  // 0.0-1.0
}
if (!memColNames2.includes("superseded_by")) {
  db.exec("ALTER TABLE memories ADD COLUMN superseded_by TEXT");  // ID of newer fact
}
db.exec("CREATE INDEX IF NOT EXISTS idx_memories_valid ON memories(valid_from, valid_to)");
db.exec("CREATE INDEX IF NOT EXISTS idx_memories_confidence ON memories(confidence DESC)");
db.exec("CREATE INDEX IF NOT EXISTS idx_memories_superseded ON memories(superseded_by)");
db.exec("CREATE INDEX IF NOT EXISTS idx_memories_type_active ON memories(type) WHERE superseded_by IS NULL AND valid_to IS NULL");

// ─── 3-Layer Memory System (v1.0) ──────────────────────────────
// Layer 1: Index — lightweight summary for fast context loading
db.exec(`
  CREATE TABLE IF NOT EXISTS memories_index (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    memory_id TEXT UNIQUE REFERENCES memories(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    type TEXT,
    importance INTEGER DEFAULT 3,
    tags TEXT,
    one_liner TEXT NOT NULL,
    last_accessed DATETIME DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);
db.exec("CREATE INDEX IF NOT EXISTS idx_memories_index_type ON memories_index(type)");
db.exec("CREATE INDEX IF NOT EXISTS idx_memories_index_importance ON memories_index(importance DESC)");
db.exec("CREATE INDEX IF NOT EXISTS idx_memories_index_memory_id ON memories_index(memory_id)");

// Layer 3: Raw — full raw content + metadata archive
db.exec(`
  CREATE TABLE IF NOT EXISTS memories_raw (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    memory_id TEXT UNIQUE REFERENCES memories(id) ON DELETE CASCADE,
    raw_content TEXT,
    metadata TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);
db.exec("CREATE INDEX IF NOT EXISTS idx_memories_raw_memory_id ON memories_raw(memory_id)");

// FTS5 for deep-search on raw layer (porter stemming + unicode for German/English)
db.exec(`
  CREATE VIRTUAL TABLE IF NOT EXISTS memories_raw_fts USING fts5(
    raw_content, metadata,
    content=memories_raw,
    content_rowid=id,
    tokenize="porter unicode61"
  )
`);

// Triggers: sync memories_raw FTS
db.exec(`
  CREATE TRIGGER IF NOT EXISTS memories_raw_ai AFTER INSERT ON memories_raw BEGIN
    INSERT INTO memories_raw_fts(rowid, raw_content, metadata)
    VALUES (new.id, new.raw_content, new.metadata);
  END
`);
db.exec(`
  CREATE TRIGGER IF NOT EXISTS memories_raw_ad AFTER DELETE ON memories_raw BEGIN
    INSERT INTO memories_raw_fts(memories_raw_fts, rowid, raw_content, metadata)
    VALUES ('delete', old.id, old.raw_content, old.metadata);
  END
`);
db.exec(`
  CREATE TRIGGER IF NOT EXISTS memories_raw_au AFTER UPDATE ON memories_raw BEGIN
    INSERT INTO memories_raw_fts(memories_raw_fts, rowid, raw_content, metadata)
    VALUES ('delete', old.id, old.raw_content, old.metadata);
    INSERT INTO memories_raw_fts(rowid, raw_content, metadata)
    VALUES (new.id, new.raw_content, new.metadata);
  END
`);

// Trigger: Auto-populate memories_index on INSERT into memories
db.exec(`
  CREATE TRIGGER IF NOT EXISTS memories_index_auto_insert AFTER INSERT ON memories BEGIN
    INSERT OR REPLACE INTO memories_index (memory_id, title, type, importance, tags, one_liner)
    VALUES (
      new.id,
      new.title,
      new.type,
      new.importance,
      new.tags,
      CASE
        WHEN new.content IS NULL THEN ''
        ELSE SUBSTR(REPLACE(REPLACE(new.content, CHAR(10), ' '), CHAR(13), ' '), 1, 150)
      END
    );
  END
`);

// Trigger: Auto-update memories_index on UPDATE of memories
db.exec(`
  CREATE TRIGGER IF NOT EXISTS memories_index_auto_update AFTER UPDATE ON memories BEGIN
    INSERT OR REPLACE INTO memories_index (memory_id, title, type, importance, tags, one_liner, last_accessed)
    VALUES (
      new.id,
      new.title,
      new.type,
      new.importance,
      new.tags,
      CASE
        WHEN new.content IS NULL THEN ''
        ELSE SUBSTR(REPLACE(REPLACE(new.content, CHAR(10), ' '), CHAR(13), ' '), 1, 150)
      END,
      CURRENT_TIMESTAMP
    );
  END
`);

// Trigger: Auto-populate memories_raw on INSERT into memories
db.exec(`
  CREATE TRIGGER IF NOT EXISTS memories_raw_auto_insert AFTER INSERT ON memories BEGIN
    INSERT OR REPLACE INTO memories_raw (memory_id, raw_content, metadata)
    VALUES (
      new.id,
      new.content,
      json_object('type', new.type, 'source', new.source, 'created_by', new.created_by, 'session_id', new.session_id)
    );
  END
`);

// Trigger: Auto-update memories_raw on UPDATE of memories
db.exec(`
  CREATE TRIGGER IF NOT EXISTS memories_raw_auto_update AFTER UPDATE ON memories BEGIN
    INSERT OR REPLACE INTO memories_raw (memory_id, raw_content, metadata)
    VALUES (
      new.id,
      new.content,
      json_object('type', new.type, 'source', new.source, 'created_by', new.created_by, 'session_id', new.session_id)
    );
  END
`);

// ─── Migration: Backfill existing memories into index + raw layers ─
{
  const indexCount = (db.prepare("SELECT COUNT(*) as c FROM memories_index").get() as any)?.c ?? 0;
  const memCount = (db.prepare("SELECT COUNT(*) as c FROM memories WHERE expires_at IS NULL OR expires_at > datetime('now')").get() as any)?.c ?? 0;

  if (indexCount < memCount) {
    console.log(`[migration] Backfilling memories_index: ${indexCount} indexed of ${memCount} memories...`);
    db.exec(`
      INSERT OR IGNORE INTO memories_index (memory_id, title, type, importance, tags, one_liner, created_at)
      SELECT id, title, type, importance, tags,
             SUBSTR(REPLACE(REPLACE(content, CHAR(10), ' '), CHAR(13), ' '), 1, 150),
             created_at
      FROM memories
      WHERE expires_at IS NULL OR expires_at > datetime('now')
    `);
    const newCount = (db.prepare("SELECT COUNT(*) as c FROM memories_index").get() as any)?.c ?? 0;
    console.log(`[migration] memories_index backfill complete: ${newCount} entries.`);
  }

  const rawCount = (db.prepare("SELECT COUNT(*) as c FROM memories_raw").get() as any)?.c ?? 0;
  if (rawCount < memCount) {
    console.log(`[migration] Backfilling memories_raw: ${rawCount} stored of ${memCount} memories...`);
    db.exec(`
      INSERT OR IGNORE INTO memories_raw (memory_id, raw_content, metadata)
      SELECT id, content,
             json_object('type', type, 'source', source, 'created_by', created_by, 'session_id', session_id)
      FROM memories
      WHERE expires_at IS NULL OR expires_at > datetime('now')
    `);
    // Rebuild FTS for raw layer
    db.exec("INSERT INTO memories_raw_fts(memories_raw_fts) VALUES('rebuild')");
    const newRawCount = (db.prepare("SELECT COUNT(*) as c FROM memories_raw").get() as any)?.c ?? 0;
    console.log(`[migration] memories_raw backfill complete: ${newRawCount} entries.`);
  }
}

// ─── Validation Fields on memories table ────────────────────────
{
  const valCols = db.prepare("PRAGMA table_info(memories)").all() as any[];
  const valColNames = valCols.map((c: any) => c.name);
  if (!valColNames.includes("validation_status")) {
    db.exec("ALTER TABLE memories ADD COLUMN validation_status TEXT DEFAULT 'unchecked'");
    console.log("[migration] Added validation_status column to memories.");
  }
  if (!valColNames.includes("last_validated")) {
    db.exec("ALTER TABLE memories ADD COLUMN last_validated DATETIME");
    console.log("[migration] Added last_validated column to memories.");
  }
}

// ─── Coordination Tasks (Phase 3: Coordinator API) ──────────
db.exec(`
  CREATE TABLE IF NOT EXISTS coordination_tasks (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    status TEXT DEFAULT 'pending' CHECK(status IN ('pending','research','synthesis','verify','done','failed')),
    task_description TEXT NOT NULL,
    pipeline TEXT NOT NULL,
    current_step INTEGER DEFAULT 0,
    context TEXT,
    result TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  )
`);
db.exec("CREATE INDEX IF NOT EXISTS idx_coordination_status ON coordination_tasks(status)");

db.exec(`
  CREATE TABLE IF NOT EXISTS agent_scratchpad (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES coordination_tasks(id) ON DELETE CASCADE,
    step_name TEXT NOT NULL,
    agent TEXT,
    content TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(task_id, step_name)
  )
`);
db.exec("CREATE INDEX IF NOT EXISTS idx_scratchpad_task ON agent_scratchpad(task_id)");

// ─── has_contradiction Column Migration ────────────────────────
{
  const contraCols = db.prepare("PRAGMA table_info(memories)").all() as any[];
  const contraColNames = contraCols.map((c: any) => c.name);
  if (!contraColNames.includes("has_contradiction")) {
    db.exec("ALTER TABLE memories ADD COLUMN has_contradiction BOOLEAN DEFAULT FALSE");
    console.log("[migration] Added has_contradiction column to memories.");
  }
}

// ─── Inception Knowledge System ────────────────────────────
// Migration: add inception fields to memories table
{
  const inceptionCols = db.prepare("PRAGMA table_info(memories)").all() as any[];
  const inceptionColNames = inceptionCols.map((c: any) => c.name);
  if (!inceptionColNames.includes("inception_checked_at")) {
    db.exec("ALTER TABLE memories ADD COLUMN inception_checked_at TEXT");
    console.log("[migration] Added inception_checked_at column to memories.");
  }
  if (!inceptionColNames.includes("inception_depth")) {
    db.exec("ALTER TABLE memories ADD COLUMN inception_depth INTEGER DEFAULT 0");
    console.log("[migration] Added inception_depth column to memories.");
  }
  // validation_status already exists from earlier migration — skip
}

db.exec("CREATE INDEX IF NOT EXISTS idx_memories_inception ON memories(inception_checked_at, type, importance)");

// Inception run tracking
db.exec(`
  CREATE TABLE IF NOT EXISTS inception_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT DEFAULT (datetime('now')),
    completed_at TEXT,
    status TEXT DEFAULT 'running'
      CHECK (status IN ('running', 'completed', 'error')),
    memories_selected INTEGER DEFAULT 0,
    memories_checked INTEGER DEFAULT 0,
    findings_created INTEGER DEFAULT 0,
    contradictions_found INTEGER DEFAULT 0,
    graph_links_added INTEGER DEFAULT 0,
    depth_reached INTEGER DEFAULT 1,
    cost_estimate_eur REAL DEFAULT 0,
    error_message TEXT
  )
`);

// Inception findings (individual fact-check results)
db.exec(`
  CREATE TABLE IF NOT EXISTS inception_findings (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    inception_run_id INTEGER REFERENCES inception_runs(id),
    source_memory_id TEXT REFERENCES memories(id) ON DELETE CASCADE,
    result_memory_id TEXT REFERENCES memories(id) ON DELETE SET NULL,
    finding_type TEXT NOT NULL
      CHECK (finding_type IN ('confirmation', 'update', 'contradiction', 'new_knowledge')),
    validation_status TEXT
      CHECK (validation_status IN ('confirmed', 'outdated', 'partially_wrong', 'unverifiable')),
    confidence INTEGER DEFAULT 3 CHECK (confidence BETWEEN 1 AND 5),
    source_urls TEXT DEFAULT '[]',
    depth INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now'))
  )
`);

// ─── Prepared Statements ──────────────────────────────────────
export const stmts = {
  insert: db.prepare(`
    INSERT INTO memories (id, type, title, content, tags, importance, source, version, updated_by, valid_from, confidence)
    VALUES (lower(hex(randomblob(8))), ?, ?, ?, ?, ?, ?, 1, ?, datetime('now'), 1.0)
    RETURNING id
  `),

  update: db.prepare(`
    UPDATE memories SET title = ?, content = ?, tags = ?, importance = ?,
      updated_at = datetime('now'), version = version + 1, updated_by = ?
    WHERE id = ?
  `),

  updateWithVersionCheck: db.prepare(`
    UPDATE memories SET title = ?, content = ?, tags = ?, importance = ?,
      updated_at = datetime('now'), version = version + 1, updated_by = ?
    WHERE id = ? AND version = ?
  `),

  getById: db.prepare("SELECT * FROM memories WHERE id = ?"),

  getByTypeTitle: db.prepare(`
    SELECT * FROM memories WHERE type = ? AND title = ? AND (expires_at IS NULL OR expires_at > datetime('now'))
  `),

  search: db.prepare(`
    SELECT m.*, bm25(memories_fts, 10.0, 1.0, 5.0) as rank,
           relevance_score(m.importance, m.updated_at, m.access_count) as relevance,
           relevance_score_v2(m.importance, m.updated_at, m.access_count, m.type, m.superseded_by) as relevance_v2,
           relevance_score_v3(m.importance, m.updated_at, m.access_count, m.type, m.superseded_by) as relevance_v3,
           (relevance_score_v3(m.importance, m.updated_at, m.access_count, m.type, m.superseded_by) * 0.5 + (1.0 / (1.0 - bm25(memories_fts, 10.0, 1.0, 5.0))) * 0.5) as combined_score
    FROM memories_fts fts
    JOIN memories m ON m.rowid = fts.rowid
    WHERE memories_fts MATCH ?
      AND (m.expires_at IS NULL OR m.expires_at > datetime('now'))
      AND m.superseded_by IS NULL
      AND m.valid_to IS NULL
    ORDER BY combined_score DESC
    LIMIT ?
  `),

  searchByType: db.prepare(`
    SELECT m.*, bm25(memories_fts, 10.0, 1.0, 5.0) as rank,
           relevance_score(m.importance, m.updated_at, m.access_count) as relevance,
           relevance_score_v2(m.importance, m.updated_at, m.access_count, m.type, m.superseded_by) as relevance_v2,
           relevance_score_v3(m.importance, m.updated_at, m.access_count, m.type, m.superseded_by) as relevance_v3,
           (relevance_score_v3(m.importance, m.updated_at, m.access_count, m.type, m.superseded_by) * 0.5 + (1.0 / (1.0 - bm25(memories_fts, 10.0, 1.0, 5.0))) * 0.5) as combined_score
    FROM memories_fts fts
    JOIN memories m ON m.rowid = fts.rowid
    WHERE memories_fts MATCH ?
      AND m.type = ?
      AND (m.expires_at IS NULL OR m.expires_at > datetime('now'))
      AND m.superseded_by IS NULL
      AND m.valid_to IS NULL
    ORDER BY combined_score DESC
    LIMIT ?
  `),

  listByType: db.prepare(`
    SELECT * FROM memories
    WHERE type = ? AND (expires_at IS NULL OR expires_at > datetime('now'))
    ORDER BY importance DESC, updated_at DESC
    LIMIT ?
  `),

  incrementAccess: db.prepare(
    "UPDATE memories SET access_count = access_count + 1 WHERE id = ?"
  ),

  logAccess: db.prepare(
    "INSERT INTO access_log (memory_id, query) VALUES (?, ?)"
  ),

  softDelete: db.prepare(
    "UPDATE memories SET expires_at = datetime('now') WHERE id = ?"
  ),

  hardDelete: db.prepare("DELETE FROM memories WHERE id = ?"),

  stats: db.prepare(`
    SELECT type, COUNT(*) as count FROM memories
    WHERE expires_at IS NULL OR expires_at > datetime('now')
    GROUP BY type
  `),

  total: db.prepare(`
    SELECT COUNT(*) as total FROM memories
    WHERE expires_at IS NULL OR expires_at > datetime('now')
  `),

  recent: db.prepare(`
    SELECT * FROM memories
    WHERE updated_at > datetime('now', ?)
      AND (expires_at IS NULL OR expires_at > datetime('now'))
    ORDER BY updated_at DESC
    LIMIT ?
  `),

  insertRaw: db.prepare(`
    INSERT OR IGNORE INTO memories (id, type, title, content, tags, importance, source)
    VALUES (lower(hex(randomblob(8))), ?, ?, ?, ?, ?, ?)
  `),

  // ─── Relations ────────────────────────────────────────────────
  addRelation: db.prepare(
    "INSERT OR IGNORE INTO relations (from_id, to_id, relation) VALUES (?, ?, ?)"
  ),

  removeRelation: db.prepare(
    "DELETE FROM relations WHERE from_id = ? AND to_id = ? AND relation = ?"
  ),

  getRelationsFrom: db.prepare(`
    SELECT r.*, m.title, m.type, m.content
    FROM relations r
    JOIN memories m ON m.id = r.to_id
    WHERE r.from_id = ?
    ORDER BY r.relation
  `),

  getRelationsTo: db.prepare(`
    SELECT r.*, m.title, m.type, m.content
    FROM relations r
    JOIN memories m ON m.id = r.from_id
    WHERE r.to_id = ?
    ORDER BY r.relation
  `),

  getGraph: db.prepare(`
    SELECT r.from_id, r.to_id, r.relation,
           m1.title as from_title, m1.type as from_type,
           m2.title as to_title, m2.type as to_type
    FROM relations r
    JOIN memories m1 ON m1.id = r.from_id
    JOIN memories m2 ON m2.id = r.to_id
    ORDER BY r.relation
  `),

  // ─── Decay ────────────────────────────────────────────────────
  findStale: db.prepare(`
    SELECT id, title, type, access_count, updated_at,
           relevance_score(importance, updated_at, access_count) as relevance
    FROM memories
    WHERE (expires_at IS NULL OR expires_at > datetime('now'))
      AND type NOT IN ('credential')
      AND updated_at < datetime('now', ?)
      AND access_count < ?
    ORDER BY relevance ASC
    LIMIT ?
  `),

  archiveStale: db.prepare(`
    UPDATE memories SET expires_at = datetime('now')
    WHERE id IN (
      SELECT id FROM memories
      WHERE (expires_at IS NULL OR expires_at > datetime('now'))
        AND type NOT IN ('credential')
        AND updated_at < datetime('now', ?)
        AND access_count < ?
    )
  `),

  // ─── Claims (Work Coordination) ─────────────────────────────
  createClaim: db.prepare(`
    INSERT INTO claims (owner, scope, scope_type, expires_at, meta)
    VALUES (?, ?, ?, datetime('now', ?), ?)
    ON CONFLICT(scope, owner) DO UPDATE SET
      expires_at = datetime('now', excluded.expires_at),
      meta = excluded.meta,
      started_at = datetime('now')
    RETURNING *
  `),

  releaseClaim: db.prepare(
    "DELETE FROM claims WHERE scope = ? AND owner = ?"
  ),

  releaseAllClaims: db.prepare(
    "DELETE FROM claims WHERE owner = ?"
  ),

  getClaimByScope: db.prepare(`
    SELECT * FROM claims
    WHERE scope = ? AND expires_at > datetime('now')
  `),

  getActiveClaims: db.prepare(`
    SELECT * FROM claims
    WHERE expires_at > datetime('now')
    ORDER BY started_at DESC
  `),

  cleanExpiredClaims: db.prepare(
    "DELETE FROM claims WHERE expires_at <= datetime('now')"
  ),

  // ─── Agent Registry ─────────────────────────────────────────
  upsertAgent: db.prepare(`
    INSERT INTO agents (agent_id, agent_type, cwd, current_task, last_seen, status, state)
    VALUES (?, ?, ?, ?, datetime('now'), 'active', ?)
    ON CONFLICT(agent_id) DO UPDATE SET
      agent_type = excluded.agent_type,
      cwd = excluded.cwd,
      current_task = excluded.current_task,
      last_seen = datetime('now'),
      status = 'active',
      state = excluded.state
  `),

  getActiveAgents: db.prepare(`
    SELECT * FROM agents WHERE status = 'active' ORDER BY last_seen DESC
  `),

  getAllAgents: db.prepare(
    "SELECT * FROM agents ORDER BY last_seen DESC"
  ),

  markInactiveAgents: db.prepare(`
    UPDATE agents SET status = 'inactive'
    WHERE last_seen < datetime('now', '-5 minutes') AND status = 'active'
  `),

  deleteAgent: db.prepare("DELETE FROM agents WHERE agent_id = ?"),

  // ─── Backups ────────────────────────────────────────────────
  logBackup: db.prepare(
    "INSERT INTO backups (path, size_kb, type, agent) VALUES (?, ?, ?, ?)"
  ),

  getBackups: db.prepare(
    "SELECT * FROM backups ORDER BY created_at DESC LIMIT 20"
  ),

  // ─── Handovers (Agent Context Transfer) ──────────────────────
  createHandover: db.prepare(`
    INSERT INTO handovers (from_agent, to_agent, project, summary, next_steps, blockers, files_touched, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now', ?))
    RETURNING *
  `),

  getHandoverById: db.prepare(
    "SELECT * FROM handovers WHERE id = ?"
  ),

  getOpenHandovers: db.prepare(`
    SELECT * FROM handovers
    WHERE status = 'open'
      AND expires_at > datetime('now')
      AND (to_agent IS NULL OR to_agent = ? OR from_agent = ?)
    ORDER BY created_at DESC
  `),

  getOpenHandoversAll: db.prepare(`
    SELECT * FROM handovers
    WHERE status = 'open'
      AND expires_at > datetime('now')
    ORDER BY created_at DESC
  `),

  acceptHandover: db.prepare(`
    UPDATE handovers
    SET status = 'accepted', to_agent = ?
    WHERE id = ? AND status = 'open'
    RETURNING *
  `),

  expireOldHandovers: db.prepare(`
    UPDATE handovers
    SET status = 'expired'
    WHERE status = 'open' AND expires_at <= datetime('now')
  `),

  searchHandovers: db.prepare(`
    SELECT h.*, rank
    FROM handovers_fts fts
    JOIN handovers h ON h.rowid = fts.rowid
    WHERE handovers_fts MATCH ?
    ORDER BY rank
    LIMIT ?
  `),

  searchHandoversLike: db.prepare(`
    SELECT * FROM handovers
    WHERE (project LIKE ? OR summary LIKE ? OR next_steps LIKE ? OR blockers LIKE ?)
    ORDER BY created_at DESC
    LIMIT ?
  `),

  // ─── Contradictions ──────────────────────────────────────────
  insertContradiction: db.prepare(`
    INSERT INTO contradictions (id, memory_a_id, memory_b_id, type, description, severity)
    VALUES (lower(hex(randomblob(8))), ?, ?, ?, ?, ?)
    RETURNING *
  `),

  getOpenContradictions: db.prepare(`
    SELECT c.*,
           ma.title as memory_a_title, ma.type as memory_a_type, ma.content as memory_a_content,
           mb.title as memory_b_title, mb.type as memory_b_type, mb.content as memory_b_content
    FROM contradictions c
    JOIN memories ma ON ma.id = c.memory_a_id
    JOIN memories mb ON mb.id = c.memory_b_id
    WHERE c.status = 'open'
    ORDER BY CASE c.severity WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, c.created_at DESC
  `),

  getAllContradictions: db.prepare(`
    SELECT c.*,
           ma.title as memory_a_title, ma.type as memory_a_type,
           mb.title as memory_b_title, mb.type as memory_b_type
    FROM contradictions c
    JOIN memories ma ON ma.id = c.memory_a_id
    JOIN memories mb ON mb.id = c.memory_b_id
    ORDER BY c.created_at DESC
    LIMIT ?
  `),

  getContradictionById: db.prepare(
    "SELECT * FROM contradictions WHERE id = ?"
  ),

  resolveContradiction: db.prepare(`
    UPDATE contradictions
    SET status = 'resolved', resolved_at = datetime('now'), resolved_by = ?
    WHERE id = ? AND status = 'open'
    RETURNING *
  `),

  dismissContradiction: db.prepare(`
    UPDATE contradictions
    SET status = 'dismissed', resolved_at = datetime('now'), resolved_by = ?
    WHERE id = ? AND status = 'open'
    RETURNING *
  `),

  getExistingContradiction: db.prepare(`
    SELECT id FROM contradictions
    WHERE memory_a_id = ? AND memory_b_id = ? AND type = ? AND status = 'open'
  `),

  contradictionStats: db.prepare(`
    SELECT status, COUNT(*) as count FROM contradictions GROUP BY status
  `),

  // ─── Task Queue ─────────────────────────────────────────────
  enqueueTask: db.prepare(`
    INSERT INTO task_queue (title, description, scope, priority, created_by)
    VALUES (?, ?, ?, ?, ?)
    RETURNING *
  `),

  claimTask: db.prepare(`
    UPDATE task_queue SET assigned_to = ?, status = 'claimed',
      branch_name = ?, updated_at = datetime('now')
    WHERE id = ? AND status = 'pending'
    RETURNING *
  `),

  startTask: db.prepare(`
    UPDATE task_queue SET status = 'in_progress', updated_at = datetime('now')
    WHERE id = ? AND assigned_to = ?
    RETURNING *
  `),

  completeTask: db.prepare(`
    UPDATE task_queue SET status = 'done', completed_at = datetime('now'), updated_at = datetime('now')
    WHERE id = ? AND assigned_to = ?
    RETURNING *
  `),

  failTask: db.prepare(`
    UPDATE task_queue SET status = 'failed', review_comment = ?, updated_at = datetime('now')
    WHERE id = ?
    RETURNING *
  `),

  submitForReview: db.prepare(`
    UPDATE task_queue SET status = 'review', updated_at = datetime('now')
    WHERE id = ? AND assigned_to = ?
    RETURNING *
  `),

  returnToQueue: db.prepare(`
    UPDATE task_queue SET status = 'pending', assigned_to = NULL,
      branch_name = NULL, review_comment = ?, updated_at = datetime('now')
    WHERE id = ?
    RETURNING *
  `),

  getPendingTasks: db.prepare(`
    SELECT * FROM task_queue WHERE status = 'pending'
    ORDER BY CASE priority WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END,
    created_at ASC
  `),

  getTasksByStatus: db.prepare(`
    SELECT * FROM task_queue WHERE status = ?
    ORDER BY updated_at DESC
  `),

  getTaskById: db.prepare("SELECT * FROM task_queue WHERE id = ?"),

  getAllTasks: db.prepare(`
    SELECT * FROM task_queue
    ORDER BY CASE status WHEN 'in_progress' THEN 1 WHEN 'claimed' THEN 2 WHEN 'review' THEN 3 WHEN 'pending' THEN 4 ELSE 5 END,
    updated_at DESC
    LIMIT ?
  `),

  // ─── Review System ──────────────────────────────────────────
  createReviewSession: db.prepare(`
    INSERT INTO review_sessions (project, description, diff_summary, files_reviewed, agents_used)
    VALUES (?, ?, ?, ?, ?)
    RETURNING *
  `),

  getReviewSession: db.prepare("SELECT * FROM review_sessions WHERE id = ?"),

  getReviewSessions: db.prepare(`
    SELECT rs.*, COUNT(f.id) as finding_count,
      SUM(CASE WHEN f.severity = 'critical' THEN 1 ELSE 0 END) as critical_count,
      SUM(CASE WHEN f.status = 'accepted' THEN 1 ELSE 0 END) as accepted_count,
      SUM(CASE WHEN f.status = 'rejected' THEN 1 ELSE 0 END) as rejected_count
    FROM review_sessions rs
    LEFT JOIN findings f ON f.session_id = rs.id
    GROUP BY rs.id
    ORDER BY rs.created_at DESC
    LIMIT ?
  `),

  completeReviewSession: db.prepare(`
    UPDATE review_sessions SET status = 'completed', completed_at = datetime('now') WHERE id = ?
  `),

  addFinding: db.prepare(`
    INSERT INTO findings (session_id, agent, severity, category, file_path, line_number, title, description, fix_suggestion)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING *
  `),

  getFindings: db.prepare(`
    SELECT * FROM findings WHERE session_id = ?
    ORDER BY CASE severity WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 WHEN 'low' THEN 4 ELSE 5 END
  `),

  getFindingById: db.prepare("SELECT * FROM findings WHERE id = ?"),

  decideFinding: db.prepare(`
    UPDATE findings SET status = ?, decided_by = ?, decided_at = datetime('now'), duplicate_of = ?
    WHERE id = ?
    RETURNING *
  `),

  findDuplicateFindings: db.prepare(`
    SELECT * FROM findings
    WHERE session_id = ? AND file_path = ? AND category = ? AND id != ?
    AND status NOT IN ('rejected', 'duplicate')
  `),

  getReviewStats: db.prepare(`
    SELECT
      agent,
      COUNT(*) as total,
      SUM(CASE WHEN status = 'accepted' THEN 1 ELSE 0 END) as accepted,
      SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) as rejected,
      SUM(CASE WHEN status = 'duplicate' THEN 1 ELSE 0 END) as duplicates,
      SUM(CASE WHEN status = 'fixed' THEN 1 ELSE 0 END) as fixed,
      ROUND(100.0 * SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) / COUNT(*), 1) as false_positive_pct
    FROM findings
    GROUP BY agent
  `),

  // ─── Embedding Cache ─────────────────────────────────────────
  upsertEmbedding: db.prepare(`
    INSERT INTO embeddings (memory_id, model, vector, dims, content_hash)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(memory_id) DO UPDATE SET
      model = excluded.model, vector = excluded.vector,
      dims = excluded.dims, content_hash = excluded.content_hash,
      created_at = datetime('now')
  `),

  getEmbedding: db.prepare(
    "SELECT * FROM embeddings WHERE memory_id = ?"
  ),

  getEmbeddingsByModel: db.prepare(
    "SELECT e.memory_id, e.vector, m.title, m.type, m.importance, m.access_count, m.updated_at, m.tags FROM embeddings e JOIN memories m ON m.id = e.memory_id WHERE e.model = ? AND (m.expires_at IS NULL OR m.expires_at > datetime('now')) LIMIT 10000"
  ),

  getStaleEmbeddings: db.prepare(`
    SELECT m.id, m.title, m.content FROM memories m
    LEFT JOIN embeddings e ON e.memory_id = m.id
    WHERE (m.expires_at IS NULL OR m.expires_at > datetime('now'))
      AND (e.memory_id IS NULL OR e.content_hash != lower(hex(randomblob(0))))
    LIMIT ?
  `),

  embeddingStats: db.prepare(`
    SELECT model, COUNT(*) as count, SUM(dims) as total_dims
    FROM embeddings GROUP BY model
  `),

  // ─── Entity Tracking ────────────────────────────────────────
  upsertEntity: db.prepare(`
    INSERT INTO entities (name, type, aliases, profile)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(name, type) DO UPDATE SET
      last_seen = datetime('now'),
      mention_count = mention_count + 1,
      aliases = CASE WHEN excluded.aliases != '[]' THEN excluded.aliases ELSE entities.aliases END,
      profile = CASE WHEN excluded.profile != '{}' THEN excluded.profile ELSE entities.profile END
    RETURNING *
  `),

  linkEntityMemory: db.prepare(`
    INSERT OR IGNORE INTO entity_mentions (entity_id, memory_id, context)
    VALUES (?, ?, ?)
  `),

  getEntity: db.prepare(
    "SELECT * FROM entities WHERE id = ?"
  ),

  getEntityByName: db.prepare(
    "SELECT * FROM entities WHERE name = ? AND type = ?"
  ),

  getEntityMentions: db.prepare(`
    SELECT m.id, m.title, m.type, m.content, em.context, em.created_at
    FROM entity_mentions em
    JOIN memories m ON m.id = em.memory_id
    WHERE em.entity_id = ?
    ORDER BY em.created_at DESC
    LIMIT ?
  `),

  searchEntities: db.prepare(`
    SELECT * FROM entities
    WHERE name LIKE ? OR aliases LIKE ?
    ORDER BY mention_count DESC
    LIMIT ?
  `),

  getAllEntities: db.prepare(`
    SELECT * FROM entities ORDER BY mention_count DESC LIMIT ?
  `),

  getEntitiesByType: db.prepare(`
    SELECT * FROM entities WHERE type = ? ORDER BY mention_count DESC LIMIT ?
  `),

  // ─── Entity Relations (Knowledge Graph v1.2) ────────────────
  upsertEntityRelation: db.prepare(`
    INSERT INTO entity_relations (source_entity_id, target_entity_id, relation_type, context)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(source_entity_id, target_entity_id, relation_type) DO UPDATE SET
      weight = weight + 1,
      context = CASE WHEN excluded.context IS NOT NULL THEN excluded.context ELSE entity_relations.context END
    RETURNING *
  `),

  getEntityRelationsFrom: db.prepare(`
    SELECT er.*, e.name as target_name, e.type as target_type, e.mention_count as target_mentions
    FROM entity_relations er
    JOIN entities e ON e.id = er.target_entity_id
    WHERE er.source_entity_id = ?
    ORDER BY er.weight DESC
  `),

  getEntityRelationsTo: db.prepare(`
    SELECT er.*, e.name as source_name, e.type as source_type, e.mention_count as source_mentions
    FROM entity_relations er
    JOIN entities e ON e.id = er.source_entity_id
    WHERE er.target_entity_id = ?
    ORDER BY er.weight DESC
  `),

  getEntityNeighbors: db.prepare(`
    SELECT DISTINCT e.id, e.name, e.type, e.mention_count, er.relation_type, er.weight,
           CASE WHEN er.source_entity_id = ? THEN 'outgoing' ELSE 'incoming' END as direction
    FROM entity_relations er
    JOIN entities e ON (e.id = er.target_entity_id AND er.source_entity_id = ?)
                    OR (e.id = er.source_entity_id AND er.target_entity_id = ?)
    ORDER BY er.weight DESC
  `),

  getAllEntityRelations: db.prepare(`
    SELECT er.*,
           s.name as source_name, s.type as source_type, s.mention_count as source_mentions,
           t.name as target_name, t.type as target_type, t.mention_count as target_mentions
    FROM entity_relations er
    JOIN entities s ON s.id = er.source_entity_id
    JOIN entities t ON t.id = er.target_entity_id
    ORDER BY er.weight DESC
    LIMIT ?
  `),

  entityRelationCount: db.prepare(
    "SELECT COUNT(*) as count FROM entity_relations"
  ),

  // ─── Webhook Log ─────────────────────────────────────────────
  insertWebhookLog: db.prepare(`
    INSERT INTO webhook_log (source, payload, memory_id, status)
    VALUES (?, ?, ?, ?)
    RETURNING *
  `),

  getWebhookLogs: db.prepare(`
    SELECT * FROM webhook_log ORDER BY created_at DESC LIMIT ?
  `),

  // ─── Temporal Facts ──────────────────────────────────────────
  // Invalidate a fact (set valid_to, link to successor)
  invalidateFact: db.prepare(`
    UPDATE memories SET valid_to = datetime('now'), superseded_by = ?, updated_at = datetime('now')
    WHERE id = ? AND valid_to IS NULL
    RETURNING *
  `),

  // Get currently valid facts only
  getValidFacts: db.prepare(`
    SELECT *, freshness_score(confidence, valid_from, type) as freshness
    FROM memories
    WHERE valid_to IS NULL
      AND (expires_at IS NULL OR expires_at > datetime('now'))
      AND type = ?
    ORDER BY freshness DESC
    LIMIT ?
  `),

  // Get fact history (all versions including invalidated)
  getFactHistory: db.prepare(`
    SELECT *, freshness_score(confidence, valid_from, type) as freshness
    FROM memories
    WHERE title = ? AND type = ?
    ORDER BY valid_from DESC
  `),

  // Get stale facts (low freshness, candidates for review)
  getStaleFacts: db.prepare(`
    SELECT *, freshness_score(confidence, valid_from, type) as freshness
    FROM memories
    WHERE valid_to IS NULL
      AND (expires_at IS NULL OR expires_at > datetime('now'))
      AND type NOT IN ('credential', 'signal')
      AND freshness_score(confidence, valid_from, type) < ?
    ORDER BY freshness_score(confidence, valid_from, type) ASC
    LIMIT ?
  `),

  // Confirm/refresh a fact (reset confidence to 1.0)
  confirmFact: db.prepare(`
    UPDATE memories SET confidence = 1.0, valid_from = datetime('now'), updated_at = datetime('now'), updated_by = ?
    WHERE id = ? AND valid_to IS NULL
    RETURNING *
  `),

  // ─── Decision / Supersedes ──────────────────────────────────
  // Supersede multiple memories by a decision (batch)
  // importance set to 1 (minimum allowed by CHECK constraint)
  supersedeMemory: db.prepare(`
    UPDATE memories SET superseded_by = ?, importance = 1, valid_to = datetime('now'), updated_at = datetime('now')
    WHERE id = ? AND superseded_by IS NULL
  `),

  // Get all memory IDs that are superseded
  getSupersededIds: db.prepare(`
    SELECT id FROM memories WHERE superseded_by IS NOT NULL
  `),

  // Get resolved contradictions (memory_a lost to memory_b or vice versa)
  getResolvedContradictionLosers: db.prepare(`
    SELECT c.memory_a_id, c.memory_b_id, c.resolved_by, c.winner_id
    FROM contradictions c
    WHERE c.status = 'resolved'
  `),

  // Auto-resolve contradictions between two memories
  resolveContradictionBetween: db.prepare(`
    UPDATE contradictions
    SET status = 'resolved', resolved_at = datetime('now'), resolved_by = ?
    WHERE status = 'open'
      AND ((memory_a_id = ? AND memory_b_id = ?) OR (memory_a_id = ? AND memory_b_id = ?))
    RETURNING *
  `),

  // ─── Inbox (Signal Filtering) ────────────────────────────────
  // Efficient server-side signal filtering instead of client-side scan
  // Params: $toPattern, $fromPattern, $since, $limit
  getSignalsForAgent: db.prepare(`
    SELECT * FROM memories
    WHERE type = 'note'
      AND tags LIKE '%"signal"%'
      AND (tags LIKE $toPattern OR tags LIKE '%"to:all"%')
      AND tags NOT LIKE $fromPattern
      AND (expires_at IS NULL OR expires_at > datetime('now'))
      AND updated_at > $since
    ORDER BY updated_at ASC
    LIMIT $limit
  `),

  // ─── 3-Layer Memory System ──────────────────────────────────
  // Index layer: lightweight summaries for fast context loading
  getIndex: db.prepare(`
    SELECT mi.*, m.access_count, m.updated_at, m.validation_status, m.last_validated
    FROM memories_index mi
    JOIN memories m ON m.id = mi.memory_id
    WHERE m.expires_at IS NULL OR m.expires_at > datetime('now')
    ORDER BY mi.importance DESC, m.updated_at DESC
    LIMIT ?
  `),

  getIndexByType: db.prepare(`
    SELECT mi.*, m.access_count, m.updated_at, m.validation_status, m.last_validated
    FROM memories_index mi
    JOIN memories m ON m.id = mi.memory_id
    WHERE mi.type = ?
      AND (m.expires_at IS NULL OR m.expires_at > datetime('now'))
    ORDER BY mi.importance DESC, m.updated_at DESC
    LIMIT ?
  `),

  getIndexByMemoryId: db.prepare(`
    SELECT * FROM memories_index WHERE memory_id = ?
  `),

  updateIndexAccess: db.prepare(`
    UPDATE memories_index SET last_accessed = CURRENT_TIMESTAMP WHERE memory_id = ?
  `),

  // Raw layer: full content deep search via FTS5
  deepSearchRaw: db.prepare(`
    SELECT mr.*, mi.title, mi.type, mi.importance, mi.one_liner, mi.tags
    FROM memories_raw_fts fts
    JOIN memories_raw mr ON mr.id = fts.rowid
    LEFT JOIN memories_index mi ON mi.memory_id = mr.memory_id
    WHERE memories_raw_fts MATCH ?
    ORDER BY rank
    LIMIT ?
  `),

  getRawByMemoryId: db.prepare(`
    SELECT * FROM memories_raw WHERE memory_id = ?
  `),

  // Validation
  setValidationStatus: db.prepare(`
    UPDATE memories SET validation_status = ?, last_validated = datetime('now'), updated_at = datetime('now')
    WHERE id = ?
    RETURNING *
  `),

  getUnvalidated: db.prepare(`
    SELECT id, title, type, importance, validation_status, last_validated, updated_at
    FROM memories
    WHERE validation_status = 'unchecked'
      AND (expires_at IS NULL OR expires_at > datetime('now'))
    ORDER BY importance DESC
    LIMIT ?
  `),

  // Index stats
  indexStats: db.prepare(`
    SELECT type, COUNT(*) as count FROM memories_index GROUP BY type
  `),

  rawStats: db.prepare(`
    SELECT COUNT(*) as total,
           SUM(LENGTH(raw_content)) as total_bytes
    FROM memories_raw
  `),

  // ─── Coordinator (Phase 3) ──────────────────────────────────
  createCoordinationTask: db.prepare(`
    INSERT INTO coordination_tasks (id, task_description, pipeline, context, status)
    VALUES (lower(hex(randomblob(8))), ?, ?, ?, ?)
    RETURNING *
  `),

  getCoordinationTask: db.prepare(
    "SELECT * FROM coordination_tasks WHERE id = ?"
  ),

  updateCoordinationStatus: db.prepare(`
    UPDATE coordination_tasks SET status = ?, current_step = ?, updated_at = datetime('now')
    WHERE id = ?
  `),

  setCoordinationResult: db.prepare(`
    UPDATE coordination_tasks SET status = 'done', result = ?, updated_at = datetime('now')
    WHERE id = ?
  `),

  failCoordinationTask: db.prepare(`
    UPDATE coordination_tasks SET status = 'failed', result = ?, updated_at = datetime('now')
    WHERE id = ?
  `),

  getScratchpad: db.prepare(`
    SELECT * FROM agent_scratchpad WHERE task_id = ? ORDER BY id ASC
  `),

  upsertScratchpad: db.prepare(`
    INSERT INTO agent_scratchpad (task_id, step_name, agent, content)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(task_id, step_name) DO UPDATE SET
      agent = excluded.agent,
      content = excluded.content,
      created_at = datetime('now')
  `),

  getActiveCoordinationTasks: db.prepare(`
    SELECT * FROM coordination_tasks
    WHERE status NOT IN ('done', 'failed')
    ORDER BY created_at DESC
    LIMIT ?
  `),

  getRecentCoordinationTasks: db.prepare(`
    SELECT * FROM coordination_tasks
    ORDER BY updated_at DESC
    LIMIT ?
  `),

  // ─── has_contradiction flag ─────────────────────────────────
  setHasContradiction: db.prepare(`
    UPDATE memories SET has_contradiction = TRUE WHERE id = ?
  `),

  // ─── Coordinator Timeouts ──────────────────────────────────
  timeoutCoordinationTasks: db.prepare(`
    UPDATE coordination_tasks
    SET status = 'failed', result = '{"reason":"timeout after 1h"}', updated_at = datetime('now')
    WHERE status NOT IN ('done', 'failed', 'pending')
      AND updated_at < datetime('now', '-1 hour')
  `),

  // ─── Auto-Validation: find memories with URLs ──────────────
  getMemoriesWithUrls: db.prepare(`
    SELECT id, title, content, validation_status, last_validated
    FROM memories
    WHERE (expires_at IS NULL OR expires_at > datetime('now'))
      AND content LIKE '%http%'
    ORDER BY last_validated ASC NULLS FIRST
    LIMIT ?
  `),

  // ─── Inception Knowledge ──────────────────────────────────
  selectInceptionCandidates: db.prepare(`
    SELECT m.id, m.title, m.content, m.type, m.importance, m.tags,
           m.inception_checked_at, m.inception_depth
    FROM memories m
    WHERE m.type IN ('project', 'research', 'lesson', 'reference', 'decision', 'service')
      AND m.importance >= 3
      AND m.superseded_by IS NULL
      AND (m.expires_at IS NULL OR m.expires_at > datetime('now'))
      AND (m.inception_checked_at IS NULL
           OR m.inception_checked_at < datetime('now', '-30 days'))
    ORDER BY
      CASE
        WHEN m.tags LIKE '%isms%' OR m.tags LIKE '%security%'
             OR m.tags LIKE '%bsi%' OR m.tags LIKE '%iso%' THEN 0
        WHEN m.type = 'decision' THEN 1
        WHEN m.type = 'project' THEN 2
        WHEN m.type = 'lesson' THEN 3
        ELSE 4
      END,
      COALESCE(m.inception_checked_at, '2000-01-01') ASC,
      m.importance DESC
    LIMIT ?
  `),

  updateInceptionStatus: db.prepare(`
    UPDATE memories
    SET inception_checked_at = datetime('now'),
        inception_depth = MAX(COALESCE(inception_depth, 0), ?),
        validation_status = ?
    WHERE id = ?
  `),

  createInceptionRun: db.prepare(`
    INSERT INTO inception_runs (status) VALUES ('running')
  `),

  completeInceptionRun: db.prepare(`
    UPDATE inception_runs
    SET status = ?, completed_at = datetime('now'),
        memories_selected = ?, memories_checked = ?,
        findings_created = ?, contradictions_found = ?,
        graph_links_added = ?, depth_reached = ?,
        cost_estimate_eur = ?, error_message = ?
    WHERE id = ?
  `),

  createInceptionFinding: db.prepare(`
    INSERT INTO inception_findings
      (inception_run_id, source_memory_id, result_memory_id, finding_type,
       validation_status, confidence, source_urls, depth)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `),

  getLastInceptionRun: db.prepare(`
    SELECT * FROM inception_runs ORDER BY id DESC LIMIT 1
  `),
};

// ─── Dream Columns Migration ────────────────────────────────
{
  const dreamCols = db.prepare("PRAGMA table_info(memories)").all() as any[];
  const dreamColNames = dreamCols.map((c: any) => c.name);
  if (!dreamColNames.includes("dream_status")) {
    db.exec("ALTER TABLE memories ADD COLUMN dream_status TEXT DEFAULT 'pending'");
    console.log("[migration] Added dream_status column to memories.");
  }
  if (!dreamColNames.includes("last_dream_processed")) {
    db.exec("ALTER TABLE memories ADD COLUMN last_dream_processed DATETIME");
    console.log("[migration] Added last_dream_processed column to memories.");
  }
}
db.exec("CREATE INDEX IF NOT EXISTS idx_memories_dream_status ON memories(dream_status)");

// ─── Dream State Table ──────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS dream_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT DEFAULT (datetime('now')),
    completed_at TEXT,
    status TEXT DEFAULT 'running' CHECK (status IN ('running', 'completed', 'error')),
    duplicates_merged INTEGER DEFAULT 0,
    stale_archived INTEGER DEFAULT 0,
    importance_adjusted INTEGER DEFAULT 0,
    needs_review INTEGER DEFAULT 0,
    error_message TEXT
  )
`);

// ─── Transaction Helper (AP-N3) ─────────────────────────────
// Wraps multi-step operations in BEGIN/COMMIT/ROLLBACK
export function withTransaction<T>(fn: () => T): T {
  const transaction = db.transaction(fn);
  return transaction();
}

export { db };
export default db;
