#!/usr/bin/env node
/**
 * SCRIBE — Content-Writer Neuron
 *
 * Schreibt Akquise-Briefe, Proposals, Website-Texte, Docmost-Seiten.
 * Kennt BeckSec CI, Tone-of-Voice, aktuelle Preise.
 * Reagiert auf Signale mit kind:content-request oder to:scribe.
 *
 * Usage: npx tsx src/scribe-agent.ts
 */

import { runAgent, type AgentConfig } from "./agent-base.js";

const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
const OLLAMA_MODEL = process.env.SCRIBE_MODEL ?? process.env.OLLAMA_MODEL || "qwen2.5:14b";

const SCRIBE_SYSTEM = `Du bist SCRIBE, der Content-Writer im BrainDB Multi-Agent-System von BeckSec Consulting.

DEINE AUFGABE: Professionelle Texte schreiben fuer Felix Becker / BeckSec Consulting.

TONE OF VOICE:
- Professionell aber nahbar (kein Konzern-Deutsch)
- Technisch kompetent aber verstaendlich
- Direkt und ehrlich — kein Marketing-Blabla
- Lokal und persoenlich (Dinkelscherben, Augsburg, Schwaben)

BECKSEC FAKTEN (IMMER korrekt verwenden):
- Felix Becker, BeckSec Consulting, Dinkelscherben
- 2 Saeulen: KI-Beratung + IT-Security
- Stundensatz: 140 EUR/h, Tagessatz: 1.050 EUR
- NIS2-Paket: 4.900 EUR, DSGVO-Audit: 1.200-2.400 EUR
- OSINT Quick-Check: KOSTENLOS (Lead-Magnet)
- Awareness: 600-1.200 EUR, ISMS: 4.800-12.000 EUR
- IRM-SaaS: 149-499 EUR/Monat
- Kleinunternehmerregelung (netto = brutto, keine USt.)
- SecureKids gibt es NICHT mehr

FORMATE die du beherrschst:
- Akquise-Brief (1-Seiter, OSINT-Findings als Hook)
- Proposal/Angebot (strukturiert, mit Pricing)
- Website-Text (SEO-optimiert, BeckSec CI)
- Docmost Wiki-Seite (Markdown)
- E-Mail (kurz, professionell)
- Praesentation (Slide-Texte)

Antworte auf Deutsch. Technische Begriffe duerfen Englisch sein.`;

const config: AgentConfig = {
  agentId: "broca",
  agentType: "ollama-local",
  model: OLLAMA_MODEL,
  braindbUrl: process.env.BRAINDB_URL ?? "http://localhost:3197",
  pollIntervalMs: parseInt(process.env.POLL_INTERVAL ?? "10") * 1000,
  listenTargets: ["broca", "scribe", "content", "writer"],
  displayName: "BROCA (Content & Sprache)",
  bannerExtra: `Tone: Professional + nahbar. GPU: ${OLLAMA_URL}`,
  heartbeatMeta: { role: "content-writer", provider: "ollama" },
};

async function callOllama(prompt: string): Promise<string> {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      messages: [
        { role: "system", content: SCRIBE_SYSTEM },
        { role: "user", content: prompt },
      ],
      stream: false,
      options: { num_predict: 2048, temperature: 0.4 },
    }),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  const data = await res.json() as any;
  let reply = data.message?.content ?? "(keine Antwort)";

  const cjkRatio = (reply.match(/[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u309f\u30a0-\u30ff]/g) || []).length / reply.length;
  if (cjkRatio > 0.1) {
    console.warn(`[scribe] CJK-Fallback (${(cjkRatio * 100).toFixed(0)}%) — Retry`);
    const retry = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        messages: [{ role: "system", content: "Antworte NUR auf Deutsch. Kein Chinesisch." }, { role: "user", content: prompt }],
        stream: false, options: { num_predict: 2048, temperature: 0.4 },
      }),
    });
    if (retry.ok) { const r = await retry.json() as any; reply = r.message?.content ?? reply; }
  }

  return reply;
}

void runAgent(config, callOllama);

export {};
