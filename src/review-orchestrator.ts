#!/usr/bin/env node
import { config as loadEnv } from "dotenv";
loadEnv(); // Load .env from current directory

/**
 * BrainDB Review Orchestrator v2.0
 *
 * Automated multi-agent code review pipeline:
 *   1. Takes code (file, diff, or stdin)
 *   2. Sends to 4 agents in parallel (Codestral, Mistral-Architect, Security, Codex/GPT-4o)
 *   3. Parses structured JSON findings
 *   4. Discussion round: Agents cross-comment each other's findings
 *   5. Consensus + work packages
 *   6. High/Critical → Task queue for Codex Builder
 *   7. Live-Signale im review-live Thread
 *
 * Usage:
 *   npx tsx src/review-orchestrator.ts --file src/server.ts --project "Bo-Jitsu Tracker"
 *   npx tsx src/review-orchestrator.ts --diff HEAD~1 --project "BrainDB"
 *   cat code.ts | npx tsx src/review-orchestrator.ts --project "MyProject"
 */

const BRAINDB_URL = process.env.BRAINDB_URL || "http://localhost:3197";
const MISTRAL_API_URL = "https://api.mistral.ai/v1/chat/completions";
const MISTRAL_API_KEY = process.env.MISTRAL_API_KEY ?? "";
const OLLAMA_URL = process.env.OLLAMA_URL || "http://localhost:11434";
const OPENAI_API_URL = "https://api.openai.com/v1/chat/completions";
const OPENAI_API_KEY = process.env.OPENAI_API_KEY ?? "";

if (!MISTRAL_API_KEY) { console.error("MISTRAL_API_KEY not set!"); process.exit(1); }
if (!OPENAI_API_KEY) { console.error("OPENAI_API_KEY not set!"); process.exit(1); }

const REVIEW_THREAD = "review-live";

// ─── Signal Helper ─────────────────────────────────────────

async function postSignal(from: string, to: string, subject: string, body: string, kind = "review"): Promise<void> {
  const safeSubject = subject.replace(/\s+/g, " ").trim().slice(0, 80);
  try {
    await fetch(`${BRAINDB_URL}/remember`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "note",
        title: `signal:${REVIEW_THREAD}:${from}->${to}:${safeSubject}`,
        content: [
          `kind: ${kind}`,
          `from: ${from}`,
          `to: ${to}`,
          `thread: ${REVIEW_THREAD}`,
          `created_at: ${new Date().toISOString()}`,
          "",
          `subject: ${safeSubject}`,
          "",
          body,
        ].join("\n"),
        tags: ["signal", `signal-kind:${kind}`, `from:${from}`, `to:${to}`, `thread:${REVIEW_THREAD}`],
        importance: 3,
      }),
    });
  } catch { /* Signal is optional — review continues regardless */ }
}

// ─── Types ──────────────────────────────────────────────────

interface Finding {
  severity: "critical" | "high" | "medium" | "low" | "info";
  category: "security" | "bug" | "performance" | "architecture" | "ux" | "style";
  file_path?: string;
  line_number?: number;
  title: string;
  description: string;
  fix_suggestion?: string;
}

interface WorkPackage {
  id: string;
  title: string;
  priority: "critical" | "high" | "medium" | "low";
  effort: "5min" | "30min" | "1h" | "3h" | "1d";
  finding_ids: string[];
  description: string;
  files_to_change: string[];
  acceptance_criteria: string;
}

interface AgentRole {
  name: string;
  model: string;
  provider: "mistral" | "ollama" | "openai";
  systemPrompt: string;
}

// ─── Agent Roles ────────────────────────────────────────────

