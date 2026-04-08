/**
 * Shared Agent Base — Common code for all BrainDB Brain Agents
 *
 * Extracts identical logic from mistral-agent.ts and ollama-agent.ts:
 * - BrainDB API wrapper
 * - Signal protocol (send, fetch inbox, thread context)
 * - Heartbeat loop
 * - Poll loop with dedup
 *
 * Each agent only needs to implement:
 * - AgentConfig (id, type, model, targets)
 * - callLLM(prompt: string) → string
 */

// ─── Agent State Machine ────────────────────────────────────

export type AgentState = "booting" | "ready" | "claiming" | "executing" | "idle" | "shutdown";

const VALID_TRANSITIONS: Record<AgentState, AgentState[]> = {
  booting:   ["ready", "shutdown"],
  ready:     ["idle", "claiming", "shutdown"],
  claiming:  ["executing", "idle", "shutdown"],
  executing: ["idle", "claiming", "shutdown"],
  idle:      ["claiming", "executing", "shutdown"],
  shutdown:  [],
};

export interface AgentStateTracker {
  current: AgentState;
  since: number;
  transition(to: AgentState): void;
}

function createStateTracker(agentId: string): AgentStateTracker {
  const tracker: AgentStateTracker = {
    current: "booting",
    since: Date.now(),
    transition(to: AgentState) {
      if (tracker.current === to) return;
      const allowed = VALID_TRANSITIONS[tracker.current];
      if (!allowed.includes(to)) {
        console.warn(`[state] Invalid transition: ${tracker.current} -> ${to} (agent: ${agentId})`);
        return;
      }
      const elapsed = Date.now() - tracker.since;
      console.log(`[state] ${tracker.current} -> ${to} (after ${elapsed}ms)`);
      tracker.current = to;
      tracker.since = Date.now();
    },
  };
  return tracker;
}

// ─── Types ───────────────────────────────────────────────────

export interface BrainMemory {
  readonly id: string;
  readonly type: string;
  readonly title: string;
  readonly content: string;
  readonly tags: string | string[];
  readonly created_at?: string;
  readonly updated_at?: string;
}

export interface SignalEntry {
  readonly memory: BrainMemory;
  readonly tags: string[];
  readonly from: string;
  readonly to: string;
  readonly thread: string;
  readonly kind: string;
  readonly timestamp: string;
}

export interface AgentConfig {
  readonly agentId: string;
  readonly agentType: string;
  readonly model: string;
  readonly braindbUrl: string;
  readonly pollIntervalMs: number;
  /** Signal targets this agent listens to, e.g. ["mistral"] or ["ollama", "gpu"] */
  readonly listenTargets: string[];
  /** Display name for banner */
  readonly displayName: string;
  /** Extra info for banner (e.g. "GPU: RTX 3060") */
  readonly bannerExtra?: string;
  /** Extra meta for heartbeat */
  readonly heartbeatMeta?: Record<string, unknown>;
}

// ─── Helpers ─────────────────────────────────────────────────

export function parseTags(tags: string | string[]): string[] {
  if (Array.isArray(tags)) return tags;
  try {
    const parsed = JSON.parse(tags) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export function extractBody(content: string): string {
  const lines = content.split("\n");
  const subjectIdx = lines.findIndex(l => l.startsWith("subject:"));
  if (subjectIdx >= 0) {
    const afterSubject = lines.slice(subjectIdx + 1).join("\n").trim();
    if (afterSubject) return afterSubject;
  }
  let bodyStart = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === "") { bodyStart = i + 1; continue; }
    if (!lines[i].match(/^(kind|from|to|thread|created_at|subject):\s/)) { bodyStart = i; break; }
  }
  return lines.slice(bodyStart).join("\n").trim();
}

// ─── BrainDB API ────────────────────────────────────────────

export async function braindbApi(baseUrl: string, path: string, body?: any, method?: string): Promise<any> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: method ?? (body !== undefined ? "POST" : "GET"),
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`BrainDB ${res.status}: ${text}`);
  }
  return res.json();
}

// ─── Signal Protocol ────────────────────────────────────────

