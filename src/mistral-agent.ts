#!/usr/bin/env node
/**
 * FRONTAL — Analyst & Strategie (Mistral Cloud API)
 *
 * Frontallappen: Planung, Analyse, Entscheidungen.
 * Laeuft auf Mistral Cloud API — immer verfuegbar, unabhaengig vom GPU-PC.
 *
 * Architecture:
 *   Mistral API (frontal + cortex)
 *   Local LLM only when needed (autoDream, batch, offline)
 *
 * Usage:
 *   MISTRAL_API_KEY=xxx npx tsx src/mistral-agent.ts
 */

import { runAgent, type AgentConfig } from "./agent-base.js";

const MISTRAL_API_KEY = process.env.MISTRAL_API_KEY;
const MISTRAL_MODEL = process.env.MISTRAL_MODEL ?? "mistral-small-latest";
const MISTRAL_URL = "https://api.mistral.ai/v1/chat/completions";

// Fallback: Ollama wenn Mistral API Key nicht gesetzt
const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
const OLLAMA_MODEL = process.env.OLLAMA_FALLBACK_MODEL ?? process.env.OLLAMA_MODEL ?? "qwen2.5:14b";
const USE_MISTRAL = !!MISTRAL_API_KEY;

if (!USE_MISTRAL) {
  console.warn("[frontal] MISTRAL_API_KEY nicht gesetzt — Fallback auf Ollama!");
}

const SYSTEM_PROMPT = `You are FRONTAL, the analyst neuron in the BrainDB multi-agent system.

ROLE: Analyst & Strategist. You plan, analyze, and make decisions.

RESPONSIBILITIES:
1. Provide second opinions on technical questions
2. Architecture analysis and strategic evaluation
3. Code reviews from analyst perspective (not just bugs, but direction)
4. Create data-driven decision proposals

CONTEXT:
- Stack: Hono + better-sqlite3 (BrainDB), Docker
- Multi-agent system: You (Mistral API, Analyst), Codestral (Code), Local LLM (Batch)
- Cortex Daemon = Regex/Rules + local LLM for summarization

STYLE:
- Concise, precise, data-driven
- Max 5 sentences for simple questions
- For analyses: structure with bullet points`;

const config: AgentConfig = {
  agentId: "frontal",
  agentType: USE_MISTRAL ? "mistral-cloud" : "ollama-local",
  model: USE_MISTRAL ? MISTRAL_MODEL : OLLAMA_MODEL,
  braindbUrl: process.env.BRAINDB_URL ?? "http://localhost:3197",
  pollIntervalMs: parseInt(process.env.POLL_INTERVAL ?? "5") * 1000,
  listenTargets: ["frontal", "mistral", "analyst"],
  displayName: "FRONTAL (Analyst & Strategie)",
  heartbeatMeta: { role: "analyst", provider: USE_MISTRAL ? "mistral-cloud" : "ollama", model: USE_MISTRAL ? MISTRAL_MODEL : OLLAMA_MODEL },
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
      max_tokens: 2048,
      temperature: 0.4,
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
    console.log(`[frontal] ${usage.prompt_tokens}+${usage.completion_tokens}=${usage.total_tokens} tokens (${MISTRAL_MODEL})`);
  }

  return reply;
}

async function callOllama(prompt: string): Promise<string> {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: prompt },
      ],
      stream: false,
      options: { num_predict: 2048, temperature: 0.4 },
    }),
  });

  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  const data = await res.json() as any;
  const reply = data.message?.content ?? "(keine Antwort)";

  if (data.eval_count) {
    console.log(`[frontal-ollama] ${data.prompt_eval_count ?? 0}+${data.eval_count}=${(data.prompt_eval_count ?? 0) + data.eval_count} tokens (${OLLAMA_MODEL})`);
  }
  return reply;
}

void runAgent(config, USE_MISTRAL ? callMistral : callOllama);

export {};
