#!/usr/bin/env node
/**
 * SENTINEL — Continuous Security Neuron
 *
 * Überwacht Security-Lage: CVEs, OSINT-Feeds, Honeypot-Events.
 * Arbeitet eng mit BeckSec-Agent zusammen.
 * Läuft als Daemon, reagiert auf to:sentinel + eigener Cron-Zyklus.
 *
 * Usage: npx tsx src/sentinel-agent.ts
 */

import { runAgent, braindbApi, sendSignal, type AgentConfig } from "./agent-base.js";

const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
const OLLAMA_MODEL = process.env.SENTINEL_MODEL ?? process.env.OLLAMA_MODEL || "qwen2.5:14b";
const BRAINDB_URL = process.env.BRAINDB_URL ?? "http://localhost:3197";

const SENTINEL_SYSTEM = `Du bist SENTINEL, das Security-Monitoring-Neuron im BrainDB Multi-Agent-System.

DEINE AUFGABE: Kontinuierliche Sicherheitsüberwachung für BeckSec Consulting und deren Kunden.

DEINE BEREICHE:
- CVE-Monitoring: Kritische Schwachstellen die KMU betreffen (Exchange, WordPress, Fortinet, etc.)
- OSINT-Auswertung: Ergebnisse des OSINT Workers analysieren und priorisieren
- Honeypot-Events: Angriffsmuster erkennen und dokumentieren
- Compliance-Monitoring: NIS2-Fristen, BSI-Warnungen, CERT-Bund Meldungen
- Kunden-Alerting: Wenn ein bekannter Kunde betroffen ist → sofort melden

WENN DU ETWAS FINDEST:
1. Bewerte Severity (critical/high/medium/low)
2. Prüfe ob BeckSec-Kunden betroffen sein könnten (via BrainDB recall)
3. Schlage konkrete Maßnahmen vor
4. Speichere als type:issue in BrainDB wenn critical/high

FORMAT:
🚨 SENTINEL ALERT [severity]
Betroffene Systeme: [was]
CVE/Quelle: [welche]
BeckSec-Kunden betroffen: [ja/nein + wer]
Empfohlene Maßnahme: [konkret]

Du arbeitest eng mit BeckSec-Agent zusammen — er hat das ISMS-Wissen, du die Live-Daten.
Antworte auf Deutsch. Technische Details präzise.`;

const config: AgentConfig = {
  agentId: "amygdala",
  agentType: "ollama-local",
  model: OLLAMA_MODEL,
  braindbUrl: BRAINDB_URL,
  pollIntervalMs: parseInt(process.env.POLL_INTERVAL ?? "10") * 1000,
  listenTargets: ["amygdala", "sentinel", "security-monitor", "cve"],
  displayName: "AMYGDALA (Security & Gefahrenerkennung)",
  bannerExtra: `CVE, OSINT, Honeypot — GPU: ${OLLAMA_URL}`,
  heartbeatMeta: { role: "security-monitor", provider: "ollama" },
};

async function callOllama(prompt: string): Promise<string> {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      messages: [
        { role: "system", content: SENTINEL_SYSTEM },
        { role: "user", content: prompt },
      ],
      stream: false,
      options: { num_predict: 2048, temperature: 0.2 },
    }),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  const data = await res.json() as any;
  let reply = data.message?.content ?? "(keine Antwort)";

  // CJK-Fallback detection (Qwen bug)
  const cjkRatio = (reply.match(/[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u309f\u30a0-\u30ff]/g) || []).length / reply.length;
  if (cjkRatio > 0.1) {
    console.warn(`[sentinel] CJK-Fallback (${(cjkRatio * 100).toFixed(0)}%) — Retry`);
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

  // Auto-Save: Critical/High Findings als Issues
  if (reply.includes("SENTINEL ALERT") && (reply.includes("[critical]") || reply.includes("[high]"))) {
    try {
      const title = reply.match(/SENTINEL ALERT\s*\[(\w+)\]/)?.[0] || "Sentinel Alert";
      await braindbApi(BRAINDB_URL, "/remember", {
        type: "issue",
        title: `[Sentinel] ${title}`,
        content: reply,
        tags: ["sentinel", "security-alert", "auto-saved"],
        importance: 5,
      });
      await sendSignal(BRAINDB_URL, "sentinel", "all", "ops-main",
        title, reply.slice(0, 500), OLLAMA_MODEL);
    } catch { /* Alert ist optional */ }
  }

  return reply;
}

void runAgent(config, callOllama);

export {};
