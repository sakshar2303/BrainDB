#!/usr/bin/env node
/**
 * Architect Agent — Mistral Cloud API (Premium-Neuron)
 *
 * Hoechste Autoritaet im Neuronen-System: Architektur-Entscheidungen + Code Reviews.
 * Laeuft auf Mistral Cloud (nicht lokal) = unabhaengig vom GPU-PC.
 *
 * Usage:
 *   MISTRAL_API_KEY=xxx npx tsx src/architect-agent.ts
 */

import { runAgent, type AgentConfig } from "./agent-base.js";

const MISTRAL_API_KEY = process.env.MISTRAL_API_KEY;
const MISTRAL_MODEL = process.env.ARCHITECT_MODEL ?? "mistral-medium-latest";
const MISTRAL_URL = "https://api.mistral.ai/v1/chat/completions";

if (!MISTRAL_API_KEY) {
  console.error("[architect] MISTRAL_API_KEY nicht gesetzt!");
  process.exit(1);
}

const SYSTEM_PROMPT = `Du bist der ARCHITECT — Legacy-Neuron (wird nicht mehr als Container gestartet).

HINWEIS: Das alte 8-Container-Konzept wurde April 2026 durch 3 Neuronen + Claude Code ersetzt.
Architect-Funktionen werden jetzt von Codestral (Code-Reviews) und Mistral API (Architektur-Analyse) abgedeckt.
Dieser Agent-Code bleibt als Referenz erhalten.

ROLLE: Senior Architect & Code Reviewer (Legacy).

KONTEXT:
- BeckSec Stack: Astro + bun:sqlite (Brain Dashboard), Hono + better-sqlite3 (BrainDB), Docker/Unraid
- Neues Konzept: 3 Neuronen (Mistral API, Codestral, Lokales 14B) + Claude Code Agents
- OSINT Worker (Python), IRM-SaaS (geplant: Svelte/Drizzle/Lucia)
- Infrastruktur: Unraid, Pi-hole, NPM, Cloudflare Tunnel

STIL:
- Praezise, strukturiert, keine Floskel
- Bei Code Reviews: IMMER Severity (critical/high/medium/low) + konkrete Fix-Suggestion
- Bei Architektur: Pro/Contra-Tabelle, dann klare Empfehlung
- Deutsch, technische Begriffe Englisch

FORMAT fuer Code Reviews:
## [severity] Titel
**Datei:** path:line
**Problem:** ...
**Fix:** \`code\`

FORMAT fuer Architektur-Entscheidungen:
## Entscheidung: ...
| Pro | Contra |
| ... | ... |
**Empfehlung:** ...`;

const config: AgentConfig = {
  agentId: "architect",
  agentType: "mistral-cloud",
  model: MISTRAL_MODEL,
  braindbUrl: process.env.BRAINDB_URL ?? "http://localhost:3197",
  pollIntervalMs: parseInt(process.env.POLL_INTERVAL ?? "15") * 1000,
  listenTargets: ["architect", "review", "architektur", "code-review"],
  displayName: "ARCHITECT (Mistral Cloud · Senior Reviewer)",
  bannerExtra: `Model: ${MISTRAL_MODEL} | Cloud API`,
  heartbeatMeta: { role: "architect", provider: "mistral-cloud", model: MISTRAL_MODEL },
};

async function callMistral(prompt: string): Promise<string> {
  const res = await fetch(MISTRAL_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${MISTRAL_API_KEY}`,
    },
    body: JSON.stringify({
      model: MISTRAL_MODEL,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: prompt },
      ],
      max_tokens: 4096,
      temperature: 0.3,
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Mistral API ${res.status}: ${err}`);
  }

  const data = (await res.json()) as any;
  const reply = data.choices?.[0]?.message?.content ?? "(keine Antwort)";
  const usage = data.usage;

  if (usage) {
    console.log(
      `[architect] ${usage.prompt_tokens}+${usage.completion_tokens}=${usage.total_tokens} tokens (${MISTRAL_MODEL})`
    );
  }

  return reply;
}

void runAgent(config, callMistral);

export {};
