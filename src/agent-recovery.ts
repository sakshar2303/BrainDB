/**
 * Agent Recovery — Automatic recovery for Docker-based BrainDB agents.
 *
 * Runs every 5 minutes, detects inactive agents (>10 min no heartbeat),
 * and attempts Docker restarts with a circuit breaker (max 3 per hour).
 */

import { exec } from "child_process";
import { promisify } from "util";
import type BetterSqlite3 from "better-sqlite3";

const execAsync = promisify(exec);

// ─── Types ──────────────────────────────────────────────────────

interface RecoveryRecipe {
  agentId: string;
  containerName: string;
  maxRetries: number;
  cooldownMs: number;
}

interface RecoveryAttempt {
  agentId: string;
  timestamp: number;
  success: boolean;
  error?: string;
}

// ─── Configuration ──────────────────────────────────────────────

const RECIPES: RecoveryRecipe[] = [
  { agentId: "vibe", containerName: "vibe-agent", maxRetries: 3, cooldownMs: 3600000 },
  { agentId: "codex", containerName: "codex-agent", maxRetries: 3, cooldownMs: 3600000 },
];

const CHECK_INTERVAL_MS = 5 * 60 * 1000;   // 5 minutes
const INACTIVE_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes

// ─── State (in-memory circuit breaker) ──────────────────────────

const attempts: RecoveryAttempt[] = [];

function recentAttempts(agentId: string, windowMs: number): RecoveryAttempt[] {
  const cutoff = Date.now() - windowMs;
  return attempts.filter(a => a.agentId === agentId && a.timestamp > cutoff);
}

function pruneOldAttempts(): void {
  const oldest = Math.max(...RECIPES.map(r => r.cooldownMs));
  const cutoff = Date.now() - oldest;
  let i = 0;
  while (i < attempts.length) {
    if (attempts[i].timestamp < cutoff) {
      attempts.splice(i, 1);
    } else {
      i++;
    }
  }
}

// ─── Recovery Logic ─────────────────────────────────────────────

async function restartContainer(containerName: string): Promise<{ ok: boolean; output: string }> {
  try {
    const { stdout, stderr } = await execAsync(`docker restart ${containerName}`, { timeout: 30_000 });
    return { ok: true, output: (stdout || stderr).trim() };
  } catch (err: any) {
    return { ok: false, output: err.message || String(err) };
  }
}

function logIssue(db: BetterSqlite3.Database, agentId: string, message: string, tags: string[]): void {
  try {
    const title = `Recovery: ${agentId}`;
    const tagsJson = JSON.stringify(tags);
    // Use raw SQL — stmts may not be available here
    db.prepare(`
      INSERT INTO memories (id, type, title, content, tags, importance, source, version, updated_by, valid_from, confidence)
      VALUES (lower(hex(randomblob(8))), 'issue', ?, ?, ?, 4, 'agent-recovery', 1, 'agent-recovery', datetime('now'), 1.0)
    `).run(title, message, tagsJson);
  } catch (err) {
    console.error(`[agent-recovery] Failed to log issue: ${err instanceof Error ? err.message : err}`);
  }
}

function emitSignal(db: BetterSqlite3.Database, agentId: string, success: boolean, detail: string): void {
  try {
    const title = success
      ? `Agent ${agentId} recovered`
      : `Agent ${agentId} recovery failed`;
    const tags = JSON.stringify(["signal", "agent-recovery", agentId, success ? "recovered" : "failed"]);
    db.prepare(`
      INSERT INTO memories (id, type, title, content, tags, importance, source, version, updated_by, valid_from, confidence, expires_at)
      VALUES (lower(hex(randomblob(8))), 'note', ?, ?, ?, ?, 'agent-recovery', 1, 'agent-recovery', datetime('now'), 1.0, datetime('now', '+1 hour'))
    `).run(title, detail, tags, success ? 3 : 5);
  } catch (err) {
    console.error(`[agent-recovery] Failed to emit signal: ${err instanceof Error ? err.message : err}`);
  }
}

// ─── Main Check Loop ────────────────────────────────────────────

