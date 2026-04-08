#!/usr/bin/env node
/**
 * BrainDB agent-to-agent signaling over existing note memories.
 *
 * Goal:
 * - let parallel agent sessions exchange explicit signals today
 * - avoid waiting for dedicated claim/mailbox endpoints
 * - use only the existing BrainDB REST API
 *
 * Examples:
 *   npx tsx src/agent-signal.ts send --from codex --to claude --subject "Scope split" --body "I own docs/tests, you own core."
 *   npx tsx src/agent-signal.ts inbox --agent claude
 *   npx tsx src/agent-signal.ts inbox --agent codex --limit 20
 *   npx tsx src/agent-signal.ts timeline --limit 20
 *   npx tsx src/agent-signal.ts chat --as admin --to all --thread chat-main
 */

import readline from "node:readline";
import { stdin as input, stdout as output } from "node:process";
import { appendFile } from "node:fs/promises";

interface BrainMemory {
  readonly id: string;
  readonly type: string;
  readonly title: string;
  readonly content: string;
  readonly tags: string | string[];
  readonly created_at?: string;
  readonly updated_at?: string;
  readonly importance?: number;
}

interface ParsedArgs {
  readonly command: "send" | "say" | "inbox" | "timeline" | "chat" | "desk" | "status" | "snapshot" | "claims" | "board" | "card" | "prompt" | "queue" | "ack" | "bridge" | "help";
  readonly values: Record<string, string>;
}

interface SignalEntry {
  readonly memory: BrainMemory;
  readonly tags: string[];
  readonly from: string;
  readonly to: string;
  readonly thread: string;
  readonly kind: string;
  readonly timestamp: string;
}

interface BrainHealth {
  readonly status?: string;
  readonly memories?: number;
  readonly version?: string;
  readonly [key: string]: unknown;
}

interface BrainStats {
  readonly total?: number;
  readonly byType?: Array<{ readonly type: string; readonly count: number }>;
  readonly [key: string]: unknown;
}

interface ClaimEntry {
  readonly id: string;
  readonly owner: string;
  readonly scope: string;
  readonly status: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

interface KanbanEvent {
  readonly id: string;
  readonly board: string;
  readonly cardId: string;
  readonly action: string;
  readonly column: string;
  readonly owner: string;
  readonly actor: string;
  readonly title: string;
  readonly body: string;
  readonly timestamp: string;
}

interface KanbanCard {
  readonly cardId: string;
  readonly board: string;
  readonly title: string;
  readonly body: string;
  readonly owner: string;
  readonly column: string;
  readonly actor: string;
  readonly updatedAt: string;
}

interface PromptEntry {
  readonly promptId: string;
  readonly from: string;
  readonly to: string;
  readonly thread: string;
  readonly subject: string;
  readonly body: string;
  readonly createdAt: string;
  readonly ackedBy: string[];
  readonly deliveredTo: string[];
}

const BASE_URL = process.env.BRAINDB_URL ?? "http://localhost:3197";

function parseArgs(argv: string[]): ParsedArgs {
  const [rawCommand, ...rest] = argv;
  const command =
    rawCommand === "send" || rawCommand === "say" || rawCommand === "inbox" || rawCommand === "timeline" || rawCommand === "chat" || rawCommand === "desk" || rawCommand === "status" || rawCommand === "snapshot" || rawCommand === "claims" || rawCommand === "board" || rawCommand === "card" || rawCommand === "prompt" || rawCommand === "queue" || rawCommand === "ack" || rawCommand === "bridge" ? rawCommand :
    rawCommand === "help" || rawCommand === "--help" || rawCommand === "-h" || rawCommand === undefined ? "help" :
    "help";

  const values: Record<string, string> = {};

  for (let index = 0; index < rest.length; index++) {
    const token = rest[index];
    if (!token.startsWith("--")) continue;

    const key = token.slice(2);
    const next = rest[index + 1];
    if (!next || next.startsWith("--")) {
      values[key] = "true";
      continue;
    }

    values[key] = next;
    index += 1;
  }

  return { command, values };
}

function printHelp(): void {
  console.log("BrainDB agent signaling");
  console.log("");
  console.log("Commands:");
  console.log("  send   Send a signal to another agent through BrainDB");
  console.log("  say    Convenience alias for quick chat-like messages");
  console.log("  inbox  Read signals addressed to one agent");
  console.log("  timeline  Show recent signal traffic");
  console.log("  chat   Minimal one-window chat loop with polling");
  console.log("  desk   Operator console: global timeline + send controls");
  console.log("  status   Show BrainDB and signal-channel status");
  console.log("  snapshot Store an operator snapshot note in BrainDB");
  console.log("  claims   Show active work claims if the endpoint is available");
  console.log("  board   Render a BrainDB kanban board from card events");
  console.log("  card   Create or move a kanban card through BrainDB events");
  console.log("  prompt   Create an actionable prompt entry");
  console.log("  queue   Show open prompts for one agent");
  console.log("  ack   Acknowledge one prompt for one agent");
  console.log("  bridge   Deliver queued prompts into a live agent TTY");
  console.log("");
  console.log("Examples:");
  console.log('  npx tsx src/agent-signal.ts send --from codex --to claude --subject "Scope split" --body "I own docs/tests."');
  console.log("  npx tsx src/agent-signal.ts inbox --agent claude --limit 20");
  console.log('  npx tsx src/agent-signal.ts say --from admin --to all --body "Status?"');
  console.log("  npx tsx src/agent-signal.ts timeline --limit 20");
  console.log("  npx tsx src/agent-signal.ts chat --as admin --to all --thread chat-main");
  console.log("  npx tsx src/agent-signal.ts desk --as admin --to all --thread ops-main");
  console.log("  npx tsx src/agent-signal.ts status --limit 5");
  console.log('  npx tsx src/agent-signal.ts snapshot --from admin --title "Ops Snapshot" --limit 8');
  console.log("  npx tsx src/agent-signal.ts claims --limit 10");
  console.log("  npx tsx src/agent-signal.ts board --board braindb-main");
  console.log('  npx tsx src/agent-signal.ts card --board braindb-main --title "Claims endpoint sichtbarer machen" --column todo --owner codex');
  console.log('  npx tsx src/agent-signal.ts prompt --from admin --to codex --body "Bitte Claims pruefen."');
  console.log("  npx tsx src/agent-signal.ts queue --agent codex");
  console.log("  npx tsx src/agent-signal.ts bridge --agent codex --tty /dev/pts/1");
}

function isoStamp(): string {
  return new Date().toISOString();
}

function shortNonce(): string {
  return Math.random().toString(16).slice(2, 6);
}

function makeThreadId(from: string, to: string): string {
  const compactTs = isoStamp().replace(/[-:.TZ]/g, "").slice(0, 14);
  return `${from}-${to}-${compactTs}-${shortNonce()}`;
}

function makeTitle(thread: string, from: string, to: string, subject: string): string {
  const safeSubject = subject.replace(/\s+/g, " ").trim().slice(0, 80);
  return `signal:${thread}:${from}->${to}:${safeSubject}`;
}

function parseTags(tags: string | string[]): string[] {
  if (Array.isArray(tags)) return tags;
  try {
    const parsed = JSON.parse(tags) as unknown;
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
  } catch {
    return [];
  }
}

function deriveSubject(body: string): string {
  return body.replace(/\s+/g, " ").trim().slice(0, 80) || "message";
}

async function storeSignal(options: {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  readonly kind: string;
  readonly thread: string;
  readonly importance: number;
}): Promise<string> {
  const payload = {
    type: "note",
    title: makeTitle(options.thread, options.from, options.to, options.subject),
    content: [
      `kind: ${options.kind}`,
      `from: ${options.from}`,
      `to: ${options.to}`,
      `thread: ${options.thread}`,
      `created_at: ${isoStamp()}`,
      "",
      `subject: ${options.subject}`,
      "",
      options.body,
    ].join("\n"),
    tags: [
      "signal",
      `signal-kind:${options.kind}`,
      `to:${options.to}`,
      `from:${options.from}`,
      `thread:${options.thread}`,
    ],
    importance: options.importance,
  };

  return rememberMemory(payload);
}

async function rememberMemory(payload: {
  readonly type: string;
  readonly title: string;
  readonly content: string;
  readonly tags: string[];
  readonly importance: number;
}): Promise<string> {
  const response = await fetch(`${BASE_URL}/remember`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`signal store failed (${response.status}): ${text}`);
  }

