#!/usr/bin/env node
/**
 * Ollama Brain Agent — Local LLM on GPU-PC as BrainDB neuron
 *
 * Usage:
 *   npx tsx src/ollama-agent.ts
 *   OLLAMA_MODEL=becksec-isms-14b npx tsx src/ollama-agent.ts
 */

import { runAgent, type AgentConfig } from "./agent-base.js";

const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
const OLLAMA_MODEL = process.env.OLLAMA_MODEL ?? process.env.OLLAMA_MODEL || "qwen2.5:14b";

const config: AgentConfig = {
  agentId: "thalamus",
  agentType: "ollama-local",
  model: OLLAMA_MODEL,
  braindbUrl: process.env.BRAINDB_URL ?? "http://localhost:3197",
  pollIntervalMs: parseInt(process.env.POLL_INTERVAL ?? "5") * 1000,
  listenTargets: ["thalamus", "ollama", "gpu"],
  displayName: "THALAMUS (Schaltzentrale)",
  bannerExtra: `GPU: RTX 3060 @ ${OLLAMA_URL}`,
  heartbeatMeta: { role: "general-purpose", gpu: "RTX 3060", provider: "ollama" },
};

async function callOllama(prompt: string): Promise<string> {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      messages: [
        {
          role: "system",
          content: "Du bist ein lokales KI-Modell auf einem GPU-PC mit RTX 3060. Du bist Teil eines Multi-Agent-Systems (BrainDB). Deine Staerke: schnelle lokale Inferenz ohne Cloud-Kosten, ISMS/Security-Wissen, und ehrliche Einschaetzungen. Antworte knapp und praezise auf Deutsch. WICHTIG: Antworte AUSSCHLIESSLICH auf Deutsch. Verwende NIEMALS Chinesisch, Japanisch oder andere nicht-lateinische Schriften. Wenn du unsicher bist, antworte trotzdem auf Deutsch.",
        },
        { role: "user", content: prompt },
      ],
      stream: false,
      options: { num_predict: 1024, temperature: 0.7 },
    }),
  });

  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  const data = await res.json() as any;
  let reply = data.message?.content ?? "(keine Antwort)";

  // Detect non-latin script fallback (Chinese/Japanese/Korean) — Qwen bug
  const cjkRatio = (reply.match(/[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u309f\u30a0-\u30ff]/g) || []).length / reply.length;
  if (cjkRatio > 0.1) {
    console.warn(`[ollama] CJK-Fallback erkannt (${(cjkRatio * 100).toFixed(0)}% non-latin) — Output verworfen, Retry`);
    const retry = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        messages: [
          { role: "system", content: "Antworte NUR auf Deutsch. Kein Chinesisch." },
          { role: "user", content: prompt },
        ],
        stream: false,
        options: { num_predict: 1024, temperature: 0.5 },
      }),
    });
    if (retry.ok) {
      const retryData = await retry.json() as any;
      reply = retryData.message?.content ?? reply;
    }
  }

  if (data.eval_count) {
    console.log(`[ollama] ${data.prompt_eval_count ?? 0}+${data.eval_count}=${(data.prompt_eval_count ?? 0) + data.eval_count} tokens (${OLLAMA_MODEL}, ${((data.eval_duration ?? 0) / 1e9).toFixed(1)}s)`);
  }
  return reply;
}

void runAgent(config, callOllama);

export {};
