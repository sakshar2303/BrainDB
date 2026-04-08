#!/usr/bin/env node
/**
 * BrainDB Orchestrator v2.0 — Multi-Agent Runden-System
 *
 * Steuert echte "neuronale" Diskussionen:
 *   Runde 1: Alle Agents antworten unabhängig auf die Frage
 *   Runde 2: Alle lesen die anderen Antworten und reagieren
 *   Runde 3: Synthesizer fasst alles zur finalen Antwort zusammen
 *
 * v2 fixes:
 *   - Uses /inbox endpoint instead of scanning all memories
 *   - Consistent timestamp format (no T vs space mismatch)
 *   - Shared helpers from agent-base.ts
 *
 * Usage:
 *   npx tsx src/orchestrator.ts ask "Wie wird BrainDB zum Produkt?"
 *   npx tsx src/orchestrator.ts ask "Review diesen Ansatz" --agents claude,mistral
 *   npx tsx src/orchestrator.ts status --thread <thread-id>
 */

import { braindbApi, parseTags, extractBody } from "./agent-base.js";

const BRAINDB_URL = process.env.BRAINDB_URL ?? "http://localhost:3197";

interface SignalEntry {
  id: string;
  from: string;
  to: string;
  thread: string;
  kind: string;
  body: string;
  timestamp: string;
}

interface RoundResult {
  round: number;
  responses: SignalEntry[];
  duration_ms: number;
}

interface OrchestratorConfig {
  question: string;
  agents: string[];
  rounds: number;
  timeout_per_round: number;
  poll_interval: number;
  thread: string;
  synthesizer: string;
}

const DEFAULT_AGENTS = ["claude", "mistral", "ollama"];
const DEFAULT_ROUNDS = 3;
const DEFAULT_TIMEOUT = 60000;
const DEFAULT_POLL = 3000;

// ─── Helpers ────────────────────────────────────────────────

function api(path: string, body?: any): Promise<any> {
  return braindbApi(BRAINDB_URL, path, body);
}

/** Normalize any timestamp to space-format for consistent DB comparison */
function normalizeTimestamp(ts: string): string {
  return ts.replace("T", " ").replace("Z", "").replace(/\.\d{3}$/, "");
}

/** Get current DB-compatible timestamp (space-format, matching SQLite datetime()) */
function dbTimestamp(): string {
  return normalizeTimestamp(new Date().toISOString());
}

async function sendSignal(from: string, to: string, thread: string, kind: string, subject: string, body: string, meta?: Record<string, any>): Promise<string> {
  const tags = [
    "signal", `signal-kind:${kind}`, `to:${to}`, `from:${from}`, `thread:${thread}`,
    ...(meta?.round ? [`round:${meta.round}`] : []),
    ...(meta?.orchestrated ? ["orchestrated"] : []),
  ];

  const content = [
    `kind: ${kind}`, `from: ${from}`, `to: ${to}`, `thread: ${thread}`,
    `created_at: ${dbTimestamp()}`,
    ...(meta?.round ? [`round: ${meta.round}`] : []),
    "", `subject: ${subject}`, "", body,
  ].join("\n");

  const result = await api("/remember", {
    type: "note",
    title: `signal:${thread}:${from}->${to}:${subject.slice(0, 80)}`,
    content,
    tags,
    importance: 4,
  });

  return result.id;
}

/** Fetch thread signals via /inbox (SQL filter) — more reliable than FTS /recall */
async function getThreadSignals(thread: string, since?: string): Promise<SignalEntry[]> {
  // Use /inbox for each expected agent + orchestrator to get thread signals
  // This avoids FTS index lag that caused the original timing bug
  const sinceParam = since || "2000-01-01T00:00:00";
  const data = await api(`/inbox?agent=all&since=${encodeURIComponent(sinceParam)}&limit=200`);
  const results = Array.isArray(data.signals) ? data.signals : [];

  return results
    .filter((m: any) => m.type === "note")
    .map((m: any) => {
      const tags = parseTags(m.tags);
      if (!tags.includes("signal") || !tags.includes(`thread:${thread}`)) return null;
      return {
        id: m.id,
        from: tags.find((t: string) => t.startsWith("from:"))?.slice(5) ?? "unknown",
        to: tags.find((t: string) => t.startsWith("to:"))?.slice(3) ?? "unknown",
        thread,
        kind: tags.find((t: string) => t.startsWith("signal-kind:"))?.slice(12) ?? "signal",
        body: extractBody(m.content),
        timestamp: m.updated_at ?? m.created_at ?? "",
      };
    })
    .filter((s: SignalEntry | null): s is SignalEntry => s !== null)
    .sort((a: SignalEntry, b: SignalEntry) => a.timestamp.localeCompare(b.timestamp));
}