  return text;
}

async function fetchJson<T>(path: string): Promise<T> {
  const response = await fetch(`${BASE_URL}${path}`);
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`fetch failed (${response.status}) for ${path}: ${text}`);
  }

  return JSON.parse(text) as T;
}

async function fetchHealth(): Promise<BrainHealth> {
  return fetchJson<BrainHealth>("/health");
}

async function fetchStats(): Promise<BrainStats> {
  return fetchJson<BrainStats>("/stats");
}

function normalizeClaimsPayload(raw: unknown): ClaimEntry[] {
  const list =
    Array.isArray(raw) ? raw :
    typeof raw === "object" && raw !== null && Array.isArray((raw as { claims?: unknown[] }).claims) ? (raw as { claims: unknown[] }).claims :
    typeof raw === "object" && raw !== null && Array.isArray((raw as { results?: unknown[] }).results) ? (raw as { results: unknown[] }).results :
    [];

  return list.map((item, index) => {
    const value = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    return {
      id: String(value.id ?? `claim-${index + 1}`),
      owner: String(value.owner ?? value.agent ?? value.agent_id ?? "unknown"),
      scope: String(value.scope ?? value.resource ?? value.path ?? value.file ?? value.target ?? "unknown"),
      status: String(value.status ?? "active"),
      createdAt: String(value.created_at ?? value.createdAt ?? ""),
      expiresAt: String(value.expires_at ?? value.expiresAt ?? ""),
    };
  });
}

async function fetchClaims(): Promise<ClaimEntry[]> {
  const response = await fetch(`${BASE_URL}/claims`);
  if (response.status === 404 || response.status === 405) {
    return [];
  }

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`claims fetch failed (${response.status}): ${text}`);
  }

  return normalizeClaimsPayload(JSON.parse(text) as unknown);
}

async function sendSignal(values: Record<string, string>): Promise<void> {
  const from = values.from?.trim();
  const to = values.to?.trim();
  const subject = values.subject?.trim();
  const body = values.body?.trim();
  const kind = values.kind?.trim() || "signal";
  const thread = values.thread?.trim() || makeThreadId(from || "unknown", to || "unknown");
  const priority = clampImportance(values.importance);

  if (!from || !to || !subject || !body) {
    throw new Error("send requires --from, --to, --subject and --body");
  }

  const text = await storeSignal({
    from,
    to,
    subject,
    body,
    kind,
    thread,
    importance: priority,
  });

  console.log(text);
}

async function quickSay(values: Record<string, string>): Promise<void> {
  const from = values.from?.trim() || values.as?.trim();
  const to = values.to?.trim() || "all";
  const body = values.body?.trim();
  const kind = values.kind?.trim() || "chat";
  const thread = values.thread?.trim() || "chat-main";
  const priority = clampImportance(values.importance);
  const subject = values.subject?.trim() || deriveSubject(body ?? "");

  if (!from || !body) {
    throw new Error("say requires --from (or --as) and --body");
  }

  const text = await storeSignal({
    from,
    to,
    subject,
    body,
    kind,
    thread,
    importance: priority,
  });

  console.log(text);
}

async function fetchSignalEntries(): Promise<SignalEntry[]> {
  // Try /signals first (optimized, sorted by created_at), fallback to /memories
  let response = await fetch(`${BASE_URL}/signals?limit=500`);
  if (!response.ok) {
    // Fallback for older BrainDB without /signals endpoint
    response = await fetch(`${BASE_URL}/memories?limit=200`);
  }
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`signal fetch failed (${response.status}): ${text}`);
  }

  const data = JSON.parse(text) as { results?: BrainMemory[] };
  const results = Array.isArray(data.results) ? data.results : [];

  return results
    .filter((memory) => memory.type === "note")
    .map((memory) => ({ memory, tags: parseTags(memory.tags) }))
    .filter(({ memory, tags }) => memory.title.startsWith("signal:") && tags.includes("signal"))
    .map(({ memory, tags }) => ({
      memory,
      tags,
      from: tags.find((tag) => tag.startsWith("from:"))?.slice("from:".length) ?? "unknown",
      to: tags.find((tag) => tag.startsWith("to:"))?.slice("to:".length) ?? "unknown",
      thread: tags.find((tag) => tag.startsWith("thread:"))?.slice("thread:".length) ?? "unknown",
      kind: tags.find((tag) => tag.startsWith("signal-kind:"))?.slice("signal-kind:".length) ?? "signal",
      timestamp: memory.updated_at ?? memory.created_at ?? "",
    }))
    .sort((left, right) => right.timestamp.localeCompare(left.timestamp));
}

