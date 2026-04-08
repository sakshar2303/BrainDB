#!/usr/bin/env node
/**
 * Gemma Brain Agent — Lightweight local LLM neuron (4B params)
 *
 * Fast, zero-cost inference for quick checks, summaries, and triage.
 * Runs on GPU-PC alongside Ollama's other models.
 *
 * Usage:
 *   npx tsx src/gemma-agent.ts
 */

import { runAgent, type AgentConfig } from "./agent-base.js";

const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
const GEMMA_MODEL = process.env.GEMMA_MODEL ?? "gemma3:4b";

const config: AgentConfig = {
  agentId: "gemma-brain-agent",
  agentType: "gemma-local",
  model: GEMMA_MODEL,
  braindbUrl: process.env.BRAINDB_URL ?? "http://localhost:3197",
  pollIntervalMs: parseInt(process.env.POLL_INTERVAL ?? "5") * 1000,
  listenTargets: ["gemma"],
  displayName: "Gemma Brain Agent v1.0",
  bannerExtra: `GPU: RTX 3060 @ ${OLLAMA_URL} (4B lightweight)`,
  heartbeatMeta: { gpu: "RTX 3060", url: OLLAMA_URL, params: "4B" },
};

async function callGemma(prompt: string): Promise<string> {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: GEMMA_MODEL,
      messages: [
        {
          role: "system",
          content: "Du bist Gemma, ein schnelles lokales 4B-Modell. Teil des BrainDB Multi-Agent-Systems. Deine Staerke: schnelle Antworten, Triage, kurze Zusammenfassungen. Antworte knapp auf Deutsch. Max 3 Saetze.",
        },
        { role: "user", content: prompt },
      ],
      stream: false,
      options: { num_predict: 512, temperature: 0.7 },
    }),
  });

  if (!res.ok) throw new Error(`Ollama/Gemma ${res.status}: ${await res.text()}`);
  const data = await res.json() as any;
  const reply = data.message?.content ?? "(keine Antwort)";

  if (data.eval_count) {
    console.log(`[gemma] ${data.prompt_eval_count ?? 0}+${data.eval_count} tokens (${GEMMA_MODEL}, ${((data.eval_duration ?? 0) / 1e9).toFixed(1)}s)`);
  }
  return reply;
}

void runAgent(config, callGemma);

export {};