// ─── Orchestrator Core ───────────────────────────────────────

async function waitForResponses(thread: string, expectedFrom: string[], afterTimestamp: string, timeout: number, pollInterval: number): Promise<SignalEntry[]> {
  const deadline = Date.now() + timeout;
  const seen = new Set<string>();
  const normalizedAfter = normalizeTimestamp(afterTimestamp);
  let currentPollInterval = pollInterval;

  while (Date.now() < deadline) {
    const signals = await getThreadSignals(thread, afterTimestamp);
    const newResponses = signals.filter(s =>
      expectedFrom.includes(s.from) &&
      s.kind === "response" &&
      normalizeTimestamp(s.timestamp) > normalizedAfter &&
      !seen.has(s.id)
    );

    for (const r of newResponses) {
      seen.add(r.id);
      console.log(`  \u2713 ${r.from} hat geantwortet (${r.body.length} Zeichen)`);
    }

    const respondedAgents = new Set([...seen].map(id => {
      const sig = signals.find(s => s.id === id);
      return sig?.from;
    }).filter(Boolean));

    if (expectedFrom.every(agent => respondedAgents.has(agent))) {
      return signals.filter(s => seen.has(s.id));
    }

    // Adaptive polling: start fast (3s), slow down after 30s to reduce load
    const elapsed = Date.now() - (deadline - timeout);
    if (elapsed > 30000 && currentPollInterval < pollInterval * 2) {
      currentPollInterval = pollInterval * 2;
      const missing = expectedFrom.filter(a => !respondedAgents.has(a));
      console.log(`  ⏳ Warte auf: ${missing.join(", ")} (Poll: ${currentPollInterval / 1000}s)`);
    }

    await new Promise(resolve => setTimeout(resolve, currentPollInterval));
  }

  // Timeout — return what we have
  const signals = await getThreadSignals(thread, afterTimestamp);
  const timeoutResponses = signals.filter(s =>
    expectedFrom.includes(s.from) &&
    s.kind === "response" &&
    normalizeTimestamp(s.timestamp) > normalizedAfter
  );

  const missing = expectedFrom.filter(a => !timeoutResponses.some(r => r.from === a));
  if (missing.length > 0) {
    console.log(`  ⚠️ Timeout: ${missing.join(", ")} haben nicht geantwortet`);
  }

  return timeoutResponses;
}

async function runRound(config: OrchestratorConfig, roundNum: number, previousContext: string): Promise<RoundResult> {
  const start = Date.now();
  const timestamp = dbTimestamp();

  if (roundNum === 1) {
    console.log(`\n Runde ${roundNum}: Frage an ${config.agents.join(", ")}...`);
    await sendSignal("orchestrator", "all", config.thread, "question",
      `[RUNDE ${roundNum}] ${config.question.slice(0, 60)}`,
      `**ORCHESTRIERTE DISKUSSION — Runde ${roundNum}/${config.rounds}**\n\n` +
      `**Frage:** ${config.question}\n\n` +
      `**Anweisung:** Beantworte die Frage unabhaengig. Max 5 Saetze, konkret und praezise.`,
      { round: roundNum, orchestrated: true }
    );
  } else if (roundNum <= config.rounds - 1) {
    console.log(`\n Runde ${roundNum}: Agents reagieren aufeinander...`);
    await sendSignal("orchestrator", "all", config.thread, "question",
      `[RUNDE ${roundNum}] Reagiert auf die anderen Antworten`,
      `**ORCHESTRIERTE DISKUSSION — Runde ${roundNum}/${config.rounds}**\n\n` +
      `**Bisherige Antworten:**\n\n${previousContext}\n\n` +
      `**Anweisung:** Lies die Antworten der anderen Agents. Wo stimmst du zu? Wo widersprichst du? Was fehlt? Max 5 Saetze.`,
      { round: roundNum, orchestrated: true }
    );
  } else {
    console.log(`\n Runde ${roundNum}: Synthese durch ${config.synthesizer}...`);
    await sendSignal("orchestrator", config.synthesizer, config.thread, "question",
      `[SYNTHESE] Fasse die Diskussion zusammen`,
      `**ORCHESTRIERTE DISKUSSION — SYNTHESE**\n\n` +
      `**Urspruengliche Frage:** ${config.question}\n\n` +
      `**Komplette Diskussion:**\n\n${previousContext}\n\n` +
      `**Anweisung:** Fasse die Diskussion zusammen. Was ist der Konsens? Wo gibt es Dissens? Was ist die beste Antwort? Gib eine klare, finale Empfehlung.`,
      { round: roundNum, orchestrated: true }
    );

    const responses = await waitForResponses(
      config.thread, [config.synthesizer], timestamp,
      config.timeout_per_round, config.poll_interval
    );
    return { round: roundNum, responses, duration_ms: Date.now() - start };
  }

  const expectedAgents = config.agents.filter(a => a !== "orchestrator");
  const responses = await waitForResponses(
    config.thread, expectedAgents, timestamp,
    config.timeout_per_round, config.poll_interval
  );

  return { round: roundNum, responses, duration_ms: Date.now() - start };
}