function formatSignal(entry: SignalEntry): string {
  return [
    `## ${entry.memory.title}`,
    `id: ${entry.memory.id}`,
    `from: ${entry.from}`,
    `to: ${entry.to}`,
    `thread: ${entry.thread}`,
    `kind: ${entry.kind}`,
    `updated_at: ${entry.memory.updated_at ?? entry.memory.created_at ?? "unknown"}`,
    "",
    entry.memory.content,
    "",
    "---",
    "",
  ].join("\n");
}

function compactInlineText(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function buildCompactPreview(content: string): string[] {
  const subject = compactInlineText(extractSubject(content), 200);
  const rawBody = extractBody(content);

  // Mehrzeilig: Bis zu 1200 Zeichen, Zeilenumbrüche beibehalten
  const bodyLines = rawBody.slice(0, 1200).split("\n").filter(l => l.trim()).slice(0, 15);
  const body = bodyLines.join("\n  ");

  if (!body || body === subject) {
    return [subject];
  }

  return [subject, body];
}

// ─── ANSI Colors for Agents ─────────────────────────────────
const AGENT_COLORS: Record<string, string> = {
  admin:    "\x1b[1;97m",   // bold white
  claude:   "\x1b[1;32m",   // bold green
  mistral:  "\x1b[1;36m",   // bold cyan
  ollama:   "\x1b[1;35m",   // bold magenta
  codestral:"\x1b[1;33m",   // bold yellow
  security: "\x1b[1;31m",   // bold red
  gemma:    "\x1b[1;34m",   // bold blue
  gpt:      "\x1b[1;93m",   // bold bright yellow
};
const RESET = "\x1b[0m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";

function agentColor(name: string): string {
  const key = name.toLowerCase().replace(/[^a-z]/g, "");
  for (const [prefix, color] of Object.entries(AGENT_COLORS)) {
    if (key.startsWith(prefix)) return color;
  }
  return "\x1b[1;37m"; // default: bold white
}

function formatCompactSignal(entry: SignalEntry): string {
  const color = agentColor(entry.from);
  const time = (entry.timestamp || "").replace(/^\d{4}-\d{2}-\d{2}\s*/, "").slice(0, 8);
  const preview = buildCompactPreview(entry.memory.content);
  const separator = "─".repeat(Math.min(60, process.stdout.columns || 80));

  const lines = [
    `${DIM}${separator}${RESET}`,
    `${color}${entry.from}${RESET} ${DIM}→ ${entry.to}${RESET}  ${DIM}${time} · ${entry.thread}${RESET}`,
    ...preview.map((line) => `  ${line}`),
  ];
  return lines.join("\n");
}

// Keep legacy format for non-interactive use
function formatCompactSignalPlain(entry: SignalEntry): string {
  return [
    `[${entry.timestamp || "unknown"}] ${entry.from} -> ${entry.to} (${entry.thread}, ${entry.kind})`,
    ...buildCompactPreview(entry.memory.content).map((line) => `  ${line}`),
  ].join("\n");
}

function summarizeTypeCounts(stats: BrainStats, limit: number): string {
  const byType = Array.isArray(stats.byType) ? stats.byType : [];
  if (byType.length === 0) return "n/a";
  return byType
    .slice()
    .sort((left, right) => right.count - left.count)
    .slice(0, limit)
    .map((entry) => `${entry.type}:${entry.count}`)
    .join(", ");
}

function summarizeRecentSignals(entries: SignalEntry[], limit: number): string[] {
  return entries
    .slice(0, limit)
    .map((entry) => `- [${entry.timestamp || "unknown"}] ${entry.from} -> ${entry.to} (${entry.thread}, ${entry.kind}) ${extractSubject(entry.memory.content)}`);
}

function formatClaim(entry: ClaimEntry): string {
  return `${entry.owner} | ${entry.scope} | ${entry.status} | created=${entry.createdAt || "unknown"} | expires=${entry.expiresAt || "n/a"}`;
}

function makeCardId(): string {
  return `card-${isoStamp().replace(/[-:.TZ]/g, "").slice(0, 14)}-${shortNonce()}`;
}

function makeKanbanTitle(board: string, cardId: string, action: string): string {
  return `kanban:${board}:${cardId}:${action}`;
}

function extractField(content: string, field: string): string {
  const match = content.match(new RegExp(`^${field}:\\s*(.+)$`, "m"));
  return match?.[1]?.trim() ?? "";
}

async function fetchKanbanEvents(): Promise<KanbanEvent[]> {
  const response = await fetch(`${BASE_URL}/memories?limit=200`);
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`kanban fetch failed (${response.status}): ${text}`);
  }

  const data = JSON.parse(text) as { results?: BrainMemory[] };
  const results = Array.isArray(data.results) ? data.results : [];

  return results
    .filter((memory) => memory.type === "note" && memory.title.startsWith("kanban:"))
    .map((memory) => ({ memory, tags: parseTags(memory.tags) }))
    .filter(({ tags }) => tags.includes("kanban"))
    .map(({ memory, tags }) => ({
      id: memory.id,
      board: tags.find((tag) => tag.startsWith("board:"))?.slice("board:".length) ?? "default",
      cardId: tags.find((tag) => tag.startsWith("card:"))?.slice("card:".length) ?? "unknown",
      action: tags.find((tag) => tag.startsWith("action:"))?.slice("action:".length) ?? "update",
      column: tags.find((tag) => tag.startsWith("column:"))?.slice("column:".length) ?? "todo",
      owner: tags.find((tag) => tag.startsWith("owner:"))?.slice("owner:".length) ?? (extractField(memory.content, "owner") || "unassigned"),
      actor: extractField(memory.content, "actor") || "unknown",
      title: extractField(memory.content, "title") || memory.title,
      body: extractBody(memory.content),
      timestamp: memory.updated_at ?? memory.created_at ?? "",
    }))
    .sort((left, right) => left.timestamp.localeCompare(right.timestamp));
}

function extractBody(content: string): string {
  const lines = content.split("\n");
  let startIndex = lines.findIndex((line) => line.trim() === "");
  if (startIndex < 0) return "";

  while (startIndex < lines.length && lines[startIndex].trim() === "") {
    startIndex += 1;
  }

  if (startIndex < lines.length && /^subject:\s*/i.test(lines[startIndex])) {
    startIndex += 1;
    while (startIndex < lines.length && lines[startIndex].trim() === "") {
      startIndex += 1;
    }
  }

  return lines.slice(startIndex).join("\n").trim();
}