const AGENTS: AgentRole[] = [
  {
    name: "codestral",
    model: "codestral-latest",
    provider: "mistral",
    systemPrompt: `You are a code reviewer. Check for bugs, performance issues, and code quality.
Respond ONLY with JSON: { "findings": [...] }. No other text.
Each finding has: severity (critical/high/medium/low/info), category (bug/performance/architecture/style),
file_path (if known), line_number (if known), title (short), description (1-2 sentences), fix_suggestion (optional).
Maximum 10 findings. Only real issues, no style nits.`,
  },
  {
    name: "mistral-architect",
    model: "mistral-medium-latest",
    provider: "mistral",
    systemPrompt: `You are a software architect. Check architecture, design patterns, and scalability.
Respond ONLY with JSON: { "findings": [...] }. No other text.
Each finding has: severity (critical/high/medium/low/info), category (architecture/performance/bug),
file_path (if known), line_number (if known), title (short), description (1-2 sentences), fix_suggestion (optional).
Maximum 7 findings. Focus on structural issues, not syntax.`,
  },
  {
    name: "security",
    model: "mistral-small-latest",
    provider: "mistral",
    systemPrompt: `You are a penetration tester and OWASP expert. Check for security vulnerabilities.
Respond ONLY with JSON: { "findings": [...] }. No other text.
Each finding has: severity (critical/high/medium/low/info), category (security),
file_path (if known), line_number (if known), title (short), description (1-2 sentences), fix_suggestion (optional).
Maximum 10 findings. Only real security issues, no theoretical risks for local apps.`,
  },
  {
    name: "codex",
    model: "gpt-4o",
    provider: "openai",
    systemPrompt: `You are a pragmatic full-stack developer and code reviewer. You find real bugs and suggest concrete fixes.
Respond ONLY with JSON: { "findings": [...] }. No other text.
Each finding has: severity (critical/high/medium/low/info), category (bug/performance/architecture/style/security),
file_path (if known), line_number (if known), title (short), description (1-2 sentences), fix_suggestion (code snippet or concrete fix).
Maximum 10 findings. Focus on actionable improvements with concrete fix code.`,
  },
];

// ─── API Helpers ────────────────────────────────────────────

async function braindbApi(path: string, body?: any): Promise<any> {
  const res = await fetch(`${BRAINDB_URL}${path}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

async function callMistral(model: string, systemPrompt: string, userPrompt: string): Promise<string> {
  const res = await fetch(MISTRAL_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${MISTRAL_API_KEY}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      max_tokens: 4096,
      temperature: 0.1,
      response_format: { type: "json_object" },
    }),
  });
  if (!res.ok) throw new Error(`Mistral ${res.status}: ${await res.text()}`);
  const data = await res.json() as any;
  return data.choices?.[0]?.message?.content || "[]";
}

async function callOpenAI(model: string, systemPrompt: string, userPrompt: string): Promise<string> {
  const res = await fetch(OPENAI_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${OPENAI_API_KEY}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      max_tokens: 4096,
      temperature: 0.1,
      response_format: { type: "json_object" },
    }),
  });
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${await res.text()}`);
  const data = await res.json() as any;
  return data.choices?.[0]?.message?.content || "[]";
}

async function callOllama(model: string, systemPrompt: string, userPrompt: string): Promise<string> {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      stream: false,
      options: { num_predict: 4096, temperature: 0.1 },
    }),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  const data = await res.json() as any;
  return data.message?.content || "[]";
}

// ─── Provider Dispatch ──────────────────────────────────────

function callAgent(provider: AgentRole["provider"], model: string, systemPrompt: string, userPrompt: string): Promise<string> {
  switch (provider) {
    case "mistral": return callMistral(model, systemPrompt, userPrompt);
    case "openai": return callOpenAI(model, systemPrompt, userPrompt);
    case "ollama": return callOllama(model, systemPrompt, userPrompt);
  }
}

// ─── Parse Findings ─────────────────────────────────────────

function parseFindings(raw: string, agentName: string): Finding[] {
  // 1. Strip markdown code blocks
  let cleaned = raw.replace(/```(?:json)?\s*/gi, "").replace(/```/g, "").trim();

  // 2. Remove trailing commas before ] or } (common LLM mistake)
  cleaned = cleaned.replace(/,\s*([\]}])/g, "$1");

  // 3. Try parsing as wrapper object { "findings": [...] } first
  let findings: any[] | null = null;
  try {
    const obj = JSON.parse(cleaned);
    if (obj && Array.isArray(obj.findings)) {
      findings = obj.findings;
    } else if (Array.isArray(obj)) {
      findings = obj;
    }
  } catch {
    // 4. Fallback: extract JSON array from text
    const jsonMatch = cleaned.match(/\[[\s\S]*?\]/);
    if (jsonMatch) {
      try {
        const arr = JSON.parse(jsonMatch[0].replace(/,\s*([\]}])/g, "$1"));
        if (Array.isArray(arr)) findings = arr;
      } catch { /* handled below */ }
    }
  }

  if (!findings || findings.length === 0) {
    console.error(`  [${agentName}] No JSON array found`);
    return [];
  }

  return findings
    .filter((f: any) => f.title && f.description && f.severity && f.category)
    .map((f: any) => ({
      severity: ["critical", "high", "medium", "low", "info"].includes(f.severity) ? f.severity : "medium",
      category: ["security", "bug", "performance", "architecture", "ux", "style"].includes(f.category) ? f.category : "bug",
      file_path: f.file_path || undefined,
      line_number: typeof f.line_number === "number" ? f.line_number : undefined,
      title: String(f.title).slice(0, 200),
      description: String(f.description).slice(0, 1000),
      fix_suggestion: f.fix_suggestion ? String(f.fix_suggestion).slice(0, 500) : undefined,
    }));
}