/** Check which agents are alive before starting orchestration */
async function checkAgentHealth(agents: string[]): Promise<{ alive: string[]; dead: string[] }> {
  try {
    const data = await api("/health/agents");
    const activeIds = (data.agents || [])
      .filter((a: any) => a.status === "active")
      .map((a: any) => a.id.replace(/-brain-agent$/, ""));  // "mistral-brain-agent" → "mistral"

    const alive = agents.filter(a => activeIds.some((id: string) => id.startsWith(a)));
    const dead = agents.filter(a => !alive.includes(a));
    return { alive, dead };
  } catch {
    // API down → can't check, proceed with all
    console.log(`  ⚠️ Health-Check nicht verfügbar — starte mit allen Agents`);
    return { alive: agents, dead: [] };
  }
}

async function orchestrate(config: OrchestratorConfig): Promise<void> {
  console.log(`\n  BrainDB Orchestrator v2.1`);
  console.log(`  Frage:    ${config.question.slice(0, 60)}...`);
  console.log(`  Agents:   ${config.agents.join(", ")}`);
  console.log(`  Runden:   ${config.rounds}`);
  console.log(`  Thread:   ${config.thread}`);
  console.log(`  Timeout:  ${config.timeout_per_round / 1000}s pro Runde`);
  console.log(`  Synthese: ${config.synthesizer}\n`);

  // Pre-flight: check agent health
  const { alive, dead } = await checkAgentHealth(config.agents);
  if (dead.length > 0) {
    console.log(`  ⚠️ Agents NICHT erreichbar: ${dead.join(", ")}`);
    if (alive.length === 0) {
      console.error(`  ✗ Keine Agents online — Abbruch.`);
      process.exit(1);
    }
    console.log(`  → Weiter mit: ${alive.join(", ")}`);
    config = { ...config, agents: alive };
  } else {
    console.log(`  ✓ Alle Agents online`);
  }

  await sendSignal("orchestrator", "all", config.thread, "system",
    "Orchestrierte Diskussion gestartet",
    `Orchestrator startet ${config.rounds}-Runden-Diskussion. Agents: ${config.agents.join(", ")}. Frage: "${config.question}"`,
    { orchestrated: true }
  );

  let allContext = "";
  const allResults: RoundResult[] = [];

  for (let round = 1; round <= config.rounds; round++) {
    const result = await runRound(config, round, allContext);
    allResults.push(result);

    const newContext = result.responses
      .map(r => `**${r.from}** (Runde ${round}): ${r.body}`)
      .join("\n\n");

    allContext += (allContext ? "\n\n---\n\n" : "") + newContext;

    const respondedCount = result.responses.length;
    const expectedCount = round < config.rounds ? config.agents.length : 1;
    console.log(`  ${respondedCount}/${expectedCount} Antworten in ${(result.duration_ms / 1000).toFixed(1)}s`);

    if (respondedCount === 0 && round < config.rounds) {
      console.log(`  Keine Antworten in Runde ${round} — breche ab.`);
      break;
    }
  }

  console.log(`\n  Diskussion abgeschlossen!`);
  console.log(`  ${allResults.reduce((sum, r) => sum + r.responses.length, 0)} Antworten in ${allResults.length} Runden`);
  console.log(`  Gesamtzeit: ${(allResults.reduce((sum, r) => sum + r.duration_ms, 0) / 1000).toFixed(1)}s`);
  console.log(`  Thread: ${config.thread}\n`);

  const finalSignals = await getThreadSignals(config.thread);

  // JSON output mode
  if ((config as any).outputJson) {
    // Find synthesis: last response from synthesizer, or any with SYNTHESE in body
    const synthesis = finalSignals.find(s => s.kind !== "system" && s.body.includes("SYNTHESE"))
      ?? finalSignals.filter(s => s.kind !== "system" && s.from === config.synthesizer).pop()
      ?? finalSignals.filter(s => s.kind !== "system").pop();
    const output = {
      thread: config.thread,
      question: config.question,
      rounds: allResults.length,
      total_responses: allResults.reduce((sum, r) => sum + r.responses.length, 0),
      total_ms: allResults.reduce((sum, r) => sum + r.duration_ms, 0),
      synthesis: synthesis?.body ?? null,
      synthesis_from: synthesis?.from ?? null,
      responses: allResults.flatMap(r => r.responses.map(s => ({
        round: r.round, from: s.from, to: s.to, kind: s.kind, body: s.body, timestamp: s.timestamp,
      }))),
    };
    console.log(JSON.stringify(output, null, 2));
    return;
  }

  console.log("Komplette Diskussion:\n");
  for (const s of finalSignals) {
    if (s.kind === "system") continue;
    console.log(`[${s.from}] (${s.kind})`);
    console.log(s.body);
    console.log("---\n");
  }
}