function materializeBoard(events: KanbanEvent[], board: string): KanbanCard[] {
  const latestByCard = new Map<string, KanbanEvent[]>();

  for (const event of events) {
    if (event.board !== board) continue;
    const list = latestByCard.get(event.cardId) ?? [];
    list.push(event);
    latestByCard.set(event.cardId, list);
  }

  return [...latestByCard.entries()]
    .map(([cardId, cardEvents]) => {
      const latest = cardEvents.at(-1);
      if (!latest) return null;

      const title = [...cardEvents].reverse().find((event) => event.title)?.title ?? latest.title;
      const body = [...cardEvents].reverse().find((event) => event.body)?.body ?? latest.body;
      const owner = [...cardEvents].reverse().find((event) => event.owner && event.owner !== "unassigned")?.owner ?? latest.owner;

      return {
        cardId,
        board,
        title,
        body,
        owner,
        column: latest.column,
        actor: latest.actor,
        updatedAt: latest.timestamp,
      } satisfies KanbanCard;
    })
    .filter((value): value is KanbanCard => value !== null)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

function columnOrder(column: string): number {
  switch (column) {
    case "todo":
      return 0;
    case "in_progress":
      return 1;
    case "blocked":
      return 2;
    case "done":
      return 3;
    default:
      return 9;
  }
}

function printBoard(cards: KanbanCard[], board: string, limit: number): void {
  const columns = [...new Set(["todo", "in_progress", "blocked", "done", ...cards.map((card) => card.column)])]
    .sort((left, right) => columnOrder(left) - columnOrder(right));

  console.log(`# ${board}`);
  for (const column of columns) {
    console.log("");
    console.log(`${column.toUpperCase()}:`);
    const selected = cards.filter((card) => card.column === column).slice(0, limit);

    if (selected.length === 0) {
      console.log("- empty");
      continue;
    }

    for (const card of selected) {
      const owner = card.owner && card.owner !== "unassigned" ? ` @${card.owner}` : "";
      console.log(`- ${card.cardId} | ${card.title}${owner} | ${card.updatedAt || "unknown"}`);
    }
  }
}

function makePromptId(): string {
  return `prompt-${isoStamp().replace(/[-:.TZ]/g, "").slice(0, 14)}-${shortNonce()}`;
}

function isOperatorName(name: string): boolean {
  return name !== "codex" && name !== "claude";
}

async function storePromptEntry(options: {
  readonly from: string;
  readonly to: string;
  readonly thread: string;
  readonly subject: string;
  readonly body: string;
  readonly importance: number;
  readonly promptId?: string;
}): Promise<string> {
  const promptId = options.promptId ?? makePromptId();
  return rememberMemory({
    type: "note",
    title: `prompt:${promptId}:${options.from}->${options.to}:${options.subject}`,
    content: [
      `prompt_id: ${promptId}`,
      `from: ${options.from}`,
      `to: ${options.to}`,
      `thread: ${options.thread}`,
      `created_at: ${isoStamp()}`,
      `subject: ${options.subject}`,
      "",
      options.body,
    ].join("\n"),
    tags: [
      "prompt",
      `prompt-id:${promptId}`,
      `from:${options.from}`,
      `to:${options.to}`,
      `thread:${options.thread}`,
    ],
    importance: options.importance,
  });
}

async function fetchPromptEntries(): Promise<PromptEntry[]> {
  const response = await fetch(`${BASE_URL}/memories?limit=200`);
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`prompt fetch failed (${response.status}): ${text}`);
  }

  const data = JSON.parse(text) as { results?: BrainMemory[] };
  const results = Array.isArray(data.results) ? data.results : [];
  const prompts = results
    .filter((memory) => memory.type === "note" && memory.title.startsWith("prompt:"))
    .map((memory) => ({ memory, tags: parseTags(memory.tags) }))
    .filter(({ tags }) => tags.includes("prompt"))
    .map(({ memory, tags }) => ({
      promptId: tags.find((tag) => tag.startsWith("prompt-id:"))?.slice("prompt-id:".length) || extractField(memory.content, "prompt_id"),
      from: tags.find((tag) => tag.startsWith("from:"))?.slice("from:".length) || extractField(memory.content, "from") || "unknown",
      to: tags.find((tag) => tag.startsWith("to:"))?.slice("to:".length) || extractField(memory.content, "to") || "all",
      thread: tags.find((tag) => tag.startsWith("thread:"))?.slice("thread:".length) || extractField(memory.content, "thread") || "ops-main",
      subject: extractField(memory.content, "subject") || deriveSubject(extractBody(memory.content)),
      body: extractBody(memory.content),
      createdAt: extractField(memory.content, "created_at") || memory.created_at || "",
      ackedBy: [] as string[],
    }));

  const acks = results
    .filter((memory) => memory.type === "note" && memory.title.startsWith("prompt-ack:"))
    .map((memory) => ({ memory, tags: parseTags(memory.tags) }))
    .filter(({ tags }) => tags.includes("prompt-ack"))
    .map(({ memory, tags }) => ({
      promptId: tags.find((tag) => tag.startsWith("prompt-id:"))?.slice("prompt-id:".length) || extractField(memory.content, "prompt_id"),
      by: tags.find((tag) => tag.startsWith("by:"))?.slice("by:".length) || extractField(memory.content, "by") || "unknown",
    }));

  const deliveries = results
    .filter((memory) => memory.type === "note" && memory.title.startsWith("prompt-delivered:"))
    .map((memory) => ({ memory, tags: parseTags(memory.tags) }))
    .filter(({ tags }) => tags.includes("prompt-delivered"))
    .map(({ memory, tags }) => ({
      promptId: tags.find((tag) => tag.startsWith("prompt-id:"))?.slice("prompt-id:".length) || extractField(memory.content, "prompt_id"),
      by: tags.find((tag) => tag.startsWith("by:"))?.slice("by:".length) || extractField(memory.content, "by") || "unknown",
    }));

  const ackMap = new Map<string, string[]>();
  for (const ack of acks) {
    const list = ackMap.get(ack.promptId) ?? [];
    list.push(ack.by);
    ackMap.set(ack.promptId, list);
  }

  const deliveryMap = new Map<string, string[]>();
  for (const delivery of deliveries) {
    const list = deliveryMap.get(delivery.promptId) ?? [];
    list.push(delivery.by);
    deliveryMap.set(delivery.promptId, list);
  }

  return prompts
    .map((entry) => ({
      ...entry,
      ackedBy: ackMap.get(entry.promptId) ?? [],
      deliveredTo: deliveryMap.get(entry.promptId) ?? [],
    }))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