async function checkAndRecover(db: BetterSqlite3.Database): Promise<void> {
  pruneOldAttempts();

  // Mark inactive agents (same as health endpoint)
  try {
    db.prepare(`
      UPDATE agents SET status = 'inactive'
      WHERE status = 'active' AND last_seen < datetime('now', '-5 minutes')
    `).run();
  } catch {}

  const agents = db.prepare("SELECT * FROM agents ORDER BY last_seen DESC").all() as any[];

  for (const recipe of RECIPES) {
    const agent = agents.find(a => a.agent_id === recipe.agentId);

    // No agent record at all — nothing to recover
    if (!agent) continue;

    // Agent is active — no recovery needed
    if (agent.status === "active") continue;

    // Check inactivity threshold
    const lastSeen = new Date(agent.last_seen + "Z").getTime();
    const downMs = Date.now() - lastSeen;
    if (downMs < INACTIVE_THRESHOLD_MS) continue;

    const downMinutes = Math.round(downMs / 60_000);

    // Circuit breaker: check recent attempts
    const recent = recentAttempts(recipe.agentId, recipe.cooldownMs);
    if (recent.length >= recipe.maxRetries) {
      const failCount = recent.filter(a => !a.success).length;
      if (failCount >= recipe.maxRetries) {
        console.log(`[agent-recovery] ${recipe.agentId}: circuit breaker open (${failCount}/${recipe.maxRetries} failed attempts in last ${recipe.cooldownMs / 60000}min)`);
        continue;
      }
      // If some succeeded, we still allow more attempts
      if (recent.length >= recipe.maxRetries) continue;
    }

    // Attempt recovery
    console.log(`[agent-recovery] ${recipe.agentId}: inactive for ${downMinutes}min — restarting container '${recipe.containerName}'...`);

    const result = await restartContainer(recipe.containerName);
    const attempt: RecoveryAttempt = {
      agentId: recipe.agentId,
      timestamp: Date.now(),
      success: result.ok,
      error: result.ok ? undefined : result.output,
    };
    attempts.push(attempt);

    if (result.ok) {
      console.log(`[agent-recovery] ${recipe.agentId}: container restarted successfully`);
      emitSignal(db, recipe.agentId, true,
        `Container '${recipe.containerName}' restarted after ${downMinutes}min inactivity. Output: ${result.output}`);
      logIssue(db, recipe.agentId,
        `Auto-Recovery erfolgreich: Container '${recipe.containerName}' neu gestartet nach ${downMinutes}min Inaktivitaet.`,
        ["agent-recovery", "auto-recovered", recipe.agentId]);
    } else {
      console.error(`[agent-recovery] ${recipe.agentId}: restart failed — ${result.output}`);
      emitSignal(db, recipe.agentId, false,
        `Container '${recipe.containerName}' restart failed after ${downMinutes}min inactivity. Error: ${result.output}`);
      logIssue(db, recipe.agentId,
        `Auto-Recovery fehlgeschlagen: Container '${recipe.containerName}' konnte nicht neu gestartet werden. Fehler: ${result.output}`,
        ["agent-recovery", "recovery-failed", recipe.agentId]);
    }
  }
}

// ─── Public API ─────────────────────────────────────────────────

let intervalHandle: ReturnType<typeof setInterval> | null = null;

export function startRecoveryLoop(db: BetterSqlite3.Database): void {
  if (intervalHandle) return; // Already running

  console.log(`[agent-recovery] Started: checking every ${CHECK_INTERVAL_MS / 60000}min for inactive agents (threshold: ${INACTIVE_THRESHOLD_MS / 60000}min)`);
  console.log(`[agent-recovery] Recipes: ${RECIPES.map(r => `${r.agentId} → ${r.containerName}`).join(", ")}`);

  intervalHandle = setInterval(() => {
    checkAndRecover(db).catch(err => {
      console.error(`[agent-recovery] Check failed: ${err instanceof Error ? err.message : err}`);
    });
  }, CHECK_INTERVAL_MS);
}

export function stopRecoveryLoop(): void {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
    console.log("[agent-recovery] Stopped");
  }
}
