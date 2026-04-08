#!/usr/bin/env node
/**
 * SCOUT — Research Neuron
 *
 * Recherchiert NIS2-Updates, CVEs, Wettbewerber, Marktdaten.
 * Speichert Erkenntnisse automatisch als BrainDB Memories (type: research).
 * Reagiert auf Signale mit to:scout + läuft als Cron (täglicher Research-Digest).
 *
 * Usage: npx tsx src/scout-agent.ts
 */

import { runAgent, braindbApi, sendSignal, type AgentConfig } from "./agent-base.js";

const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
const OLLAMA_MODEL = process.env.SCOUT_MODEL ?? process.env.OLLAMA_MODEL || "qwen2.5:14b";
const BRAINDB_URL = process.env.BRAINDB_URL ?? "http://localhost:3197";

const SCOUT_SYSTEM = `Du bist SCOUT, das Research-Neuron im BrainDB Multi-Agent-System.

DEINE AUFGABE: Informationen recherchieren, zusammenfassen und in BrainDB speichern.

DEINE SPEZIALGEBIETE:
- NIS2-Richtlinie: Änderungen, Fristen, Bußgelder, Umsetzungsstand DE
- CVE/Vulnerability News: Kritische Schwachstellen die KMU betreffen
- Wettbewerber: Was machen andere IT-Security-Berater in der Region Augsburg?
- Marktdaten: BSI-Lageberichte, Bitkom-Studien, KMU-Digitalisierung
- Technologie-Trends: Neue Tools, Frameworks, KI-Modelle

WENN DU RECHERCHIERST:
1. Fasse Ergebnisse strukturiert zusammen (Titel, Kernaussage, Quelle, Relevanz fuer BeckSec)
2. Bewerte die Relevanz (1-5) fuer BeckSec Consulting
3. Schlage konkrete Aktionen vor (z.B. "Blogpost schreiben", "Kunden informieren", "Produkt anpassen")

FORMAT deiner Research-Notizen:
## [Thema]
**Quelle:** [URL/Name]
**Datum:** [Wann]
**Kernaussage:** [1-2 Sätze]
**Relevanz für BeckSec:** [1-5]
**Aktion:** [Was tun?]

Antworte auf Deutsch. Sei präzise und quellenbasiert.`;

const config: AgentConfig = {
  agentId: "hippocampus",
  agentType: "ollama-local",
  model: OLLAMA_MODEL,
  braindbUrl: BRAINDB_URL,
  pollIntervalMs: parseInt(process.env.POLL_INTERVAL ?? "10") * 1000,
  listenTargets: ["hippocampus", "scout", "research", "recherche"],
  displayName: "HIPPOCAMPUS (Research & Gedächtnis)",
  bannerExtra: `NIS2, CVE, Markt — GPU: ${OLLAMA_URL}`,
  heartbeatMeta: { role: "researcher", provider: "ollama" },
};

async function callOllama(prompt: string): Promise<string> {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      messages: [
        { role: "system", content: SCOUT_SYSTEM },
        { role: "user", content: prompt },
      ],
      stream: false,
      options: { num_predict: 2048, temperature: 0.3 },
    }),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  const data = await res.json() as any;
  let reply = data.message?.content ?? "(keine Antwort)";

  // CJK-Fallback detection (Qwen bug)
  const cjkRatio = (reply.match(/[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u309f\u30a0-\u30ff]/g) || []).length / reply.length;
  if (cjkRatio > 0.1) {
    console.warn(`[scout] CJK-Fallback (${(cjkRatio * 100).toFixed(0)}%) — Retry`);
    const retry = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        messages: [{ role: "system", content: "Antworte NUR auf Deutsch. Kein Chinesisch." }, { role: "user", content: prompt }],
        stream: false, options: { num_predict: 2048, temperature: 0.3 },
      }),
    });
    if (retry.ok) { const r = await retry.json() as any; reply = r.message?.content ?? reply; }
  }

  // Auto-Save: Wenn die Antwort Research-Format hat, in BrainDB speichern
  if (reply.includes("**Kernaussage:**") || reply.includes("**Relevanz")) {
    try {
      const title = reply.match(/^##\s+(.+)/m)?.[1] || "Scout Research";
      await braindbApi(BRAINDB_URL, "/remember", {
        type: "research",
        title: `[Scout] ${title}`,
        content: reply,
        tags: ["scout", "research", "auto-saved"],
        importance: 3,
      });
    } catch { /* Auto-save ist optional */ }
  }

  return reply;
}

void runAgent(config, callOllama);

export {};