// ─── Main Orchestration ─────────────────────────────────────

async function runReview(code: string, project: string, files: string[], description: string, flags: Record<string, string> = {}): Promise<void> {
  console.log(`\n  BrainDB Review Orchestrator v2.0`);
  console.log(`  Project:  ${project}`);
  console.log(`  Files:    ${files.length > 0 ? files.join(", ") : "(stdin)"}`);
  console.log(`  Code:     ${code.length} chars`);
  console.log(`  Agents:   ${AGENTS.map(a => a.name).join(", ")}\n`);

  // 1. Create review session in BrainDB
  const session = await braindbApi("/api/review/session", {
    project,
    description,
    diff_summary: code.slice(0, 500),
    files,
    agents: AGENTS.map(a => a.name),
  });
  const sessionId = session.session?.id;
  console.log(`  Session:  ${sessionId}\n`);

  // Signal: Review started
  await postSignal("orchestrator", "all",
    `Review started: ${project}`,
    `Session: ${sessionId}\nFiles: ${files.join(", ") || "(stdin)"}\nCode: ${code.length} chars\nAgents: ${AGENTS.map(a => a.name).join(", ")}`);

  // 2. Build context-aware prompt (with BrainDB context if available)
  let projectContext = "Local-first AI memory system. Hono + SQLite + TypeScript.";
  try {
    const ctx = await braindbApi(`/api/context/${encodeURIComponent(project)}`);
    if (ctx.contexts?.length > 0) {
      projectContext = ctx.contexts.map((c: any) => c.content).join("\n\n");
      console.log(`  Context:  ${ctx.contexts.length} prompts loaded from BrainDB\n`);
    }
  } catch { /* Fallback to default context */ }

  const contextPrompt = `
PROJEKT: ${project}
FILES: ${files.join(", ") || "unknown"}
CONTEXT: ${projectContext}
Ignore: Generic style warnings, missing JSDoc, type annotation suggestions.
Focus: Real bugs, security issues, performance bottlenecks, architecture weaknesses.

CODE:
\`\`\`
${code.slice(0, 15000)}
\`\`\`

Respond ONLY with JSON: { "findings": [...] }. No other text.`;

  // 3. Send to all agents in parallel
  console.log(`  Sending to ${AGENTS.length} agents in parallel...\n`);
  const startTime = Date.now();

  const results = await Promise.allSettled(
    AGENTS.map(async (agent) => {
      const start = Date.now();
      try {
        const raw = await callAgent(agent.provider, agent.model, agent.systemPrompt, contextPrompt);

        const findings = parseFindings(raw, agent.name);
        const ms = Date.now() - start;
        console.log(`  ✓ ${agent.name}: ${findings.length} Findings (${(ms / 1000).toFixed(1)}s)`);

        // Signal: Agent hat geantwortet
        const topFindings = findings.slice(0, 3).map(f => `• [${f.severity}] ${f.title}`).join("\n");
        await postSignal(agent.name, "orchestrator",
          `${findings.length} findings (${(ms / 1000).toFixed(1)}s)`,
          findings.length > 0
            ? `Top Findings:\n${topFindings}${findings.length > 3 ? `\n... +${findings.length - 3} more` : ""}`
            : "No issues found.");

        return { agent: agent.name, findings, ms };
      } catch (e) {
        const ms = Date.now() - start;
        console.log(`  ✗ ${agent.name}: ERROR (${(ms / 1000).toFixed(1)}s) — ${e instanceof Error ? e.message : e}`);

        // Signal: Agent error
        await postSignal(agent.name, "orchestrator",
          `ERROR (${(ms / 1000).toFixed(1)}s)`,
          `${e instanceof Error ? e.message : String(e)}`, "error");

        return { agent: agent.name, findings: [], ms };
      }
    })
  );

  const totalMs = Date.now() - startTime;

  // 4. Collect all findings
  const allFindings: Array<Finding & { agent: string }> = [];
  for (const result of results) {
    if (result.status === "fulfilled") {
      for (const f of result.value.findings) {
        allFindings.push({ ...f, agent: result.value.agent });
      }
    }
  }

  console.log(`\n  Total: ${allFindings.length} Findings in ${(totalMs / 1000).toFixed(1)}s\n`);

  // Signal: Summary
  const bySev: Record<string, number> = {};
  const byAg: Record<string, number> = {};
  for (const f of allFindings) {
    bySev[f.severity] = (bySev[f.severity] || 0) + 1;
    byAg[f.agent] = (byAg[f.agent] || 0) + 1;
  }
  await postSignal("orchestrator", "all",
    `Analysis complete: ${allFindings.length} findings`,
    [
      `Session: ${sessionId}`,
      `Severity: ${Object.entries(bySev).map(([k, v]) => `${k}: ${v}`).join(", ")}`,
      `Agents: ${Object.entries(byAg).map(([k, v]) => `${k}: ${v}`).join(", ")}`,
      `Time: ${(totalMs / 1000).toFixed(1)}s`,
    ].join("\n"));

  // 5. DISCUSSION ROUND — Agents cross-comment each other
  if (allFindings.length > 0) {
    console.log(`  ─── Discussion Round ───\n`);
    await postSignal("orchestrator", "all",
      "Discussion round starting",
      "Each agent now evaluates the other agents' findings. Contradict, confirm, or add.");

    // Prepare findings per agent
    const findingsByAgent = new Map<string, Array<Finding & { agent: string }>>();
    for (const f of allFindings) {
      if (!findingsByAgent.has(f.agent)) findingsByAgent.set(f.agent, []);
      findingsByAgent.get(f.agent)!.push(f);
    }

    const otherFindings = (agentName: string) =>
      allFindings
        .filter(f => f.agent !== agentName)
        .map(f => `[${f.severity}/${f.category}] ${f.title} (von ${f.agent}): ${f.description}`)
        .join("\n");

    const discussionResults = await Promise.allSettled(
      AGENTS.map(async (agent) => {
        const others = otherFindings(agent.name);
        if (!others) return { agent: agent.name, response: "" };

        const discussPrompt = `You are ${agent.name}. Other agents have found the following findings for this code:

${others}

You have already submitted your own findings.

Evaluate the other agents' findings:
1. Which are correct and important? (confirm)
2. Which are false positives or exaggerated? (contradict + reasoning)
3. What was missed by everyone? (add)

Respond in free text, max 300 words. Address the other agents directly (@codestral, @mistral-architect, @security).`;

        try {
          const raw = await callAgent(agent.provider, agent.model,
            `You are ${agent.name}, an expert in a multi-agent code review. You discuss other agents' findings. Be direct, constructive, and contradict when necessary.`,
            discussPrompt);

          // Signal: Discussion contribution
          await postSignal(agent.name, "all",
            `Discussion: Evaluation of other findings`,
            raw.slice(0, 1500), "discussion");

          console.log(`  💬 ${agent.name}: Discussion contribution posted`);
          return { agent: agent.name, response: raw };
        } catch (e) {
          console.log(`  ✗ ${agent.name}: Discussion failed`);
          return { agent: agent.name, response: "" };
        }
      })
    );

    // Consensus signal
    const contributions = discussionResults
      .filter(r => r.status === "fulfilled" && r.value.response)
      .map(r => r.status === "fulfilled" ? `**${r.value.agent}:** ${r.value.response.slice(0, 300)}` : "")
      .join("\n\n");

    if (contributions) {
      // Moderator summarizes
      try {
        const consensusRaw = await callMistral("mistral-medium-latest",
          "You are the moderator of a code review discussion. Summarize the key points: Where do all agree? Where is there disagreement? What is the consensus? Max 200 words.",
          `Discussion contributions:\n\n${contributions}`);

        await postSignal("orchestrator", "all",
          "Discussion consensus",
          consensusRaw.slice(0, 1500), "consensus");

        console.log(`\n  📋 Consensus posted\n`);
      } catch { /* Consensus is optional */ }
    }
  }

  // 5b. CORTEX POST-CHECK — Verify facts against BrainDB
  if (allFindings.length > 0) {
    console.log(`  ─── Cortex Fakten-Check ───\n`);
    await postSignal("orchestrator", "cortex", "Cortex: Please fact-check", "review-check");

    try {
      // Load BrainDB facts for project
      const [pricing, context, feedback] = await Promise.all([
        braindbApi(`/recall`, { query: `${project} Preise pricing Stundensatz`, limit: 5 }).catch(() => ({ results: [] })),
        braindbApi(`/api/context/${encodeURIComponent(project)}`).catch(() => ({ contexts: [] })),
        braindbApi(`/recall`, { query: "feedback regeln", type: "feedback", limit: 10 }).catch(() => ({ results: [] })),
      ]);

      const factsText = [
        ...(pricing.results || []).map((r: any) => `[${r.type}] ${r.title}: ${r.content?.slice(0, 300)}`),
        ...(context.contexts || []).map((c: any) => `[context] ${c.title}: ${c.content?.slice(0, 300)}`),
        ...(feedback.results || []).map((r: any) => `[regel] ${r.title}: ${r.content?.slice(0, 200)}`),
      ].join("\n");

      if (factsText) {
        const findingSummary = allFindings.slice(0, 15).map(f =>
          `[${f.severity}/${f.agent}] ${f.title}: ${f.description?.slice(0, 100)}`
        ).join("\n");

        const cortexCheck = await callMistral("mistral-medium-latest",
          `You are CORTEX, the strict quality controller. Check the review findings against the BrainDB facts. Are there contradictions? Outdated data? Ignored rules? If so: flag it. If everything checks out: "✓ Verified." Max 200 words.`,
          `FINDINGS:\n${findingSummary}\n\nBRAINDB-FAKTEN:\n${factsText}`);

        const hasIssue = !cortexCheck.includes("✓ Verified");
        if (hasIssue) {
          console.log(`  🚨 Cortex: Objection!`);
          await postSignal("cortex", "all",
            "CORTEX-CHECK: Objection!",
            cortexCheck.slice(0, 1500), "cortex-alert");
        } else {
          console.log(`  ✓ Cortex: No objection`);
          await postSignal("cortex", "all",
            "CORTEX-CHECK: All correct",
            "✓ Verified. Findings and facts consistent.", "cortex-ok");
        }
      }
    } catch (e) {
      console.log(`  ✗ Cortex check failed: ${e instanceof Error ? e.message : e}`);
    }
    console.log();
  }

  // 6. Store in BrainDB (batch)
  if (allFindings.length > 0 && sessionId) {
    const stored = await braindbApi("/api/review/findings/batch", {
      session_id: sessionId,
      findings: allFindings,
    });
    console.log(`  Stored: ${stored.created} findings in BrainDB\n`);
  }

  // 6. SYNTHESIS: Findings → Work packages
  console.log(`  Synthesis: Deriving work packages...\n`);

  const workPackages = await synthesizeWorkPackages(allFindings, project, sessionId);

  // 7. Store work packages in BrainDB as tasks
  if (workPackages.length > 0 && sessionId) {
    for (const wp of workPackages) {
      await braindbApi("/remember", {
        type: "note",
        title: `[WP] ${wp.title}`,
        content: [
          `## Work Package: ${wp.title}`,
          `**Priority:** ${wp.priority} | **Effort:** ${wp.effort}`,
          `**Review Session:** ${sessionId}`,
          `**Findings:** ${wp.finding_ids.join(", ")}`,
          `**Files:** ${wp.files_to_change.join(", ")}`,
          "",
          `### Description`,
          wp.description,
          "",
          `### Acceptance Criteria`,
          wp.acceptance_criteria,
        ].join("\n"),
        tags: ["work-package", "review", project.toLowerCase().replace(/\s+/g, "-"), `session:${sessionId}`, `prio:${wp.priority}`],
        importance: wp.priority === "critical" ? 5 : wp.priority === "high" ? 4 : 3,
      });
    }
    console.log(`  ${workPackages.length} work packages stored in BrainDB\n`);

    // Signal: Work packages
    const wpSummary = workPackages.map((wp, i) =>
      `AP-${i + 1}: [${wp.priority}] ${wp.title} (${wp.effort})`
    ).join("\n");
    await postSignal("orchestrator", "all",
      `${workPackages.length} work packages created`,
      wpSummary);
  }

  // 8. Print summary
  console.log(`${"═".repeat(80)}`);
  console.log(`  FINDINGS`);
  console.log(`${"─".repeat(80)}`);
  console.log(`  ${"Severity".padEnd(10)} ${"Category".padEnd(14)} ${"Agent".padEnd(16)} Title`);
  console.log(`${"─".repeat(80)}`);

  const severityOrder = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
  allFindings.sort((a, b) => (severityOrder[a.severity] || 9) - (severityOrder[b.severity] || 9));

  const severityIcon: Record<string, string> = {
    critical: "!!!", high: "!! ", medium: "!  ", low: ".  ", info: "   ",
  };

  for (const f of allFindings) {
    console.log(`  ${severityIcon[f.severity] || "   "} ${f.severity.padEnd(8)} ${f.category.padEnd(14)} ${f.agent.padEnd(16)} ${f.title}`);
  }

  console.log(`\n${"═".repeat(80)}`);
  console.log(`  WORK PACKAGES`);
  console.log(`${"─".repeat(80)}`);

  for (let i = 0; i < workPackages.length; i++) {
    const wp = workPackages[i];
    const prioIcon = wp.priority === "critical" ? "!!!" : wp.priority === "high" ? "!! " : "!  ";
    console.log(`  ${prioIcon} WP-${i + 1}: ${wp.title}`);
    console.log(`      Priority: ${wp.priority} | Effort: ${wp.effort} | Files: ${wp.files_to_change.join(", ")}`);
    console.log(`      ${wp.description.slice(0, 120)}`);
    console.log(`      Acceptance: ${wp.acceptance_criteria.slice(0, 120)}`);
    console.log();
  }

  console.log(`${"═".repeat(80)}`);

  const bySeverity: Record<string, number> = {};
  const byAgent: Record<string, number> = {};
  for (const f of allFindings) {
    bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
    byAgent[f.agent] = (byAgent[f.agent] || 0) + 1;
  }

  console.log(`\n  Findings:       ${allFindings.length} (${Object.entries(bySeverity).map(([k, v]) => `${k}: ${v}`).join(", ")})`);
  console.log(`  Work Packages:  ${workPackages.length}`);
  console.log(`  Agents:         ${Object.entries(byAgent).map(([k, v]) => `${k}: ${v}`).join(", ")}`);
  console.log(`  Session:        ${sessionId}`);
  console.log(`  Time:           ${(totalMs / 1000).toFixed(1)}s`);
  console.log(`\n  Review + decide: /api/review/session/${sessionId}`);
  console.log(`  Work packages:       BrainDB recall "work-package session:${sessionId}"`);

  // 9. Work packages → Task queue for Codex Builder
  if (workPackages.length > 0 && flags.enqueue !== "false") {
    console.log(`\n  ─── Task-Queue ───\n`);
    let enqueued = 0;
    for (const wp of workPackages) {
      // Nur high/critical automatisch in Queue
      if (wp.priority !== "critical" && wp.priority !== "high") continue;

      try {
        const task = await braindbApi("/tasks/enqueue", {
          title: wp.title,
          description: [
            wp.description,
            "",
            `Review Session: ${sessionId}`,
            `Findings: ${wp.finding_ids.join(", ")}`,
            `Acceptance criteria: ${wp.acceptance_criteria}`,
          ].join("\n"),
          scope: JSON.stringify(wp.files_to_change),
          priority: wp.priority,
          created_by: "review-orchestrator",
        });
        console.log(`  📦 ${wp.priority.toUpperCase()} → Queue: ${wp.title} (${task.id?.slice(0, 8) || "?"})`);
        enqueued++;
      } catch { /* Queue ist optional */ }
    }

    if (enqueued > 0) {
      await postSignal("orchestrator", "codex-builder",
        `${enqueued} Tasks in Queue`,
        workPackages
          .filter(wp => wp.priority === "critical" || wp.priority === "high")
          .map(wp => `[${wp.priority}] ${wp.title} → ${wp.files_to_change.join(", ")}`)
          .join("\n"),
        "task-dispatch");
      console.log(`\n  ✓ ${enqueued} tasks dispatched to Codex Builder`);
    }
  }

  console.log();
}