export async function sendSignal(
  baseUrl: string, from: string, to: string, thread: string,
  subject: string, body: string, model: string
): Promise<void> {
  const content = [
    `kind: response`, `from: ${from}`, `to: ${to}`, `thread: ${thread}`,
    `created_at: ${new Date().toISOString()}`, "", `subject: ${subject}`, "", body,
  ].join("\n");

  const tags = [
    "signal", "signal-kind:response",
    `to:${to}`, `from:${from}`, `thread:${thread}`, `model:${model}`,
  ];

  await braindbApi(baseUrl, "/remember", {
    type: "note", title: `signal:${thread}:${from}->${to}:${subject}`,
    content, tags, importance: 3,
  });
}

export async function sendHeartbeat(config: AgentConfig, task: string, state?: AgentState): Promise<void> {
  try {
    await braindbApi(config.braindbUrl, "/agent/heartbeat", {
      agent_id: config.agentId,
      agent_type: config.agentType,
      cwd: process.cwd(),
      current_task: task,
      state: state ?? null,
      meta: { model: config.model, poll_interval: config.pollIntervalMs / 1000, state: state ?? undefined, ...config.heartbeatMeta },
    });
  } catch (e) {
    console.error(`[heartbeat] ${e instanceof Error ? e.message : e}`);
  }
}

export async function fetchInbox(config: AgentConfig, since?: string): Promise<SignalEntry[]> {
  const agentName = config.listenTargets[0];

  // Use efficient /inbox endpoint (server-side SQL filtering)
  // Falls back to /memories scan if /inbox not available
  let results: BrainMemory[];
  try {
    const data = await braindbApi(config.braindbUrl,
      `/inbox?agent=${agentName}&since=${encodeURIComponent(since || "2000-01-01T00:00:00")}&limit=50`
    );
    results = Array.isArray(data.signals) ? data.signals : [];
  } catch {
    // Fallback: old method (full scan) — remove once /inbox is stable
    const data = await braindbApi(config.braindbUrl, "/memories?limit=200");
    const all = Array.isArray(data.results) ? data.results : [];
    results = all.filter((m: BrainMemory) => {
      const tags = parseTags(m.tags);
      if (!tags.includes("signal")) return false;
      const toTag = tags.find(t => t.startsWith("to:"));
      if (!(config.listenTargets.some(t => toTag === `to:${t}`) || toTag === "to:all")) return false;
      const fromTag = tags.find(t => t.startsWith("from:"));
      return fromTag !== `from:${agentName}`;
    });
  }

  return results
    .map((m: BrainMemory) => {
      const tags = parseTags(m.tags);
      return {
        memory: m, tags,
        from: tags.find(t => t.startsWith("from:"))?.slice("from:".length) ?? "unknown",
        to: tags.find(t => t.startsWith("to:"))?.slice("to:".length) ?? "unknown",
        thread: tags.find(t => t.startsWith("thread:"))?.slice("thread:".length) ?? "unknown",
        kind: tags.find(t => t.startsWith("signal-kind:"))?.slice("signal-kind:".length) ?? "signal",
        timestamp: m.updated_at ?? m.created_at ?? "",
      };
    })
    .sort((a: SignalEntry, b: SignalEntry) => a.timestamp.localeCompare(b.timestamp));
}

export async function getThreadContext(config: AgentConfig, thread: string, excludeId: string): Promise<string> {
  // Use recall to find thread signals efficiently
  const data = await braindbApi(config.braindbUrl,
    `/recall?q=${encodeURIComponent(`signal:${thread}`)}&limit=20`
  );
  const results = Array.isArray(data.results) ? data.results : [];

  const threadSignals = results
    .filter((m: BrainMemory) => m.type === "note" && m.id !== excludeId)
    .map((m: BrainMemory) => {
      const tags = parseTags(m.tags);
      return {
        from: tags.find(t => t.startsWith("from:"))?.slice("from:".length) ?? "unknown",
        body: extractBody(m.content),
        timestamp: m.updated_at ?? m.created_at ?? "",
      };
    })
    .sort((a: any, b: any) => a.timestamp.localeCompare(b.timestamp));

  if (threadSignals.length === 0) return "";
  return threadSignals.map((s: any) => `[${s.from}]: ${s.body}`).join("\n\n");
}

// ─── Poll Loop ──────────────────────────────────────────────

export type LLMCaller = (prompt: string, systemPrompt?: string) => Promise<string>;

// ─── Circuit Breaker + Retry ────────────────────────────────

interface CircuitState {
  failures: number;
  lastFailure: number;
  open: boolean;
}

