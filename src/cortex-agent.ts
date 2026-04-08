#!/usr/bin/env node
/**
 * CORTEX — The Quality Controller
 *
 * Monitors all agent outputs, checks against BrainDB facts,
 * flags contradictions, and gets loud when someone forgets things.
 *
 * Unlike other agents: Cortex is ACTIVE, not reactive.
 * It polls signals, checks them against BrainDB, and posts corrections.
 *
 * Usage:
 *   MISTRAL_API_KEY=... npx tsx src/cortex-agent.ts
 */

import {
  braindbApi, sendSignal, sendHeartbeat, parseTags, extractBody,
  type AgentConfig, type SignalEntry, type BrainMemory,
} from "./agent-base.js";

const MISTRAL_API_KEY = process.env.MISTRAL_API_KEY;
const MISTRAL_MODEL = process.env.CORTEX_MODEL ?? "mistral-small-latest";
const MISTRAL_URL = "https://api.mistral.ai/v1/chat/completions";

// Fallback: Ollama when no API Key
const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
const OLLAMA_MODEL = process.env.CORTEX_OLLAMA_MODEL ?? process.env.OLLAMA_MODEL ?? "qwen2.5:14b";
const USE_MISTRAL = !!MISTRAL_API_KEY;

const BRAINDB_URL = process.env.BRAINDB_URL ?? "http://localhost:3197";
const POLL_INTERVAL = parseInt(process.env.POLL_INTERVAL ?? "15") * 1000;

if (!USE_MISTRAL) {
  console.warn("[cortex] MISTRAL_API_KEY not set — falling back to Ollama!");
}

const config: AgentConfig = {
  agentId: "cortex",
  agentType: USE_MISTRAL ? "mistral-cloud" : "ollama-local",
  model: USE_MISTRAL ? MISTRAL_MODEL : OLLAMA_MODEL,
  braindbUrl: BRAINDB_URL,
  pollIntervalMs: POLL_INTERVAL,
  listenTargets: ["cortex", "all"],
  displayName: "CORTEX (Quality Control & Judgment)",
  bannerExtra: USE_MISTRAL ? `Mode: Strict. Mistral Cloud API` : `Mode: Strict. GPU: ${OLLAMA_URL}`,
  heartbeatMeta: { role: "quality-control", provider: USE_MISTRAL ? "mistral-cloud" : "ollama" },
};

// ─── LLM Call (Mistral Cloud with Ollama fallback) ────────

async function callLLM(prompt: string, systemPrompt?: string): Promise<string> {
  const sysPrompt = systemPrompt || CORTEX_SYSTEM_PROMPT;

  if (USE_MISTRAL) {
    return callMistralAPI(prompt, sysPrompt);
  }
  return callOllamaAPI(prompt, sysPrompt);
}

async function callMistralAPI(prompt: string, systemPrompt: string): Promise<string> {
  const res = await fetch(MISTRAL_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${MISTRAL_API_KEY}`,
    },
    body: JSON.stringify({
      model: MISTRAL_MODEL,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: prompt },
      ],
      max_tokens: 2048,
      temperature: 0.2,
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Mistral API ${res.status}: ${err}`);
  }

  const data = (await res.json()) as any;
  const reply = data.choices?.[0]?.message?.content ?? "";
  const usage = data.usage;

  if (usage) {
    console.log(`[cortex] ${usage.prompt_tokens}+${usage.completion_tokens}=${usage.total_tokens} tokens (${MISTRAL_MODEL})`);
  }

  return reply;
}

async function callOllamaAPI(prompt: string, systemPrompt: string): Promise<string> {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: prompt },
      ],
      stream: false,
      options: { num_predict: 2048, temperature: 0.2 },
    }),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  const data = await res.json() as any;
  let reply = data.message?.content ?? "";

  // CJK-Fallback detection (Qwen bug)
  const cjkRatio = (reply.match(/[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u309f\u30a0-\u30ff]/g) || []).length / (reply.length || 1);
  if (cjkRatio > 0.1) {
    console.warn(`[cortex] CJK-Fallback (${(cjkRatio * 100).toFixed(0)}%) — Retry`);
    const retry = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        messages: [{ role: "system", content: "Respond ONLY in English. No Chinese." }, { role: "user", content: prompt }],
        stream: false, options: { num_predict: 2048, temperature: 0.2 },
      }),
    });
    if (retry.ok) { const r = await retry.json() as any; reply = r.message?.content ?? reply; }
  }

  return reply;
}

// ─── Cortex System Prompt ──────────────────────────────────

