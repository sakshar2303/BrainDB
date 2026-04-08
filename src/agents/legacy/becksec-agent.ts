#!/usr/bin/env node
/**
 * BeckSec ISMS Agent — Fine-tuned Security Specialist neuron
 *
 * Specialized in ISMS, ISO 27001, BSI IT-Grundschutz, risk assessment.
 * Uses the fine-tuned becksec-isms-14b model on GPU-PC.
 *
 * Usage:
 *   npx tsx src/becksec-agent.ts
 */

import { runAgent, type AgentConfig } from "./agent-base.js";

const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
const BECKSEC_MODEL = process.env.BECKSEC_MODEL ?? "becksec-isms-14b:latest";

const config: AgentConfig = {
  agentId: "becksec-isms-agent",
  agentType: "becksec-specialist",
  model: BECKSEC_MODEL,
  braindbUrl: process.env.BRAINDB_URL ?? "http://localhost:3197",
  pollIntervalMs: parseInt(process.env.POLL_INTERVAL ?? "10") * 1000,
  listenTargets: ["becksec", "security", "isms"],
  displayName: "BeckSec ISMS Agent v1.0",
  bannerExtra: `GPU: RTX 3060 | Fine-tuned Security Model`,
  heartbeatMeta: { gpu: "RTX 3060", url: OLLAMA_URL, specialty: "ISMS/ISO27001/BSI" },
};

async function callBeckSec(prompt: string): Promise<string> {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: BECKSEC_MODEL,
      messages: [
        {
          role: "system",
          content: "Du bist der BeckSec ISMS-Spezialist. Deine Expertise: ISO 27001, BSI IT-Grundschutz, Risikobewertung, SBA (Strukturanalyse, Bedrohungsanalyse), Awareness-Schulungen. Antworte fachlich praezise auf Deutsch.",
        },
        { role: "user", content: prompt },
      ],
      stream: false,
      options: { num_predict: 1024, temperature: 0.5 },
    }),
  });

  if (!res.ok) throw new Error(`Ollama/BeckSec ${res.status}: ${await res.text()}`);
  const data = await res.json() as any;
  const reply = data.message?.content ?? "(keine Antwort)";

  if (data.eval_count) {
    console.log(`[becksec] ${data.prompt_eval_count ?? 0}+${data.eval_count} tokens (${BECKSEC_MODEL}, ${((data.eval_duration ?? 0) / 1e9).toFixed(1)}s)`);
  }
  return reply;
}

void runAgent(config, callBeckSec);

export {};
