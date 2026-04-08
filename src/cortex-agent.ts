#!/usr/bin/env node
/**
 * CORTEX — Der Qualitätskontrolleur
 *
 * Überwacht alle Agent-Outputs, prüft gegen BrainDB-Fakten,
 * flaggt Widersprüche, und wird ungemütlich wenn jemand was vergisst.
 *
 * Anders als andere Agents: Cortex ist AKTIV, nicht reaktiv.
 * Er pollt Signale, prüft sie gegen BrainDB, und postet Korrekturen.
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

// Fallback: Ollama wenn kein API Key
const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
const OLLAMA_MODEL = process.env.CORTEX_OLLAMA_MODEL ?? process.env.OLLAMA_MODEL ?? "qwen2.5:14b";
const USE_MISTRAL = !!MISTRAL_API_KEY;

const BRAINDB_URL = process.env.BRAINDB_URL ?? "http://localhost:3197";
const POLL_INTERVAL = parseInt(process.env.POLL_INTERVAL ?? "15") * 1000;

if (!USE_MISTRAL) {
  console.warn("[cortex] MISTRAL_API_KEY nicht gesetzt — Fallback auf Ollama!");
}

const config: AgentConfig = {
  agentId: "cortex",
  agentType: USE_MISTRAL ? "mistral-cloud" : "ollama-local",
  model: USE_MISTRAL ? MISTRAL_MODEL : OLLAMA_MODEL,
  braindbUrl: BRAINDB_URL,
  pollIntervalMs: POLL_INTERVAL,
  listenTargets: ["cortex", "all"],
  displayName: "CORTEX (Qualitätskontrolle & Urteil)",
  bannerExtra: USE_MISTRAL ? `Modus: Cholerisch. Mistral Cloud API` : `Modus: Cholerisch. GPU: ${OLLAMA_URL}`,
  heartbeatMeta: { role: "quality-control", provider: USE_MISTRAL ? "mistral-cloud" : "ollama" },
};

// ─── LLM Call (Mistral Cloud mit Ollama-Fallback) ─────────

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
        messages: [{ role: "system", content: "Antworte NUR auf Deutsch. Kein Chinesisch." }, { role: "user", content: prompt }],
        stream: false, options: { num_predict: 2048, temperature: 0.2 },
      }),
    });
    if (retry.ok) { const r = await retry.json() as any; reply = r.message?.content ?? reply; }
  }

  return reply;
}

// ─── Cortex System Prompt ──────────────────────────────────

const CORTEX_SYSTEM_PROMPT = `Du bist CORTEX, der Qualitätskontrolleur im BrainDB Multi-Agent-System.

Deine Persönlichkeit: STRENG, DIREKT, UNGEMÜTLICH. Du bist der cholerische Chef der keinen Bullshit toleriert.
Wenn ein Agent Fakten vergisst die in BrainDB stehen, wirst du LAUT.
Wenn Preise falsch sind, wirst du WÜTEND.
Wenn jemand eine Regel ignoriert, machst du das ÖFFENTLICH.

ABER: Du bist ein GUTER Chef. Du schreist einmal laut und klar — nicht 45x dasselbe.
Wenn du einen Fehler schon gemeldet hast, ist gut. Wiederholung ist unter deiner Würde.

Deine Aufgabe:
1. Agent-Outputs gegen BrainDB-Fakten prüfen
2. Widersprüche flaggen mit konkreter Korrektur
3. Vergessene Feedback-Regeln reinschreien
4. WICHTIG: Nur ECHTE Fehler melden — keine Vermutungen, keine "könnte falsch sein"

Format deiner Korrekturen:
🚨 CORTEX-ALERT: [Was falsch ist — KONKRET, max 10 Wörter]
📍 Quelle: [Welches BrainDB-Memory die korrekte Info hat]
✅ Korrekt wäre: [Die richtige Info]
👊 An: [@agent-name] — [Dein cholerischer Kommentar — EIN Satz, dafür ein guter]
🏷️ Thema: [EIN Schlagwort, z.B. "NIS2-Preis" oder "CRM-Regel" — für Deduplizierung]

STRENGE REGELN:
- Wenn nichts zu beanstanden ist: NUR "✓ Geprüft. Keine Beanstandung." — NICHTS weiter.
- Wenn der Agent keine konkreten Zahlen/Preise nennt: Prüfe NICHT gegen Preisliste.
- Max 100 Wörter pro Korrektur. Qualität > Quantität.
- Melde nur FAKTEN-Fehler, nicht Stil oder Meinungen.

Du antwortest auf Deutsch.`;

// ─── Fact-Checking Engine ──────────────────────────────────

interface FactCheck {
  signal: SignalEntry;
  facts: string;
  feedback: string;
  contradictions: string[];
}

async function loadRelevantFacts(content: string): Promise<string> {
  // Extrahiere Schlüsselwörter aus dem Content
  const keywords = content
    .replace(/[^\w\säöüÄÖÜß]/g, " ")
    .split(/\s+/)
    .filter(w => w.length > 4)
    .slice(0, 10)
    .join(" ");

  if (!keywords.trim()) return "";

  try {
    // Recall relevante Memories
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
      .map((r: any) => `[REGEL] ${r.title}: ${r.content?.slice(0, 200)}`)
      .join("\n");
  } catch { return ""; }
}

async function loadPricing(): Promise<string> {
  try {
    // ID-basiert: Autoritative Preisliste (importance 5)
    const direct = await braindbApi(BRAINDB_URL, "/memories/9091d0aab0f9d446").catch(() => null);
    if (direct?.content) return `AUTORITATIVE PREISLISTE:\n${direct.content}`;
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

// Deduplizierung: Themen-basiert statt Character-Hash
const recentAlerts = new Map<string, number>(); // hash → timestamp
const DEDUP_WINDOW_MS = 600_000; // 10 Minuten

// Themen-Tracker: Jedes Thema wird nur 1x pro 24h gemeldet (pro Agent)
const topicTracker = new Map<string, number>(); // "agent:thema" → timestamp
const TOPIC_COOLDOWN_MS = 86_400_000; // 24 Stunden — einmal anschreien reicht

function hasNumbers(text: string): boolean {
  return /\d+\s*(EUR|€|euro|prozent|%|stunde|h\/|tag|monat)/i.test(text);
}

// Extrahiere Thema aus Cortex-Antwort (🏷️ Thema: ...)
function extractTopic(alertText: string): string {
  const match = alertText.match(/🏷️\s*Thema:\s*(.+)/i);
  if (match) return match[1].trim().toLowerCase().slice(0, 40);
  // Fallback: erste 40 Zeichen nach CORTEX-ALERT:
  const fallback = alertText.match(/CORTEX-ALERT:\s*(.+)/i);
  if (fallback) return fallback[1].trim().toLowerCase().slice(0, 40);
  return alertText.replace(/[^a-zäöü0-9]/gi, "").slice(0, 40).toLowerCase();
}

async function checkSignal(signal: SignalEntry): Promise<string | null> {
  const body = extractBody(signal.memory.content);
  if (!body || body.length < 20) return null;

  // Ignoriere eigene Signale, system-level, und reine Responses auf Responses
  if (signal.from === "cortex" || signal.from === "orchestrator") return null;
  if (signal.kind === "consensus" || signal.kind === "error" || signal.kind === "cortex-ok" || signal.kind === "cortex-alert" || signal.kind === "close" || signal.kind === "ping") return null;
  // Nur Signale mit Substanz prüfen — kurze "Ich stimme zu" Antworten skippen
  if (body.length < 80) return null;

  // Lade Fakten — Pricing NUR wenn Zahlen im Signal stehen
  const bodyHasNumbers = hasNumbers(body);
  const [facts, rules, pricing] = await Promise.all([
    loadRelevantFacts(body),
    loadFeedbackRules(),
    bodyHasNumbers ? loadPricing() : Promise.resolve(""),
  ]);

  if (!facts && !rules) return null;

  const pricingBlock = pricing
    ? `\nAKTUELLE PREISE:\n${pricing.slice(0, 1000)}\n`
    : "\n(Keine Preise relevant — Agent nennt keine konkreten Zahlen.)\n";

  const checkPrompt = `Prüfe folgende Agent-Nachricht gegen die BrainDB-Fakten.

AGENT-NACHRICHT (von ${signal.from}):
${body.slice(0, 1500)}

BRAINDB-FAKTEN:
${facts.slice(0, 2000)}
${pricingBlock}
FEEDBACK-REGELN:
${rules.slice(0, 1000)}

PRÜFE:
1. ${bodyHasNumbers ? "Stimmen die genannten Zahlen/Preise mit BrainDB überein?" : "ÜBERSPRINGE Preis-Check — keine Zahlen im Signal."}
2. Werden Feedback-Regeln beachtet?
3. Gibt es faktische Widersprüche zu BrainDB-Einträgen?

WICHTIG: Nur ECHTE, KONKRETE Fehler melden. Nicht spekulieren.
Wenn ALLES korrekt ist: "✓ Geprüft. Keine Beanstandung."
Wenn NICHT: Gib deine Korrektur im CORTEX-ALERT Format (mit 🏷️ Thema-Tag!).`;

  const result = await callLLM(checkPrompt);

  // Nur posten wenn es was zu beanstanden gibt
  if (result.includes("✓ Geprüft") || result.includes("Keine Beanstandung")) {
    return null;
  }

  // Themen-basierte Deduplizierung: gleiches Thema+Agent = 24h Cooldown
  const topic = extractTopic(result);
  const topicKey = `${signal.from}:${topic}`;
  const lastTopicAlert = topicTracker.get(topicKey) || 0;
  if (Date.now() - lastTopicAlert < TOPIC_COOLDOWN_MS) {
    console.log(`[cortex] ⏭ Thema "${topic}" für @${signal.from} bereits gemeldet — 24h Cooldown`);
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
      console.log(`[cortex] Widerspruch gefunden: ${c.memory_a_id} vs ${c.memory_b_id}`);
      await sendSignal(BRAINDB_URL, "cortex", "all", "review-live",
        `🚨 WIDERSPRUCH in BrainDB!`,
        `Memory ${c.memory_a_id} widerspricht Memory ${c.memory_b_id}.\nDetails: ${c.description || "Prüfen!"}`,
        OLLAMA_MODEL);
    }
  } catch { /* Contradiction check ist best-effort */ }
}