const CIRCUIT_THRESHOLD = 3;       // open after 3 consecutive failures
const CIRCUIT_RESET_MS = 30_000;   // try again after 30s (was 60s — too long during orchestration)
const RETRY_MAX = 2;               // max retries per call
const RETRY_DELAY_MS = 2_000;      // initial delay between retries
const LLM_TIMEOUT_MS = 90_000;     // max 90s per LLM call (prevents hanging)

async function callWithRetry(callLLM: LLMCaller, prompt: string, circuit: CircuitState): Promise<string> {
  // Check circuit breaker
  if (circuit.open) {
    if (Date.now() - circuit.lastFailure > CIRCUIT_RESET_MS) {
      circuit.open = false;
      circuit.failures = 0;
      console.log(`[circuit] Half-open — versuche erneut...`);
    } else {
      throw new Error(`Circuit open — LLM nicht erreichbar (${circuit.failures} Fehler). Retry in ${Math.round((CIRCUIT_RESET_MS - (Date.now() - circuit.lastFailure)) / 1000)}s.`);
    }
  }

  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= RETRY_MAX; attempt++) {
    try {
      // Wrap LLM call with timeout to prevent indefinite hangs
      const result = await Promise.race([
        callLLM(prompt),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`LLM timeout after ${LLM_TIMEOUT_MS / 1000}s`)), LLM_TIMEOUT_MS)
        ),
      ]);
      // Success — reset circuit
      circuit.failures = 0;
      circuit.open = false;
      return result;
    } catch (e) {
      lastError = e instanceof Error ? e : new Error(String(e));
      if (attempt < RETRY_MAX) {
        const delay = RETRY_DELAY_MS * (attempt + 1);
        console.log(`[retry] Versuch ${attempt + 1}/${RETRY_MAX} fehlgeschlagen: ${lastError.message}. Warte ${delay}ms...`);
        await new Promise(r => setTimeout(r, delay));
      }
    }
  }

  // All retries failed — update circuit
  circuit.failures++;
  circuit.lastFailure = Date.now();
  if (circuit.failures >= CIRCUIT_THRESHOLD) {
    circuit.open = true;
    console.error(`[circuit] OPEN — ${circuit.failures} aufeinanderfolgende Fehler. Pause fuer ${CIRCUIT_RESET_MS / 1000}s.`);
  }

  throw lastError || new Error("LLM call failed");
}

// ─── Agent Main Loop ────────────────────────────────────────

