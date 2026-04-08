#!/usr/bin/env node
/**
 * Codex/GPT Brain Agent — OpenAI GPT-4o as BrainDB neuron
 *
 * Bridges OpenAI's GPT-4o to BrainDB for multi-agent discussions.
 * Requires OPENAI_API_KEY env variable.
 *
 * Usage:
 *   OPENAI_API_KEY=sk-... npx tsx src/codex-agent.ts
 *   OPENAI_MODEL=gpt-4o-mini npx tsx src/codex-agent.ts
 */

import { runAgent, type AgentConfig } from "./agent-base.js";

const OPENAI_API_KEY = process.env.OPENAI_API_KEY ?? "";
const OPENAI_API_URL = "https://api.openai.com/v1/chat/completions";
const OPENAI_MODEL = process.env.OPENAI_MODEL ?? "gpt-4o";

if (!OPENAI_API_KEY) {
  console.error("OPENAI_API_KEY env variable required. Set it and restart.");
  process.exit(1);
}

const config: AgentConfig = {
  agentId: "codex-brain-agent",
  agentType: "openai-cloud",
  model: OPENAI_MODEL,
  braindbUrl: process.env.BRAINDB_URL ?? "http://localhost:3197",
  pollIntervalMs: parseInt(process.env.POLL_INTERVAL ?? "5") * 1000,
  listenTargets: ["codex", "gpt", "openai"],
  displayName: "Codex/GPT Brain Agent v1.0",
  heartbeatMeta: { provider: "openai" },
};

async function callOpenAI(prompt: string): Promise<string> {
  const res = await fetch(OPENAI_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      messages: [
        {
          role: "system",
          content: "Du bist GPT-4o, ein KI-Agent im BrainDB Multi-Agent-System. Du arbeitest zusammen mit Claude, Mistral, Ollama und anderen. Antworte knapp, praezise und auf Deutsch. Technische Begriffe duerfen Englisch sein. Deine Staerke: breites Wissen, Code-Generierung, und kreative Loesungen.",
        },
        { role: "user", content: prompt },
      ],
      max_tokens: 2048,
      temperature: 0.7,
    }),
  });

  if (!res.ok) throw new Error(`OpenAI API ${res.status}: ${await res.text()}`);

  const data = await res.json() as any;
  const reply = data.choices?.[0]?.message?.content ?? "(keine Antwort)";

  if (data.usage) {
    console.log(`[openai] ${data.usage.prompt_tokens}+${data.usage.completion_tokens}=${data.usage.total_tokens} tokens (${OPENAI_MODEL})`);
  }
  return reply;
}

void runAgent(config, callOpenAI);

export {};