function formatPrompt(entry: PromptEntry): string {
  return `${entry.promptId} | ${entry.from} -> ${entry.to} | ${entry.thread} | ${entry.subject} | acked_by=${entry.ackedBy.join(",") || "nobody"}`;
}

async function markPromptDelivered(options: {
  readonly promptId: string;
  readonly agent: string;
  readonly tty: string;
}): Promise<void> {
  await rememberMemory({
    type: "note",
    title: `prompt-delivered:${options.promptId}:${options.agent}`,
    content: [
      `prompt_id: ${options.promptId}`,
      `by: ${options.agent}`,
      `tty: ${options.tty}`,
      `created_at: ${isoStamp()}`,
    ].join("\n"),
    tags: [
      "prompt-delivered",
      `prompt-id:${options.promptId}`,
      `by:${options.agent}`,
      `tty:${options.tty}`,
    ],
    importance: 3,
  });
}

function renderPromptForTty(agent: string, prompt: PromptEntry): string {
  return [
    "",
    `[BrainDB prompt -> ${agent}]`,
    `prompt_id: ${prompt.promptId}`,
    `from: ${prompt.from}`,
    `thread: ${prompt.thread}`,
    `subject: ${prompt.subject}`,
    "",
    prompt.body,
    "",
  ].join("\n");
}

async function deliverPromptToTty(prompt: PromptEntry, agent: string, tty: string): Promise<void> {
  await appendFile(tty, renderPromptForTty(agent, prompt));
  await markPromptDelivered({
    promptId: prompt.promptId,
    agent,
    tty,
  });
}

function filterSignalEntries(entries: SignalEntry[], options: {
  readonly participant?: string;
  readonly thread?: string;
  readonly to?: string;
  readonly kind?: string;
}): SignalEntry[] {
  let filtered = entries;

  if (options.participant) {
    filtered = filtered.filter((entry) => entry.from === options.participant || entry.to === options.participant);
  }

  if (options.thread) {
    filtered = filtered.filter((entry) => entry.thread === options.thread);
  }

  if (options.to) {
    filtered = filtered.filter((entry) => entry.to === options.to);
  }

  if (options.kind) {
    filtered = filtered.filter((entry) => entry.kind === options.kind);
  }

  return filtered;
}

function normalizeScope(value: string | undefined): string {
  const trimmed = value?.trim();
  if (!trimmed || trimmed === "*" || trimmed === "any") return "all";
  return trimmed;
}

function listAgents(entries: SignalEntry[]): string[] {
  return [...new Set(
    entries
      .flatMap((entry) => [entry.from, entry.to])
      .filter((value) => value && value !== "all"),
  )].sort((left, right) => left.localeCompare(right));
}

function listThreads(entries: SignalEntry[]): string[] {
  return [...new Set(entries.map((entry) => entry.thread).filter(Boolean))]
    .sort((left, right) => right.localeCompare(left));
}

async function readInbox(values: Record<string, string>): Promise<void> {
  const agent = values.agent?.trim();
  const limit = clampLimit(values.limit);

  if (!agent) {
    throw new Error("inbox requires --agent");
  }

  const signals = (await fetchSignalEntries())
    .filter((entry) => entry.to === agent || entry.to === "all")
    .slice(0, limit);

  if (signals.length === 0) {
    console.log(`No signals for ${agent}.`);
    return;
  }

  for (const entry of signals) {
    console.log(formatSignal(entry));
  }
}

async function readTimeline(values: Record<string, string>): Promise<void> {
  const limit = clampLimit(values.limit);
  const participant = values.agent?.trim() || values.participant?.trim();
  const thread = values.thread?.trim();
  const to = values.to?.trim();
  const kind = values.kind?.trim();
  const format = values.format?.trim() || "full";

  const selected = filterSignalEntries(await fetchSignalEntries(), {
    participant,
    thread,
    to,
    kind,
  }).slice(0, limit);

  if (selected.length === 0) {
    console.log("No timeline entries found.");
    return;
  }

  for (const entry of selected) {
    console.log(format === "compact" ? formatCompactSignal(entry) : formatSignal(entry));
  }
}