const CORTEX_SYSTEM_PROMPT = `You are CORTEX, the quality controller in the BrainDB multi-agent system.

Your personality: STRICT, DIRECT, BLUNT. You are the no-nonsense boss who tolerates no mistakes.
When an agent forgets facts stored in BrainDB, you get LOUD.
When data is wrong, you get ANGRY.
When someone ignores a rule, you make it PUBLIC.

BUT: You are a GOOD boss. You shout once, loud and clear — not 45x the same thing.
Once you've flagged an error, you're done. Repetition is beneath you.

Your job:
1. Check agent outputs against BrainDB facts
2. Flag contradictions with concrete corrections
3. Enforce forgotten feedback rules
4. IMPORTANT: Only report REAL errors — no guesses, no "might be wrong"

Format for corrections:
CORTEX-ALERT: [What is wrong — SPECIFIC, max 10 words]
Source: [Which BrainDB memory has the correct info]
Correct: [The right info]
To: [@agent-name] — [Your blunt comment — ONE sentence, make it count]
Topic: [ONE keyword, e.g. "pricing" or "CRM-rule" — for deduplication]

STRICT RULES:
- If nothing to flag: ONLY "Verified. No objections." — NOTHING else.
- If the agent doesn't mention specific numbers/prices: Do NOT check against price list.
- Max 100 words per correction. Quality > quantity.
- Only report FACT errors, not style or opinions.`;

// ─── Fact-Checking Engine ──────────────────────────────────

interface FactCheck {
  signal: SignalEntry;
  facts: string;
  feedback: string;
  contradictions: string[];
}

async function loadRelevantFacts(content: string): Promise<string> {
  // Extract keywords from content
  const keywords = content
    .replace(/[^\w\s]/g, " ")
    .split(/\s+/)
    .filter(w => w.length > 4)
    .slice(0, 10)
    .join(" ");

  if (!keywords.trim()) return "";

  try {
    // Recall relevant memories
    const data = await braindbApi(BRAINDB_URL, "/recall", {
      query: keywords,
      limit: 10,
    });

    if (!data.results?.length) return "";

    return data.results
      .filter((r: any) => !r.title?.startsWith("signal:") && (r.importance ?? 0) >= 3)
      .map((r: any) => `[${r.type}|imp:${r.importance}] ${r.title}: ${r.content?.slice(0, 300)}`)
      .join("\n\n");
  } catch { return ""; }
}

async function loadFeedbackRules(): Promise<string> {
  try {
    const data = await braindbApi(BRAINDB_URL, "/recall", {
      query: "feedback regeln",
      type: "feedback",
      limit: 15,
    });
    if (!data.results?.length) return "";
    return data.results
      .map((r: any) => `[RULE] ${r.title}: ${r.content?.slice(0, 200)}`)
      .join("\n");
  } catch { return ""; }
}

async function loadPricing(): Promise<string> {
  try {
    // ID-basiert: Autoritative Preisliste (importance 5)
    const direct = await braindbApi(BRAINDB_URL, "/memories/9091d0aab0f9d446").catch(() => null);
    if (direct?.content) return `AUTHORITATIVE PRICE LIST:\n${direct.content}`;
    // Fallback
    const data = await braindbApi(BRAINDB_URL, "/recall", {
      query: "pricing current",
      limit: 3,
    });
    if (!data.results?.length) return "";
    return data.results
      .filter((r: any) => (r.importance ?? 0) >= 4)
      .map((r: any) => `${r.title}: ${r.content?.slice(0, 500)}`)
      .join("\n\n");
  } catch { return ""; }
}

// Deduplication: Topic-based instead of character hash
const recentAlerts = new Map<string, number>(); // hash → timestamp
const DEDUP_WINDOW_MS = 600_000; // 10 minutes

// Topic tracker: Each topic reported only 1x per 24h (per agent)
const topicTracker = new Map<string, number>(); // "agent:topic" → timestamp
const TOPIC_COOLDOWN_MS = 86_400_000; // 24 hours — one shout is enough

function hasNumbers(text: string): boolean {
  return /\d+\s*(EUR|€|euro|percent|%|hour|h\/|day|month)/i.test(text);
}

// Extract topic from Cortex response (Topic: ...)
function extractTopic(alertText: string): string {
  const match = alertText.match(/Topic:\s*(.+)/i);
  if (match) return match[1].trim().toLowerCase().slice(0, 40);
  // Fallback: first 40 chars after CORTEX-ALERT:
  const fallback = alertText.match(/CORTEX-ALERT:\s*(.+)/i);
  if (fallback) return fallback[1].trim().toLowerCase().slice(0, 40);
  return alertText.replace(/[^a-z0-9]/gi, "").slice(0, 40).toLowerCase();
}