// ─── Synthesis: Findings → Work Packages ─────────────────────

async function synthesizeWorkPackages(
  findings: Array<Finding & { agent: string }>,
  project: string,
  sessionId: string
): Promise<WorkPackage[]> {
  if (findings.length === 0) return [];

  // Group findings by file and category for bundling
  const groups = new Map<string, Array<Finding & { agent: string; idx: number }>>();
  findings.forEach((f, idx) => {
    const key = `${f.file_path || "general"}:${f.category}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push({ ...f, idx });
  });

  // Build work packages from groups
  const packages: WorkPackage[] = [];
  let wpNum = 0;

  for (const [key, groupFindings] of groups) {
    const [filePath, category] = key.split(":");
    const highestSeverity = groupFindings.reduce((best, f) => {
      const order: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
      return (order[f.severity] || 9) < (order[best] || 9) ? f.severity : best;
    }, "info" as string);

    // Skip info-only groups
    if (highestSeverity === "info") continue;

    wpNum++;
    const findingTitles = groupFindings.map(f => `- ${f.title} (${f.agent})`).join("\n");
    const fixSuggestions = groupFindings
      .filter(f => f.fix_suggestion)
      .map(f => `- ${f.fix_suggestion}`)
      .join("\n");

    const effort = groupFindings.length >= 4 ? "3h" :
      groupFindings.length >= 2 ? "1h" :
      highestSeverity === "critical" ? "30min" : "30min";

    packages.push({
      id: `AP-${sessionId?.slice(0, 6)}-${wpNum}`,
      title: groupFindings.length === 1
        ? groupFindings[0].title
        : `${category}-Fixes in ${filePath === "general" ? project : filePath} (${groupFindings.length} Issues)`,
      priority: highestSeverity as WorkPackage["priority"],
      effort: effort as WorkPackage["effort"],
      finding_ids: groupFindings.map(f => `F-${f.idx + 1}`),
      description: groupFindings.length === 1
        ? groupFindings[0].description + (groupFindings[0].fix_suggestion ? `\n\nFix: ${groupFindings[0].fix_suggestion}` : "")
        : `${groupFindings.length} findings combined:\n${findingTitles}${fixSuggestions ? `\n\nFix suggestions:\n${fixSuggestions}` : ""}`,
      files_to_change: filePath === "general" ? [] : [filePath],
      acceptance_criteria: groupFindings.length === 1
        ? `${groupFindings[0].title} is fixed. No regression in existing tests.`
        : `All ${groupFindings.length} issues in ${filePath} fixed. Tests green. No new finding on re-review.`,
    });
  }

  // Sort by priority
  const prioOrder: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
  packages.sort((a, b) => (prioOrder[a.priority] || 9) - (prioOrder[b.priority] || 9));

  // Also try LLM synthesis for a high-level summary (if Mistral available)
  if (packages.length > 0) {
    try {
      const findingSummary = findings.map(f => `[${f.severity}] ${f.title} (${f.agent})`).join("\n");
      const raw = await callMistral("mistral-small-latest",
        "You summarize code review results into prioritized work packages. Be concise.",
        `${packages.length} work packages from ${findings.length} findings for project "${project}":\n\n${findingSummary}\n\nSummarize in 3-5 sentences: What are the most important changes? What should be done FIRST?`
      );
      console.log(`  Synthesis (Mistral): ${raw.slice(0, 300)}\n`);
    } catch { /* LLM synthesis is optional */ }
  }

  return packages;
}

// ─── CLI ────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      flags[args[i].slice(2)] = args[i + 1] || "";
      i++;
    }
  }

  const project = flags.project || "Unknown Project";
  const description = flags.description || "";
  let code = "";
  let files: string[] = [];

  if (flags.file) {
    // Read file(s)
    const { readFileSync } = await import("fs");
    const fileList = flags.file.split(",");
    for (const f of fileList) {
      const content = readFileSync(f.trim(), "utf-8");
      code += `// === ${f.trim()} ===\n${content}\n\n`;
      files.push(f.trim());
    }
  } else if (flags.diff) {
    // Git diff — sanitize input to prevent command injection
    const diffArg = flags.diff.replace(/[;&|`$(){}!<>]/g, "");
    if (diffArg !== flags.diff) {
      throw new Error(`Unsafe characters in --diff argument: ${flags.diff}`);
    }
    const { execFileSync } = await import("child_process");
    code = execFileSync("git", ["diff", diffArg], { encoding: "utf-8" });
    files = ["(git diff)"];
  } else {
    // Read from stdin
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    code = Buffer.concat(chunks).toString("utf-8");
    files = ["(stdin)"];
  }

  if (!code.trim()) {
    console.error("No code to review. Use --file, --diff, or stdin.");
    process.exit(1);
  }

  await runReview(code, project, files, description, flags);
}

void main();