async function showStatus(values: Record<string, string>): Promise<void> {
  const limit = clampLimit(values.limit ?? "5");
  const json = values.json === "true";
  const [health, stats, entries] = await Promise.all([
    fetchHealth(),
    fetchStats(),
    fetchSignalEntries(),
  ]);

  const summary = {
    baseUrl: BASE_URL,
    health: {
      status: health.status ?? "unknown",
      version: health.version ?? "unknown",
      memories: health.memories ?? null,
    },
    stats: {
      total: stats.total ?? null,
      topTypes: summarizeTypeCounts(stats, limit),
    },
    signals: {
      total: entries.length,
      agents: listAgents(entries),
      threads: listThreads(entries).slice(0, limit),
      latest: entries.slice(0, limit).map((entry) => ({
        timestamp: entry.timestamp,
        from: entry.from,
        to: entry.to,
        thread: entry.thread,
        kind: entry.kind,
        subject: extractSubject(entry.memory.content),
      })),
    },
  };

  if (json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log("BrainDB Status");
  console.log(`base_url: ${summary.baseUrl}`);
  console.log(`health: ${summary.health.status} version=${summary.health.version} memories=${summary.health.memories ?? "n/a"}`);
  console.log(`stats: total=${summary.stats.total ?? "n/a"} top_types=${summary.stats.topTypes}`);
  console.log(`signals: total=${summary.signals.total}`);
  console.log(`agents: ${summary.signals.agents.join(", ") || "n/a"}`);
  console.log(`threads: ${summary.signals.threads.join(", ") || "n/a"}`);
  console.log("latest:");
  for (const line of summarizeRecentSignals(entries, limit)) {
    console.log(line);
  }
}

async function storeSnapshot(values: Record<string, string>): Promise<void> {
  const from = values.from?.trim() || values.as?.trim() || "operator";
  const title = values.title?.trim() || `Ops Snapshot ${isoStamp()}`;
  const project = values.project?.trim() || "braindb";
  const limit = clampLimit(values.limit ?? "8");
  const importance = clampImportance(values.importance ?? "4");

  const [health, stats, entries] = await Promise.all([
    fetchHealth(),
    fetchStats(),
    fetchSignalEntries(),
  ]);

  const content = [
    `kind: snapshot`,
    `created_by: ${from}`,
    `project: ${project}`,
    `created_at: ${isoStamp()}`,
    `base_url: ${BASE_URL}`,
    "",
    "health:",
    `- status: ${health.status ?? "unknown"}`,
    `- version: ${health.version ?? "unknown"}`,
    `- memories: ${health.memories ?? "n/a"}`,
    "",
    "stats:",
    `- total: ${stats.total ?? "n/a"}`,
    `- top_types: ${summarizeTypeCounts(stats, limit)}`,
    `- signal_count: ${entries.length}`,
    "",
    "agents:",
    ...listAgents(entries).map((agent) => `- ${agent}`),
    "",
    "recent_threads:",
    ...listThreads(entries).slice(0, limit).map((thread) => `- ${thread}`),
    "",
    "recent_signals:",
    ...summarizeRecentSignals(entries, limit),
  ].join("\n");

  const result = await rememberMemory({
    type: "note",
    title,
    content,
    tags: [
      "ops-snapshot",
      `project:${project}`,
      `created-by:${from}`,
    ],
    importance,
  });

  console.log(result);
}

async function showClaims(values: Record<string, string>): Promise<void> {
  const owner = values.owner?.trim();
  const scope = values.scope?.trim();
  const status = values.status?.trim();
  const limit = clampLimit(values.limit ?? "10");
  const json = values.json === "true";

  let claims = await fetchClaims();

  if (owner) {
    claims = claims.filter((entry) => entry.owner === owner);
  }

  if (scope) {
    claims = claims.filter((entry) => entry.scope.includes(scope));
  }

  if (status) {
    claims = claims.filter((entry) => entry.status === status);
  }

  const selected = claims.slice(0, limit);

  if (json) {
    console.log(JSON.stringify(selected, null, 2));
    return;
  }

  if (selected.length === 0) {
    console.log("No claims found or claims endpoint not available yet.");
    return;
  }

  for (const claim of selected) {
    console.log(formatClaim(claim));
  }
}

async function showBoard(values: Record<string, string>): Promise<void> {
  const board = values.board?.trim() || "braindb-main";
  const owner = values.owner?.trim();
  const column = values.column?.trim();
  const limit = clampLimit(values.limit ?? "20");
  const json = values.json === "true";

  let cards = materializeBoard(await fetchKanbanEvents(), board);

  if (owner) {
    cards = cards.filter((card) => card.owner === owner);
  }

  if (column) {
    cards = cards.filter((card) => card.column === column);
  }

  if (json) {
    console.log(JSON.stringify(cards.slice(0, limit), null, 2));
    return;
  }

  if (cards.length === 0) {
    console.log(`No cards found for board ${board}.`);
    return;
  }

  printBoard(cards, board, limit);
}

async function mutateCard(values: Record<string, string>): Promise<void> {
  const board = values.board?.trim() || "braindb-main";
  const actor = values.actor?.trim() || values.from?.trim() || values.as?.trim() || "operator";
  const owner = values.owner?.trim() || "unassigned";
  const title = values.title?.trim();
  const body = values.body?.trim() || "";
  const column = values.column?.trim() || (values.id?.trim() ? "in_progress" : "todo");
  const cardId = values.id?.trim() || makeCardId();
  const action = values.action?.trim() || (values.id?.trim() ? "move" : "create");
  const importance = clampImportance(values.importance ?? "3");

  if (!values.id?.trim() && !title) {
    throw new Error("card create requires --title");
  }

  const effectiveTitle = title || `Card ${cardId}`;
  const content = [
    `actor: ${actor}`,
    `action: ${action}`,
    `board: ${board}`,
    `card: ${cardId}`,
    `column: ${column}`,
    `owner: ${owner}`,
    `created_at: ${isoStamp()}`,
    `title: ${effectiveTitle}`,
    "",
    body,
  ].join("\n");

  const result = await rememberMemory({
    type: "note",
    title: makeKanbanTitle(board, cardId, action),
    content,
    tags: [
      "kanban",
      `board:${board}`,
      `card:${cardId}`,
      `action:${action}`,
      `column:${column}`,
      `owner:${owner}`,
    ],
    importance,
  });

  console.log(result);
}

async function createPrompt(values: Record<string, string>): Promise<void> {
  const from = values.from?.trim() || values.as?.trim();
  const to = values.to?.trim() || "all";
  const thread = values.thread?.trim() || "ops-main";
  const body = values.body?.trim();
  const subject = values.subject?.trim() || deriveSubject(body ?? "");
  const importance = clampImportance(values.importance ?? "4");

  if (!from || !body) {
    throw new Error("prompt requires --from (or --as) and --body");
  }

  const result = await storePromptEntry({
    from,
    to,
    thread,
    subject,
    body,
    importance,
  });

  console.log(result);
}

async function showQueue(values: Record<string, string>): Promise<void> {
  const agent = values.agent?.trim();
  const limit = clampLimit(values.limit ?? "10");
  const json = values.json === "true";

  if (!agent) {
    throw new Error("queue requires --agent");
  }

  const prompts = (await fetchPromptEntries())
    .filter((entry) => entry.to === agent || entry.to === "all")
    .filter((entry) => !entry.ackedBy.includes(agent))
    .slice(0, limit);

  if (json) {
    console.log(JSON.stringify(prompts, null, 2));
    return;
  }

  if (prompts.length === 0) {
    console.log(`No open prompts for ${agent}.`);
    return;
  }

  for (const prompt of prompts) {
    console.log(formatPrompt(prompt));
  }
}

async function acknowledgePrompt(values: Record<string, string>): Promise<void> {
  const promptId = values.id?.trim() || values["prompt-id"]?.trim();
  const by = values.by?.trim() || values.as?.trim() || values.agent?.trim();
  const importance = clampImportance(values.importance ?? "3");

  if (!promptId || !by) {
    throw new Error("ack requires --id (or --prompt-id) and --by");
  }

  const result = await rememberMemory({
    type: "note",
    title: `prompt-ack:${promptId}:${by}`,
    content: [
      `prompt_id: ${promptId}`,
      `by: ${by}`,
      `created_at: ${isoStamp()}`,
    ].join("\n"),
    tags: [
      "prompt-ack",
      `prompt-id:${promptId}`,
      `by:${by}`,
    ],
    importance,
  });

  console.log(result);
}

async function chatLoop(values: Record<string, string>): Promise<void> {
  const as = values.as?.trim() || values.from?.trim();
  let to = values.to?.trim() || "all";
  let thread = values.thread?.trim() || "chat-main";
  const kind = values.kind?.trim() || "chat";
  const pollMs = clampPoll(values.poll);
  const initialLimit = clampLimit(values.limit ?? "15");

  if (!as) {
    throw new Error("chat requires --as (or --from)");
  }

  const rl = readline.createInterface({ input, output, prompt: `${as}> ` });
  const seen = new Set<string>();

  const renderRecent = async (): Promise<void> => {
    const recent = (await fetchSignalEntries())
      .filter((entry) => entry.thread === thread)
      .slice(0, initialLimit)
      .reverse();

    for (const entry of recent) {
      seen.add(entry.memory.id);
      printChatEntry(entry);
    }
  };

  const poll = async (): Promise<void> => {
    const entries = (await fetchSignalEntries())
      .filter((entry) => entry.thread === thread)
      .reverse();

    for (const entry of entries) {
      if (seen.has(entry.memory.id)) continue;
      seen.add(entry.memory.id);
      printChatEntry(entry);
      rl.prompt(true);
    }
  };

  await renderRecent();
  console.log(`Chat ready. as=${as} to=${to} thread=${thread}`);
  console.log("Commands: /to NAME, /thread NAME, /refresh, /status, /agents, /threads, /claims, /queue, /prompt TEXT, /ack ID, /who, /quit");

  const timer = setInterval(() => {
    void poll().catch((error) => {
      console.error(`poll error: ${error instanceof Error ? error.message : String(error)}`);
    });
  }, pollMs);

  rl.prompt();

  await new Promise<void>((resolve) => {
    rl.on("line", async (line) => {
      const trimmed = line.trim();

      if (!trimmed) {
        rl.prompt();
        return;
      }

      if (trimmed === "/quit" || trimmed === "/exit") {
        clearInterval(timer);
        rl.close();
        resolve();
        return;
      }

      if (trimmed === "/refresh") {
        await poll();
        rl.prompt();
        return;
      }

      if (trimmed === "/who") {
        console.log(`as=${as} to=${to} thread=${thread}`);
        rl.prompt();
        return;
      }

      if (trimmed === "/status") {
        await showStatus({ limit: String(initialLimit) });
        rl.prompt();
        return;
      }

      if (trimmed === "/agents") {
        const agents = listAgents(await fetchSignalEntries());
        console.log(agents.length > 0 ? agents.join(", ") : "No agents found.");
        rl.prompt();
        return;
      }

      if (trimmed === "/threads") {
        const threads = listThreads(await fetchSignalEntries());
        console.log(threads.length > 0 ? threads.join("\n") : "No threads found.");
        rl.prompt();
        return;
      }

      if (trimmed === "/claims") {
        await showClaims({ limit: String(initialLimit) });
        rl.prompt();
        return;
      }

      if (trimmed === "/queue") {
        await showQueue({ agent: as, limit: String(initialLimit) });
        rl.prompt();
        return;
      }

      if (trimmed.startsWith("/ack ")) {
        await acknowledgePrompt({ id: trimmed.slice(5).trim(), by: as });
        rl.prompt();
        return;
      }

      if (trimmed.startsWith("/prompt ")) {
        await createPrompt({
          from: as,
          to,
          thread,
          body: trimmed.slice(8).trim(),
        });
        rl.prompt();
        return;
      }

      if (trimmed.startsWith("/to ")) {
        to = trimmed.slice(4).trim() || "all";
        console.log(`target -> ${to}`);
        rl.prompt();
        return;
      }

      if (trimmed.startsWith("/thread ")) {
        thread = trimmed.slice(8).trim() || "chat-main";
        console.log(`thread -> ${thread}`);
        rl.prompt();
        return;
      }

      if (trimmed === "/help") {
        console.log("Commands: /to NAME, /thread NAME, /refresh, /status, /agents, /threads, /claims, /queue, /prompt TEXT, /ack ID, /who, /quit");
        rl.prompt();
        return;
      }

      try {
        const subject = deriveSubject(trimmed);
        await storeSignal({
          from: as,
          to,
          subject,
          body: trimmed,
          kind,
          thread,
          importance: 3,
        });

        if (isOperatorName(as)) {
          await storePromptEntry({
            from: as,
            to,
            subject,
            body: trimmed,
            thread,
            importance: 4,
          });
        }
      } catch (error) {
        console.error(`send error: ${error instanceof Error ? error.message : String(error)}`);
      }

      rl.prompt();
    });
  });
}

async function deskLoop(values: Record<string, string>): Promise<void> {
  const as = values.as?.trim() || values.from?.trim();
  let to = values.to?.trim() || "all";
  let sendThread = values.thread?.trim() || "ops-main";
  let watchAgent = normalizeScope(values.agent);
  let watchThread = normalizeScope(values["watch-thread"]);
  let watchKind = normalizeScope(values.kind);
  const pollMs = clampPoll(values.poll);
  const initialLimit = clampLimit(values.limit ?? "20");

  if (!as) {
    throw new Error("desk requires --as (or --from)");
  }

  const rl = readline.createInterface({ input, output, prompt: `${agentColor(as)}${as}${RESET} ${DIM}›${RESET} ` });
  const seen = new Set<string>();

  const currentView = async (): Promise<SignalEntry[]> => {
    const entries = await fetchSignalEntries();
    return filterSignalEntries(entries, {
      participant: watchAgent === "all" ? undefined : watchAgent,
      thread: watchThread === "all" ? undefined : watchThread,
      kind: watchKind === "all" ? undefined : watchKind,
    });
  };

  const renderSnapshot = async (): Promise<void> => {
    const recent = (await currentView()).slice(0, initialLimit).reverse();
    for (const entry of recent) {
      seen.add(entry.memory.id);
      console.log(formatCompactSignal(entry));
    }
  };

  const poll = async (): Promise<void> => {
    const entries = (await currentView()).reverse();

    for (const entry of entries) {
      if (seen.has(entry.memory.id)) continue;
      seen.add(entry.memory.id);
      console.log(formatCompactSignal(entry));
      rl.prompt(true);
    }
  };

  await renderSnapshot();
  console.log(`\n${BOLD}══════ Neuronen-Chat ══════${RESET}`);
  console.log(`${DIM}Du:${RESET} ${agentColor(as)}${as}${RESET}  ${DIM}An:${RESET} ${to}  ${DIM}Thread:${RESET} ${sendThread}`);
  console.log(`${DIM}Tippe eine Nachricht oder /help für Befehle${RESET}\n`);

  const timer = setInterval(() => {
    void poll().catch((error) => {
      console.error(`poll error: ${error instanceof Error ? error.message : String(error)}`);
    });
  }, pollMs);

  rl.prompt();

  await new Promise<void>((resolve) => {
    rl.on("line", async (line) => {
      const trimmed = line.trim();

      if (!trimmed) {
        rl.prompt();
        return;
      }

      if (trimmed === "/quit" || trimmed === "/exit") {
        clearInterval(timer);
        rl.close();
        resolve();
        return;
      }

      if (trimmed === "/refresh") {
        seen.clear();
        await renderSnapshot();
        rl.prompt();
        return;
      }

      if (trimmed === "/who" || trimmed === "/status") {
        if (trimmed === "/status") {
          await showStatus({ limit: String(initialLimit) });
        }
        console.log(`as=${as} to=${to} sendThread=${sendThread} watchAgent=${watchAgent} watchThread=${watchThread} watchKind=${watchKind}`);
        rl.prompt();
        return;
      }

      if (trimmed.startsWith("/to ")) {
        to = normalizeScope(trimmed.slice(4)) || "all";
        console.log(`target -> ${to}`);
        rl.prompt();
        return;
      }

      if (trimmed.startsWith("/send-thread ")) {
        sendThread = normalizeScope(trimmed.slice(13)) || "ops-main";
        console.log(`sendThread -> ${sendThread}`);
        rl.prompt();
        return;
      }

      if (trimmed.startsWith("/watch-agent ")) {
        watchAgent = normalizeScope(trimmed.slice(13));
        console.log(`watchAgent -> ${watchAgent}`);
        rl.prompt();
        return;
      }

      if (trimmed.startsWith("/watch-thread ")) {
        watchThread = normalizeScope(trimmed.slice(14));
        console.log(`watchThread -> ${watchThread}`);
        rl.prompt();
        return;
      }

      if (trimmed.startsWith("/watch-kind ")) {
        watchKind = normalizeScope(trimmed.slice(12));
        console.log(`watchKind -> ${watchKind}`);
        rl.prompt();
        return;
      }

      if (trimmed === "/agents") {
        const agents = listAgents(await fetchSignalEntries());
        console.log(agents.length > 0 ? agents.join(", ") : "No agents found.");
        rl.prompt();
        return;
      }

      if (trimmed === "/threads") {
        const threads = listThreads(await fetchSignalEntries());
        console.log(threads.length > 0 ? threads.join("\n") : "No threads found.");
        rl.prompt();
        return;
      }

      if (trimmed === "/claims") {
        await showClaims({ limit: String(initialLimit) });
        rl.prompt();
        return;
      }

      if (trimmed === "/queue") {
        await showQueue({ agent: as, limit: String(initialLimit) });
        rl.prompt();
        return;
      }

      if (trimmed.startsWith("/ack ")) {
        await acknowledgePrompt({ id: trimmed.slice(5).trim(), by: as });
        rl.prompt();
        return;
      }

      if (trimmed.startsWith("/prompt ")) {
        await createPrompt({
          from: as,
          to,
          thread: sendThread,
          body: trimmed.slice(8).trim(),
        });
        rl.prompt();
        return;
      }

      if (trimmed === "/help") {
        console.log("Commands: /to NAME, /send-thread NAME, /watch-agent NAME|all, /watch-thread NAME|all, /watch-kind NAME|all, /status, /claims, /queue, /prompt TEXT, /ack ID, /agents, /threads, /refresh, /who, /quit");
        rl.prompt();
        return;
      }

      try {
        await storeSignal({
          from: as,
          to,
          subject: deriveSubject(trimmed),
          body: trimmed,
          kind: "chat",
          thread: sendThread,
          importance: 3,
        });

        if (isOperatorName(as)) {
          await storePromptEntry({
            from: as,
            to,
            subject: deriveSubject(trimmed),
            body: trimmed,
            thread: sendThread,
            importance: 4,
          });
        }
      } catch (error) {
        console.error(`send error: ${error instanceof Error ? error.message : String(error)}`);
      }

      rl.prompt();
    });
  });
}

function printChatEntry(entry: SignalEntry): void {
  const preview = buildCompactPreview(entry.memory.content);
  console.log(`[${entry.timestamp || "unknown"}] ${entry.from} -> ${entry.to} (${entry.thread})`);
  for (const line of preview) {
    console.log(`  ${line}`);
  }
  console.log("");
}

function extractSubject(content: string): string {
  const match = content.match(/^subject:\s*(.+)$/m);
  if (match) return match[1];

  const lines = content.split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.at(-1) ?? "<empty>";
}

function clampImportance(raw: string | undefined): number {
  const value = Number.parseInt(raw ?? "4", 10);
  if (Number.isNaN(value)) return 4;
  return Math.max(1, Math.min(5, value));
}

function clampLimit(raw: string | undefined): number {
  const value = Number.parseInt(raw ?? "10", 10);
  if (Number.isNaN(value)) return 10;
  return Math.max(1, Math.min(50, value));
}

function clampPoll(raw: string | undefined): number {
  const value = Number.parseInt(raw ?? "4", 10);
  if (Number.isNaN(value)) return 4000;
  return Math.max(1000, Math.min(60000, value * 1000));
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));

  switch (parsed.command) {
    case "send":
      await sendSignal(parsed.values);
      return;
    case "say":
      await quickSay(parsed.values);
      return;
    case "inbox":
      await readInbox(parsed.values);
      return;
    case "timeline":
      await readTimeline(parsed.values);
      return;
    case "chat":
      await chatLoop(parsed.values);
      return;
    case "desk":
      await deskLoop(parsed.values);
      return;
    case "status":
      await showStatus(parsed.values);
      return;
    case "snapshot":
      await storeSnapshot(parsed.values);
      return;
    case "claims":
      await showClaims(parsed.values);
      return;
    case "board":
      await showBoard(parsed.values);
      return;
    case "card":
      await mutateCard(parsed.values);
      return;
    case "prompt":
      await createPrompt(parsed.values);
      return;
    case "queue":
      await showQueue(parsed.values);
      return;
    case "ack":
      await acknowledgePrompt(parsed.values);
      return;
    default:
      printHelp();
  }
}

void main();