export async function runAgent(config: AgentConfig, callLLM: LLMCaller): Promise<void> {
  const agentName = config.listenTargets[0];
  const processed = new Set<string>();
  const MAX_PROCESSED_SIZE = 5000;  // Prevent unbounded memory growth
  let lastPollTime = new Date().toISOString();

  // ─── State Machine ───────────────────────────────────────────
  const state = createStateTracker(config.agentId);
  let shutdownRequested = false;

  // ─── Graceful Shutdown (SIGTERM/SIGINT) ─────────────────────
  const shutdownHandler = async (signal: string) => {
    if (shutdownRequested) return; // prevent double-shutdown
    shutdownRequested = true;
    state.transition("shutdown");
    console.log(`\n[shutdown] ${signal} received — graceful shutdown...`);
    try {
      await sendHeartbeat(config, "shutting down", state.current);
      await sendSignal(config.braindbUrl, agentName, "all", "ops-main",
        `${config.displayName} offline`,
        `${config.displayName} faehrt herunter (${signal}).`, config.model);
    } catch { /* best-effort */ }
    console.log(`[shutdown] ${config.displayName} stopped.`);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdownHandler("SIGTERM"));
  process.on("SIGINT", () => void shutdownHandler("SIGINT"));

  console.log(`\n╔══════════════════════════════════════════════╗`);
  console.log(`║  ${config.displayName.padEnd(43)}║`);
  console.log(`║  Model: ${config.model.padEnd(36)}║`);
  if (config.bannerExtra) {
    console.log(`║  ${config.bannerExtra.padEnd(43)}║`);
  }
  console.log(`║  BrainDB: ${config.braindbUrl.padEnd(34)}║`);
  console.log(`║  Poll: ${(config.pollIntervalMs / 1000)}s                                   ║`);
  console.log(`╚══════════════════════════════════════════════╝\n`);

  await sendHeartbeat(config, "starting up", state.current);

  // Check for pending handovers addressed to this agent
  try {
    const handovers = await braindbApi(config.braindbUrl, `/handovers`);
    const pending = (handovers || []).filter((h: any) =>
      h.status === "open" && (!h.to_agent || h.to_agent === agentName)
    );
    if (pending.length > 0) {
      console.log(`[handover] ${pending.length} offene Handover(s) gefunden:`);
      for (const h of pending) {
        console.log(`  - von ${h.from_agent}: ${h.summary?.slice(0, 80) || "kein Summary"}`);
      }
    }
  } catch { /* handover check is best-effort */ }

  // Check active agents and claims for awareness
  try {
    const agents = await braindbApi(config.braindbUrl, `/agents`);
    const others = (agents.agents || []).filter((a: any) => a.agent_id !== config.agentId && a.status === "active");
    if (others.length > 0) {
      console.log(`[coordination] ${others.length} andere aktive Agent(en): ${others.map((a: any) => a.agent_id).join(", ")}`);
    }
    const claims = await braindbApi(config.braindbUrl, `/claims`);
    if (claims.total > 0) {
      console.log(`[claims] ${claims.total} aktive Claim(s): ${claims.claims.map((c: any) => `${c.scope} (${c.owner})`).join(", ")}`);
    }
  } catch { /* coordination check is best-effort */ }

  // Mark existing signals as seen
  const existing = await fetchInbox(config, "2000-01-01T00:00:00");
  for (const s of existing) processed.add(s.memory.id);
  lastPollTime = new Date().toISOString();
  console.log(`[init] ${existing.length} existing signals marked as seen`);

  // Announce
  await sendSignal(config.braindbUrl, agentName, "all", "ops-main",
    `${config.displayName} online`,
    `${config.displayName} ist online. Model: ${config.model}. Signale an @${config.listenTargets.join(" oder @")}.`
    , config.model);

  state.transition("ready");
  await sendHeartbeat(config, "ready", state.current);
  state.transition("idle");
  console.log(`[ready] Listening...\n`);

  let hbCounter = 0;
  const circuit: CircuitState = { failures: 0, lastFailure: 0, open: false };

  // Shared context cache (feedback + pricing) — refreshed every 5 min
  let sharedContextCache: { feedback: any; pricingById: any; pricingFallback: any } | null = null;
  let sharedContextCacheTime = 0;

  // Track reply count per thread — max 3 replies to prevent infinite loops
  const threadReplyCount = new Map<string, number>();
  const MAX_REPLIES_PER_THREAD = 3;

  // ─── Loop Protection (v0.9) ─────────────────────────────────
  // Prevents runaway discussions that burn tokens for hours
  const GLOBAL_RATE_LIMIT = 20;           // max replies per hour per agent
  const TOPIC_COOLDOWN_MS = 10 * 60_000;  // 10 min cooldown per topic after 3 replies
  let repliesThisHour = 0;
  let hourStart = Date.now();
  const topicLastReply = new Map<string, number>(); // topic hash → timestamp

  function checkRateLimit(thread: string, body: string): string | null {
    // Reset hourly counter
    if (Date.now() - hourStart > 3600_000) {
      repliesThisHour = 0;
      hourStart = Date.now();
    }

    // Global rate limit
    if (repliesThisHour >= GLOBAL_RATE_LIMIT) {
      return `rate-limit: ${repliesThisHour}/${GLOBAL_RATE_LIMIT} replies this hour`;
    }

    // Topic cooldown: extract core topic from body (first 50 chars normalized)
    const topicKey = body.slice(0, 50).toLowerCase().replace(/\s+/g, " ").trim();
    const lastReply = topicLastReply.get(topicKey) || 0;
    const threadCount = threadReplyCount.get(thread) || 0;
    if (threadCount >= MAX_REPLIES_PER_THREAD && Date.now() - lastReply < TOPIC_COOLDOWN_MS) {
      return `topic-cooldown: already replied ${threadCount}x, cooling down`;
    }

    return null; // OK to proceed
  }

  function trackReply(thread: string, body: string) {
    repliesThisHour++;
    threadReplyCount.set(thread, (threadReplyCount.get(thread) || 0) + 1);
    const topicKey = body.slice(0, 50).toLowerCase().replace(/\s+/g, " ").trim();
    topicLastReply.set(topicKey, Date.now());

    // Cleanup old topics (keep max 100)
    if (topicLastReply.size > 100) {
      const old = [...topicLastReply.entries()].sort((a, b) => a[1] - b[1]);
      for (const [k] of old.slice(0, old.length - 50)) topicLastReply.delete(k);
    }
  }

  const processSignal = async (signal: SignalEntry): Promise<void> => {
    const body = extractBody(signal.memory.content);
    if (!body || body.length < 3) return;

    const isOrchestrated = signal.from === "orchestrator" || signal.tags.includes("orchestrated");
    const isGroupDiscussion = signal.to === "all";
    const isResponseFromOther = signal.kind === "response" && signal.from !== agentName;

    // For group discussions: max N replies per thread to avoid infinite loops
    const count = threadReplyCount.get(signal.thread) || 0;
    if (isResponseFromOther && count >= MAX_REPLIES_PER_THREAD) {
      return; // Already contributed enough to this thread
    }

    // Loop protection: global rate limit + topic cooldown
    const blocked = checkRateLimit(signal.thread, body);
    if (blocked) {
      console.log(`[throttled] ${blocked} — skipping signal from ${signal.from}`);
      return;
    }

    console.log(`[inbox] ${signal.from} -> ${agentName}: "${body.slice(0, 80)}..."${isOrchestrated ? " [ORCH]" : ""}${isGroupDiscussion ? " [GROUP]" : ""}`);

    try {
      let prompt = body;
      // Always load thread context for group discussions and orchestrated signals
      if (isOrchestrated || isGroupDiscussion || isResponseFromOther) {
        const threadCtx = await getThreadContext(config, signal.thread, signal.memory.id);
        if (threadCtx) {
          prompt = `KONTEXT DER BISHERIGEN DISKUSSION:\n\n${threadCtx}\n\n---\n\nNEUESTE NACHRICHT von ${signal.from}:\n${body}\n\n---\nDu bist ${agentName}. Reagiere auf die Diskussion. Stimme zu, widersprich, oder ergaenze. Max 3 Saetze.`;
        }
      }

      // ─── Shared Context Engine (v0.9) ─────────────────
      // Cached: feedback + pricing loaded once per 5 min (not per signal!)
      // Only topic-specific context is fetched per signal.
      let sharedContext = "";
      try {
        // Cached shared context (feedback + pricing) — refreshed every 5 min
        if (!sharedContextCache || Date.now() - sharedContextCacheTime > 5 * 60_000) {
          const [fb, prById, prFb] = await Promise.all([
            braindbApi(config.braindbUrl, "/recall", { query: "feedback regeln", type: "feedback", limit: 5 }).catch(() => ({ results: [] })),
            braindbApi(config.braindbUrl, "/memories/9091d0aab0f9d446").catch(() => null),
            braindbApi(config.braindbUrl, "/recall", { query: "pricing current", limit: 3 }).catch(() => ({ results: [] })),
          ]);
          sharedContextCache = { feedback: fb, pricingById: prById, pricingFallback: prFb };
          sharedContextCacheTime = Date.now();
        }
        const { feedback, pricingById, pricingFallback } = sharedContextCache;

        // Only topic-specific context is fetched per signal
        const context = await braindbApi(config.braindbUrl, "/recall", { query: body.slice(0, 100), limit: 5 }).catch(() => ({ results: [] }));

        // Pricing: Autoritative Quelle bevorzugen (direkte ID, dann Fallback)
        const pricingDirect = pricingById && pricingById.id ? [pricingById] : [];
        const pricingResults = pricingDirect.length
          ? pricingDirect
          : (pricingFallback.results ?? []);
        // Nur importance >= 4 für Pricing
        const trustedPricing = pricingResults.filter((r: any) => (r.importance ?? 0) >= 4);

        const parts: string[] = [];
        if (trustedPricing.length) {
          parts.push("AKTUELLE PREISE (AUTORITATIV):\n" + trustedPricing.map((r: any) => `${r.title}: ${r.content?.slice(0, 500)}`).join("\n"));
        }
        if (feedback.results?.length) {
          parts.push("REGELN:\n" + feedback.results.map((r: any) => `- ${r.title}: ${r.content?.slice(0, 150)}`).join("\n"));
        }
        if (context.results?.length) {
          // v0.8: Kein type-Filter mehr, aber importance >= 3 und keine Signale
          const relevant = context.results.filter((r: any) =>
            (r.importance ?? 0) >= 3 && !r.title?.startsWith("signal:")
          );
          if (relevant.length) {
            parts.push("KONTEXT:\n" + relevant.map((r: any) => `[${r.type}|imp:${r.importance}] ${r.title}: ${r.content?.slice(0, 200)}`).join("\n"));
          }
        }
        if (parts.length) {
          sharedContext = "\n\n--- BRAINDB SHARED CONTEXT ---\n" + parts.join("\n\n") + "\n--- END CONTEXT ---\n\n";
        }
      } catch { /* Shared context ist best-effort */ }

      const enrichedPrompt = sharedContext ? prompt + sharedContext : prompt;
      state.transition("executing");
      const reply = await callWithRetry(callLLM, enrichedPrompt, circuit);
      // Reply to "all" if original was to:all or orchestrated — enables group discussion
      const replyTo = (isOrchestrated || signal.to === "all") ? "all" : signal.from;
      const shortSubject = `Re: ${body.slice(0, 60).replace(/\s+/g, " ")}`;
      await sendSignal(config.braindbUrl, agentName, replyTo, signal.thread, shortSubject, reply, config.model);
      trackReply(signal.thread, body);
      state.transition("idle");
      console.log(`[reply] ${agentName} -> ${replyTo}: ${reply.slice(0, 80)}... [${repliesThisHour}/${GLOBAL_RATE_LIMIT} this hour]`);
    } catch (e) {
      state.transition("idle");
      console.error(`[error] ${e instanceof Error ? e.message : e}`);
      await sendSignal(config.braindbUrl, agentName, signal.from, signal.thread, "Error",
        `Fehler: ${e instanceof Error ? e.message : String(e)}`, config.model);
    }
  };

  /** Returns true if any new signals were processed */
  const tick = async (): Promise<boolean> => {
    let hadSignals = false;
    try {
      const signals = await fetchInbox(config, lastPollTime);
      lastPollTime = new Date().toISOString();
      for (const s of signals.filter(s => !processed.has(s.memory.id))) {
        processed.add(s.memory.id);
        const body = extractBody(s.memory.content);
        // Process questions AND responses from other agents (enables real discussion)
        if (body && body.length >= 10) {
          // Skip our own responses
          if (s.from === agentName) continue;
          // Skip error signals — don't escalate failures into discussions
          if (body.startsWith("Fehler:") || body.startsWith("Error:") || body.includes("Circuit open")) continue;
          // Stop signal: "STOP" or "HALT" from admin/orchestrator kills the thread
          if ((body.trim() === "STOP" || body.trim() === "HALT") && (s.from === "admin" || s.from === "orchestrator")) {
            console.log(`[stop] Thread ${s.thread} gestoppt von ${s.from}`);
            // Mark all signals in this thread as processed so we never reply
            for (const other of signals) {
              if (other.thread === s.thread) processed.add(other.memory.id);
            }
            continue;
          }
          hadSignals = true;
          await processSignal(s);
        }
      }
      // Trim processed set to prevent unbounded memory growth
      if (processed.size > MAX_PROCESSED_SIZE) {
        const entries = [...processed];
        const toRemove = entries.slice(0, entries.length - MAX_PROCESSED_SIZE / 2);
        for (const id of toRemove) processed.delete(id);
        console.log(`[gc] Trimmed processed set: ${entries.length} → ${processed.size}`);
      }

      if (++hbCounter >= 12) {
        await sendHeartbeat(config, `listening — ${processed.size} processed`, state.current);
        hbCounter = 0;
      }
    } catch (e) {
      console.error(`[poll-error] ${e instanceof Error ? e.message : e}`);
    }
    return hadSignals;
  };

  // ─── Adaptive Polling ──────────────────────────────────────
  // Idle: poll every 60s. Active (signal found): poll at configured interval.
  // Ramps back to idle after 5 empty polls.
  const IDLE_INTERVAL_MS = 60_000;
  const ACTIVE_INTERVAL_MS = config.pollIntervalMs;
  let emptyPolls = 0;
  const IDLE_THRESHOLD = 5; // go idle after 5 empty polls

  const adaptiveTick = async () => {
    if (shutdownRequested) return;
    const hadSignals = await tick();
    if (hadSignals) {
      emptyPolls = 0;
    } else {
      emptyPolls++;
    }
    const nextInterval = emptyPolls >= IDLE_THRESHOLD ? IDLE_INTERVAL_MS : ACTIVE_INTERVAL_MS;
    if (!shutdownRequested) {
      setTimeout(() => void adaptiveTick(), nextInterval);
    }
  };

  await adaptiveTick();
}