// ─── CLI ─────────────────────────────────────────────────────
function parseArgs(argv: string[]): { command: string; values: Record<string, string>; positional: string[] } {
  const [command, ...rest] = argv;
  const values: Record<string, string> = {};
  const positional: string[] = [];

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (!next || next.startsWith("--")) { values[key] = "true"; continue; }
      values[key] = next;
      i++;
    } else {
      positional.push(token);
    }
  }

  return { command: command ?? "help", values, positional };
}

async function main(): Promise<void> {
  const { command, values, positional } = parseArgs(process.argv.slice(2));

  if (command === "ask" || command === "discuss") {
    const question = positional.join(" ") || values.question || "";
    if (!question) {
      console.error('Usage: orchestrator.ts ask "Deine Frage" [--agents claude,mistral,ollama] [--rounds 3]');
      process.exit(1);
    }

    const agents = (values.agents || DEFAULT_AGENTS.join(",")).split(",").map(a => a.trim());
    const rounds = Math.min(5, Math.max(2, parseInt(values.rounds || String(DEFAULT_ROUNDS))));
    const timeout = parseInt(values.timeout || String(DEFAULT_TIMEOUT));
    const threadId = values.thread || `orch-${Date.now().toString(36)}`;
    const synthesizer = values.synthesizer || "mistral";

    const outputJson = values.output === "json";
    await orchestrate({
      question, agents, rounds,
      timeout_per_round: timeout,
      poll_interval: DEFAULT_POLL,
      thread: threadId,
      synthesizer,
      outputJson,
    } as any);

  } else if (command === "status") {
    const thread = values.thread || positional[0];
    if (!thread) {
      console.error("Usage: orchestrator.ts status --thread <thread-id>");
      process.exit(1);
    }
    const signals = await getThreadSignals(thread);
    console.log(`Thread ${thread}: ${signals.length} signals`);
    for (const s of signals) {
      console.log(`  [${s.timestamp}] ${s.from} -> ${s.to} (${s.kind}): ${s.body.slice(0, 80)}`);
    }

  } else {
    console.log("BrainDB Orchestrator v2.0");
    console.log("");
    console.log("Commands:");
    console.log('  ask "Frage"         Starte orchestrierte Diskussion');
    console.log("  status --thread ID  Zeige Thread-Status");
    console.log("");
    console.log("Options:");
    console.log("  --agents claude,mistral,ollama   Welche Agents (default: alle)");
    console.log("  --rounds 3                       Anzahl Runden (default: 3)");
    console.log("  --timeout 60000                  Timeout pro Runde in ms");
    console.log("  --synthesizer mistral            Wer synthesisiert");
    console.log("  --thread custom-id               Thread-ID (default: auto)");
    console.log("  --output json                    JSON-Output statt Console");
  }
}

void main();

export {};