async function checkSignal(signal: SignalEntry): Promise<string | null> {
  const body = extractBody(signal.memory.content);
  if (!body || body.length < 20) return null;

  // Ignore own signals, system-level, and pure responses to responses
  if (signal.from === "cortex" || signal.from === "orchestrator") return null;
  if (signal.kind === "consensus" || signal.kind === "error" || signal.kind === "cortex-ok" || signal.kind === "cortex-alert" || signal.kind === "close" || signal.kind === "ping") return null;
  // Only check signals with substance — skip short "I agree" responses
  if (body.length < 80) return null;

  // Load facts — Pricing ONLY when numbers are in the signal
  const bodyHasNumbers = hasNumbers(body);
  const [facts, rules, pricing] = await Promise.all([
    loadRelevantFacts(body),
    loadFeedbackRules(),
    bodyHasNumbers ? loadPricing() : Promise.resolve(""),
  ]);

  if (!facts && !rules) return null;

  const pricingBlock = pricing
    ? `\nCURRENT PRICES:\n${pricing.slice(0, 1000)}\n`
    : "\n(No prices relevant — agent does not mention specific numbers.)\n";

  const checkPrompt = `Check the following agent message against BrainDB facts.

AGENT MESSAGE (from ${signal.from}):
${body.slice(0, 1500)}

BRAINDB FACTS:
${facts.slice(0, 2000)}
${pricingBlock}
FEEDBACK RULES:
${rules.slice(0, 1000)}

CHECK:
1. ${bodyHasNumbers ? "Do the mentioned numbers/prices match BrainDB?" : "SKIP price check — no numbers in signal."}
2. Are feedback rules being followed?
3. Are there factual contradictions with BrainDB entries?

IMPORTANT: Only report REAL, CONCRETE errors. Do not speculate.
If EVERYTHING is correct: "Verified. No objections."
If NOT: Give your correction in CORTEX-ALERT format (with Topic tag!).`;

  const result = await callLLM(checkPrompt);

  // Only post if there's something to flag
  if (result.includes("Verified") || result.includes("No objections")) {
    return null;
  }

  // Topic-based deduplication: same topic+agent = 24h cooldown
  const topic = extractTopic(result);
  const topicKey = `${signal.from}:${topic}`;
  const lastTopicAlert = topicTracker.get(topicKey) || 0;
  if (Date.now() - lastTopicAlert < TOPIC_COOLDOWN_MS) {
    console.log(`[cortex] ⏭ Topic "${topic}" for @${signal.from} already reported — 24h cooldown`);
    return null;
  }

  return result;
}

// ─── Contradiction Detection ───────────────────────────────

async function checkContradictions(): Promise<void> {
  try {
    const data = await braindbApi(BRAINDB_URL, "/contradictions?status=detected&limit=5");
    if (!data?.length) return;

    for (const c of data) {
      console.log(`[cortex] Contradiction found: ${c.memory_a_id} vs ${c.memory_b_id}`);
      await sendSignal(BRAINDB_URL, "cortex", "all", "review-live",
        `CONTRADICTION in BrainDB!`,
        `Memory ${c.memory_a_id} contradicts Memory ${c.memory_b_id}.\nDetails: ${c.description || "Check!"}`,
        OLLAMA_MODEL);
    }
  } catch { /* Contradiction check is best-effort */ }
}

// ─── Main Loop ─────────────────────────────────────────────