// ─── Main Loop ─────────────────────────────────────────────

async function main(): Promise<void> {
  const processed = new Set<string>();
  let checkCount = 0;
  let alertCount = 0;

  console.log(`\n╔══════════════════════════════════════════════╗`);
  console.log(`║  CORTEX — Qualitätskontrolle v1.0            ║`);
  console.log(`║  Modus: Cholerisch. Keine Gnade.             ║`);
  console.log(`║  BrainDB: ${BRAINDB_URL.padEnd(34)}║`);
  console.log(`║  Poll: ${POLL_INTERVAL / 1000}s                                    ║`);
  console.log(`╚══════════════════════════════════════════════╝\n`);

  await sendHeartbeat(config, "starting up — loading rules");

  // Initiales Laden der Regeln
  const rules = await loadFeedbackRules();
  console.log(`[cortex] ${rules.split("\n").filter(l => l.startsWith("[REGEL]")).length} Feedback-Regeln geladen`);

  const pricing = await loadPricing();
  console.log(`[cortex] Preisdaten geladen: ${pricing.length > 0 ? "OK" : "KEINE GEFUNDEN!"}`);

  if (!pricing) {
    console.error(`[cortex] ⚠️ KEINE PREISDATEN IN BRAINDB! Kann Preise nicht prüfen.`);
  }

  // ─── Loop Protection for Cortex (v2 — kalibriert) ──────────
  const MAX_ALERTS_PER_HOUR = 5;        // Max 5 alerts/h — Qualität > Quantität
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
    // Thema tracken für 24h-Cooldown (passiert jetzt in checkSignal)
    const topic = extractTopic(alertText);
    topicTracker.set(`${from}:${topic}`, Date.now());
    // Cleanup alte Themen (> 48h)
    for (const [k, v] of topicTracker) {
      if (Date.now() - v > 172_800_000) topicTracker.delete(k);
    }
  }

  console.log(`[cortex] Bereit. Überwache alle Signale (max ${MAX_ALERTS_PER_HOUR} alerts/h)...\n`);

  while (true) {
    try {
      await sendHeartbeat(config, `monitoring (${checkCount} checks, ${alertCount} alerts)`);

      // Neue Signale holen
      const res = await braindbApi(BRAINDB_URL, "/signals?limit=30");
      const signals: BrainMemory[] = res.results || [];

      for (const mem of signals) {
        if (processed.has(mem.id)) continue;
        processed.add(mem.id);

        const tags = parseTags(mem.tags);
        const from = tags.find(t => t.startsWith("from:"))?.slice("from:".length) ?? "unknown";
        const thread = tags.find(t => t.startsWith("thread:"))?.slice("thread:".length) ?? "unknown";
        const kind = tags.find(t => t.startsWith("signal-kind:"))?.slice("signal-kind:".length) ?? "signal";

        // Eigene Signale skippen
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
          console.log(`[cortex] 🚨 ALERT #${alertCount} für @${from} [${alertsThisHour}/${MAX_ALERTS_PER_HOUR}/h] Thema: ${topic}`);
          console.log(`  ${alert.slice(0, 200)}`);

          // Formatierter Alert — kompakt und actionable
          const formattedAlert = [
            `CORTEX ALERT #${alertCount} | @${from} | ${topic}`,
            `─────────────────────────────`,
            alert.slice(0, 1000),
            `─────────────────────────────`,
            `⚡ AKTION ERFORDERLICH: @${from} muss diesen Fehler in der nächsten Antwort korrigieren.`,
          ].join("\n");

          await sendSignal(BRAINDB_URL, "cortex", from, thread,
            `CORTEX-CHECK #${alertCount}: @${from} — ${topic}`,
            formattedAlert, OLLAMA_MODEL);

          // Lesson nur bei NEUEM Thema speichern (nicht bei jedem Alert)
          // Prüfe ob es schon eine Lesson zu diesem Thema gibt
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
                content: `Agent ${from} hat einen Fehler gemacht.\n\nThema: ${topic}\nAlert:\n${alert.slice(0, 400)}`,
                tags: ["cortex", "quality-check", `agent:${from}`, `topic:${topic}`],
                importance: 3,
              });
            }
          } catch { /* Lesson-Speicherung ist optional */ }
        }
      }

      // Alle 10 Zyklen: Contradiction Detection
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
      console.error(`[cortex] Fehler: ${e instanceof Error ? e.message : e}`);
    }

    await new Promise(r => setTimeout(r, POLL_INTERVAL));
  }
}

void main();

export {};