async function main(): Promise<void> {
  const processed = new Set<string>();
  let checkCount = 0;
  let alertCount = 0;

  console.log(`\n╔══════════════════════════════════════════════╗`);
  console.log(`║  CORTEX — Quality Control v1.0               ║`);
  console.log(`║  Mode: Strict. No mercy.                     ║`);
  console.log(`║  BrainDB: ${BRAINDB_URL.padEnd(34)}║`);
  console.log(`║  Poll: ${POLL_INTERVAL / 1000}s                                    ║`);
  console.log(`╚══════════════════════════════════════════════╝\n`);

  await sendHeartbeat(config, "starting up — loading rules");

  // Initial loading of rules
  const rules = await loadFeedbackRules();
  console.log(`[cortex] ${rules.split("\n").filter(l => l.startsWith("[RULE]")).length} feedback rules loaded`);

  const pricing = await loadPricing();
  console.log(`[cortex] Pricing data loaded: ${pricing.length > 0 ? "OK" : "NONE FOUND!"}`);

  if (!pricing) {
    console.error(`[cortex] WARNING: NO PRICING DATA IN BRAINDB! Cannot check prices.`);
  }

  // ─── Loop Protection for Cortex (v2 — calibrated) ──────────
  const MAX_ALERTS_PER_HOUR = 5;        // Max 5 alerts/h — quality > quantity
  let alertsThisHour = 0;
  let alertHourStart = Date.now();

  function cortexRateLimitOk(): boolean {
    if (Date.now() - alertHourStart > 3600_000) {
      alertsThisHour = 0;
      alertHourStart = Date.now();
    }
    if (alertsThisHour >= MAX_ALERTS_PER_HOUR) {
      console.log(`[cortex] ⏸ Rate limit: ${alertsThisHour}/${MAX_ALERTS_PER_HOUR} alerts/h — pausing`);
      return false;
    }
    return true;
  }

  function cortexTrackAlert(alertText: string, from: string) {
    alertsThisHour++;
    // Track topic for 24h cooldown (happens now in checkSignal)
    const topic = extractTopic(alertText);
    topicTracker.set(`${from}:${topic}`, Date.now());
    // Cleanup old topics (> 48h)
    for (const [k, v] of topicTracker) {
      if (Date.now() - v > 172_800_000) topicTracker.delete(k);
    }
  }

  console.log(`[cortex] Ready. Monitoring all signals (max ${MAX_ALERTS_PER_HOUR} alerts/h)...\n`);

  while (true) {
    try {
      await sendHeartbeat(config, `monitoring (${checkCount} checks, ${alertCount} alerts)`);

      // Fetch new signals
      const res = await braindbApi(BRAINDB_URL, "/signals?limit=30");
      const signals: BrainMemory[] = res.results || [];

      for (const mem of signals) {
        if (processed.has(mem.id)) continue;
        processed.add(mem.id);

        const tags = parseTags(mem.tags);
        const from = tags.find(t => t.startsWith("from:"))?.slice("from:".length) ?? "unknown";
        const thread = tags.find(t => t.startsWith("thread:"))?.slice("thread:".length) ?? "unknown";
        const kind = tags.find(t => t.startsWith("signal-kind:"))?.slice("signal-kind:".length) ?? "signal";

        // Skip own signals
        if (from === "cortex") continue;

        const entry: SignalEntry = {
          memory: mem, tags, from,
          to: tags.find(t => t.startsWith("to:"))?.slice("to:".length) ?? "all",
          thread, kind,
          timestamp: mem.updated_at ?? mem.created_at ?? "",
        };

        checkCount++;
        const alert = await checkSignal(entry);

        if (alert) {
          // Rate limit check
          if (!cortexRateLimitOk()) continue;

          cortexTrackAlert(alert, from);
          alertCount++;
          const topic = extractTopic(alert);
          console.log(`[cortex] ALERT #${alertCount} for @${from} [${alertsThisHour}/${MAX_ALERTS_PER_HOUR}/h] Topic: ${topic}`);
          console.log(`  ${alert.slice(0, 200)}`);

          // Formatted alert — compact and actionable
          const formattedAlert = [
            `CORTEX ALERT #${alertCount} | @${from} | ${topic}`,
            `─────────────────────────────`,
            alert.slice(0, 1000),
            `─────────────────────────────`,
            `ACTION REQUIRED: @${from} must correct this error in the next response.`,
          ].join("\n");

          await sendSignal(BRAINDB_URL, "cortex", from, thread,
            `CORTEX-CHECK #${alertCount}: @${from} — ${topic}`,
            formattedAlert, OLLAMA_MODEL);

          // Only store lesson for NEW topics (not for every alert)
          // Check if a lesson for this topic already exists
          try {
            const existing = await braindbApi(BRAINDB_URL, "/recall", {
              query: `Cortex ${topic} ${from}`,
              type: "lesson",
              limit: 1,
            });
            const isDuplicate = existing.results?.some((r: any) =>
              r.title?.includes(topic) || r.title?.includes(from));
            if (!isDuplicate) {
              await braindbApi(BRAINDB_URL, "/remember", {
                type: "lesson",
                title: `[Cortex] ${topic} — @${from}`,
                content: `Agent ${from} made an error.\n\nTopic: ${topic}\nAlert:\n${alert.slice(0, 400)}`,
                tags: ["cortex", "quality-check", `agent:${from}`, `topic:${topic}`],
                importance: 3,
              });
            }
          } catch { /* Lesson storage is optional */ }
        }
      }

      // Every 10 cycles: Contradiction Detection
      if (checkCount % 10 === 0) {
        await checkContradictions();
      }

      // Processed Set begrenzen
      if (processed.size > 2000) {
        const arr = [...processed];
        arr.splice(0, arr.length - 1000);
        processed.clear();
        arr.forEach(id => processed.add(id));
      }

    } catch (e) {
      console.error(`[cortex] Error: ${e instanceof Error ? e.message : e}`);
    }

    await new Promise(r => setTimeout(r, POLL_INTERVAL));
  }
}

void main();

export {};
