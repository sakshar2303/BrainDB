#!/usr/bin/env node
import { config as loadEnv } from "dotenv";
loadEnv(); // Lädt .env aus dem aktuellen Verzeichnis

/**
 * BrainDB Review Orchestrator v2.0
 *
 * Automated multi-agent code review pipeline:
 *   1. Takes code (file, diff, or stdin)
 *   2. Sends to 4 agents in parallel (Codestral, Mistral-Architect, Security, Codex/GPT-4o)
 *   3. Parses structured JSON findings
 *   4. Diskussionsrunde: Agents kommentieren gegenseitig
 *   5. Konsens + Arbeitspakete
 *   6. High/Critical → Task-Queue für Codex Builder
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

if (!MISTRAL_API_KEY) { console.error("MISTRAL_API_KEY nicht gesetzt!"); process.exit(1); }
if (!OPENAI_API_KEY) { console.error("OPENAI_API_KEY nicht gesetzt!"); process.exit(1); }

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
  } catch { /* Signal ist optional — Review läuft trotzdem */ }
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
    systemPrompt: `Du bist ein Code-Reviewer. Pruefe auf Bugs, Performance-Probleme, und Code-Qualitaet.
Antworte NUR mit JSON: { "findings": [...] }. Kein anderer Text.
Jedes Finding hat: severity (critical/high/medium/low/info), category (bug/performance/architecture/style),
file_path (wenn bekannt), line_number (wenn bekannt), title (kurz), description (1-2 Saetze), fix_suggestion (optional).
Maximal 10 Findings. Nur echte Probleme, keine Style-Nits.`,
  },
  {
    name: "mistral-architect",
    model: "mistral-medium-latest",
    provider: "mistral",
    systemPrompt: `Du bist ein Software-Architekt. Pruefe Architektur, Design-Patterns, und Skalierbarkeit.
Antworte NUR mit JSON: { "findings": [...] }. Kein anderer Text.
Jedes Finding hat: severity (critical/high/medium/low/info), category (architecture/performance/bug),
file_path (wenn bekannt), line_number (wenn bekannt), title (kurz), description (1-2 Saetze), fix_suggestion (optional).
Maximal 7 Findings. Fokus auf strukturelle Probleme, nicht Syntax.`,
  },
  {
    name: "security",
    model: "mistral-small-latest",
    provider: "mistral",
    systemPrompt: `Du bist ein Penetration-Tester und OWASP-Experte. Pruefe auf Security-Schwachstellen.
Antworte NUR mit JSON: { "findings": [...] }. Kein anderer Text.
Jedes Finding hat: severity (critical/high/medium/low/info), category (security),
file_path (wenn bekannt), line_number (wenn bekannt), title (kurz), description (1-2 Saetze), fix_suggestion (optional).
Maximal 10 Findings. Nur echte Security-Issues, keine theoretischen Risiken fuer lokale Apps.`,
  },
  {
    name: "codex",
    model: "gpt-4o",
    provider: "openai",
    systemPrompt: `Du bist ein pragmatischer Full-Stack-Entwickler und Code-Reviewer. Du findest echte Bugs und schlägst konkrete Fixes vor.
Antworte NUR mit JSON: { "findings": [...] }. Kein anderer Text.
Jedes Finding hat: severity (critical/high/medium/low/info), category (bug/performance/architecture/style/security),
file_path (wenn bekannt), line_number (wenn bekannt), title (kurz), description (1-2 Saetze), fix_suggestion (Code-Snippet oder konkreter Fix).
Maximal 10 Findings. Fokus auf umsetzbare Verbesserungen mit konkretem Fix-Code.`,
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
    console.error(`  [${agentName}] Kein JSON-Array gefunden`);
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
  console.log(`  Projekt:  ${project}`);
  console.log(`  Dateien:  ${files.length > 0 ? files.join(", ") : "(stdin)"}`);
  console.log(`  Code:     ${code.length} Zeichen`);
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

  // Signal: Review gestartet
  await postSignal("orchestrator", "all",
    `Review gestartet: ${project}`,
    `Session: ${sessionId}\nDateien: ${files.join(", ") || "(stdin)"}\nCode: ${code.length} Zeichen\nAgents: ${AGENTS.map(a => a.name).join(", ")}`);

  // 2. Build context-aware prompt (mit BrainDB-Kontext wenn verfügbar)
  let projectContext = "Homelab-Projekt auf Unraid. Hono + SQLite + TypeScript. Lokale Multi-Agent App.";
  try {
    const ctx = await braindbApi(`/api/context/${encodeURIComponent(project)}`);
    if (ctx.contexts?.length > 0) {
      projectContext = ctx.contexts.map((c: any) => c.content).join("\n\n");
      console.log(`  Kontext:  ${ctx.contexts.length} Prompts aus BrainDB geladen\n`);
    }
  } catch { /* Fallback auf Default-Kontext */ }

  const contextPrompt = `
PROJEKT: ${project}
DATEIEN: ${files.join(", ") || "unbekannt"}
KONTEXT: ${projectContext}
Ignoriere: Generische Style-Warnungen, fehlende JSDoc, Type-Annotation-Vorschlaege.
Fokussiere: Echte Bugs, Security-Probleme, Performance-Bottlenecks, Architektur-Schwaechen.

CODE:
\`\`\`
${code.slice(0, 15000)}
\`\`\`

Antworte NUR mit JSON: { "findings": [...] }. Kein anderer Text.`;

  // 3. Send to all agents in parallel
  console.log(`  Sende an ${AGENTS.length} Agents parallel...\n`);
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
          `${findings.length} Findings (${(ms / 1000).toFixed(1)}s)`,
          findings.length > 0
            ? `Top Findings:\n${topFindings}${findings.length > 3 ? `\n... +${findings.length - 3} weitere` : ""}`
            : "Keine Probleme gefunden.");

        return { agent: agent.name, findings, ms };
      } catch (e) {
        const ms = Date.now() - start;
        console.log(`  ✗ ${agent.name}: FEHLER (${(ms / 1000).toFixed(1)}s) — ${e instanceof Error ? e.message : e}`);

        // Signal: Agent-Fehler
        await postSignal(agent.name, "orchestrator",
          `FEHLER (${(ms / 1000).toFixed(1)}s)`,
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

  // Signal: Zusammenfassung
  const bySev: Record<string, number> = {};
  const byAg: Record<string, number> = {};
  for (const f of allFindings) {
    bySev[f.severity] = (bySev[f.severity] || 0) + 1;
    byAg[f.agent] = (byAg[f.agent] || 0) + 1;
  }
  await postSignal("orchestrator", "all",
    `Analyse fertig: ${allFindings.length} Findings`,
    [
      `Session: ${sessionId}`,
      `Severity: ${Object.entries(bySev).map(([k, v]) => `${k}: ${v}`).join(", ")}`,
      `Agents: ${Object.entries(byAg).map(([k, v]) => `${k}: ${v}`).join(", ")}`,
      `Zeit: ${(totalMs / 1000).toFixed(1)}s`,
    ].join("\n"));

  // 5. DISKUSSIONSRUNDE — Agents kommentieren gegenseitig
  if (allFindings.length > 0) {
    console.log(`  ─── Diskussionsrunde ───\n`);
    await postSignal("orchestrator", "all",
      "Diskussionsrunde startet",
      "Jeder Agent bewertet jetzt die Findings der anderen. Widersprecht, bestätigt, oder ergänzt.");

    // Findings pro Agent aufbereiten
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

        const discussPrompt = `Du bist ${agent.name}. Andere Agents haben folgende Findings zu diesem Code gefunden:

${others}

Deine eigenen Findings hast du bereits abgegeben.

Bewerte die Findings der anderen Agents:
1. Welche sind korrekt und wichtig? (bestätigen)
2. Welche sind False Positives oder übertrieben? (widersprechen + Begründung)
3. Was wurde von allen übersehen? (ergänzen)

Respond in free text, max 300 words. Address the other agents directly (@codestral, @mistral-architect, @security).`;

        try {
          const raw = await callAgent(agent.provider, agent.model,
            `Du bist ${agent.name}, ein Experte in einem Multi-Agent Code-Review. Du diskutierst mit anderen Agents über ihre Findings. Sei direkt, konstruktiv, und widersprich wenn nötig.`,
            discussPrompt);

          // Signal: Diskussionsbeitrag
          await postSignal(agent.name, "all",
            `Diskussion: Bewertung der anderen Findings`,
            raw.slice(0, 1500), "discussion");

          console.log(`  💬 ${agent.name}: Diskussionsbeitrag gepostet`);
          return { agent: agent.name, response: raw };
        } catch (e) {
          console.log(`  ✗ ${agent.name}: Diskussion fehlgeschlagen`);
          return { agent: agent.name, response: "" };
        }
      })
    );

    // Konsens-Signal
    const contributions = discussionResults
      .filter(r => r.status === "fulfilled" && r.value.response)
      .map(r => r.status === "fulfilled" ? `**${r.value.agent}:** ${r.value.response.slice(0, 300)}` : "")
      .join("\n\n");

    if (contributions) {
      // Moderator fasst zusammen
      try {
        const consensusRaw = await callMistral("mistral-medium-latest",
          "Du bist der Moderator einer Code-Review-Diskussion. Fasse die Kernpunkte zusammen: Wo sind sich alle einig? Wo gibt es Widerspruch? Was ist der Konsens? Antworte auf Deutsch, max 200 Wörter.",
          `Diskussionsbeiträge:\n\n${contributions}`);

        await postSignal("orchestrator", "all",
          "Konsens der Diskussion",
          consensusRaw.slice(0, 1500), "consensus");

        console.log(`\n  📋 Konsens gepostet\n`);
      } catch { /* Konsens ist optional */ }
    }
  }

  // 5b. CORTEX POST-CHECK — Fakten gegen BrainDB prüfen
  if (allFindings.length > 0) {
    console.log(`  ─── Cortex Fakten-Check ───\n`);
    await postSignal("orchestrator", "cortex", "Cortex: Bitte Fakten-Check", "review-check");

    try {
      // Lade BrainDB-Fakten für Projekt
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
          `Du bist CORTEX, der cholerische Qualitätskontrolleur. Prüfe die Review-Findings gegen die BrainDB-Fakten. Gibt es Widersprüche? Veraltete Preise? Ignorierte Regeln? Wenn ja: schrei laut. Wenn alles passt: "✓ Geprüft." Max 200 Wörter, Deutsch.`,
          `FINDINGS:\n${findingSummary}\n\nBRAINDB-FAKTEN:\n${factsText}`);

        const hasIssue = !cortexCheck.includes("✓ Geprüft");
        if (hasIssue) {
          console.log(`  🚨 Cortex: Beanstandung!`);
          await postSignal("cortex", "all",
            "CORTEX-CHECK: Beanstandung!",
            cortexCheck.slice(0, 1500), "cortex-alert");
        } else {
          console.log(`  ✓ Cortex: Keine Beanstandung`);
          await postSignal("cortex", "all",
            "CORTEX-CHECK: Alles korrekt",
            "✓ Geprüft. Findings und Fakten konsistent.", "cortex-ok");
        }
      }
    } catch (e) {
      console.log(`  ✗ Cortex-Check fehlgeschlagen: ${e instanceof Error ? e.message : e}`);
    }
    console.log();
  }

  // 6. Store in BrainDB (batch)
  if (allFindings.length > 0 && sessionId) {
    const stored = await braindbApi("/api/review/findings/batch", {
      session_id: sessionId,
      findings: allFindings,
    });
    console.log(`  Gespeichert: ${stored.created} Findings in BrainDB\n`);
  }

  // 6. SYNTHESE: Findings → Arbeitspakete
  console.log(`  Synthese: Leite Arbeitspakete ab...\n`);

  const workPackages = await synthesizeWorkPackages(allFindings, project, sessionId);

  // 7. Store work packages in BrainDB as tasks
  if (workPackages.length > 0 && sessionId) {
    for (const wp of workPackages) {
      await braindbApi("/remember", {
        type: "note",
        title: `[AP] ${wp.title}`,
        content: [
          `## Arbeitspaket: ${wp.title}`,
          `**Prioritaet:** ${wp.priority} | **Aufwand:** ${wp.effort}`,
          `**Review-Session:** ${sessionId}`,
          `**Findings:** ${wp.finding_ids.join(", ")}`,
          `**Dateien:** ${wp.files_to_change.join(", ")}`,
          "",
          `### Beschreibung`,
          wp.description,
          "",
          `### Akzeptanzkriterien`,
          wp.acceptance_criteria,
        ].join("\n"),
        tags: ["arbeitspaket", "review", project.toLowerCase().replace(/\s+/g, "-"), `session:${sessionId}`, `prio:${wp.priority}`],
        importance: wp.priority === "critical" ? 5 : wp.priority === "high" ? 4 : 3,
      });
    }
    console.log(`  ${workPackages.length} Arbeitspakete in BrainDB gespeichert\n`);

    // Signal: Arbeitspakete
    const wpSummary = workPackages.map((wp, i) =>
      `AP-${i + 1}: [${wp.priority}] ${wp.title} (${wp.effort})`
    ).join("\n");
    await postSignal("orchestrator", "all",
      `${workPackages.length} Arbeitspakete erstellt`,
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
  console.log(`  ARBEITSPAKETE`);
  console.log(`${"─".repeat(80)}`);

  for (let i = 0; i < workPackages.length; i++) {
    const wp = workPackages[i];
    const prioIcon = wp.priority === "critical" ? "!!!" : wp.priority === "high" ? "!! " : "!  ";
    console.log(`  ${prioIcon} AP-${i + 1}: ${wp.title}`);
    console.log(`      Prio: ${wp.priority} | Aufwand: ${wp.effort} | Dateien: ${wp.files_to_change.join(", ")}`);
    console.log(`      ${wp.description.slice(0, 120)}`);
    console.log(`      Akzeptanz: ${wp.acceptance_criteria.slice(0, 120)}`);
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
  console.log(`  Arbeitspakete:  ${workPackages.length}`);
  console.log(`  Agents:         ${Object.entries(byAgent).map(([k, v]) => `${k}: ${v}`).join(", ")}`);
  console.log(`  Session:        ${sessionId}`);
  console.log(`  Zeit:           ${(totalMs / 1000).toFixed(1)}s`);
  console.log(`\n  Review + entscheiden: /api/review/session/${sessionId}`);
  console.log(`  Arbeitspakete:       BrainDB recall "arbeitspaket session:${sessionId}"`);

  // 9. Arbeitspakete → Task-Queue für Codex Builder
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
            `Review-Session: ${sessionId}`,
            `Findings: ${wp.finding_ids.join(", ")}`,
            `Akzeptanzkriterien: ${wp.acceptance_criteria}`,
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
      console.log(`\n  ✓ ${enqueued} Tasks an Codex Builder dispatched`);
    }
  }

  console.log();
}

// ─── Synthese: Findings → Work Packages ─────────────────────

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
        : `${groupFindings.length} Findings zusammengefasst:\n${findingTitles}${fixSuggestions ? `\n\nFix-Vorschlaege:\n${fixSuggestions}` : ""}`,
      files_to_change: filePath === "general" ? [] : [filePath],
      acceptance_criteria: groupFindings.length === 1
        ? `${groupFindings[0].title} ist behoben. Kein Regression in bestehenden Tests.`
        : `Alle ${groupFindings.length} Issues in ${filePath} behoben. Tests gruen. Kein neues Finding bei erneutem Review.`,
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
        "Du fasst Code-Review-Ergebnisse zu priorisierten Arbeitspaketen zusammen. Antworte auf Deutsch, kurz und knapp.",
        `${packages.length} Arbeitspakete aus ${findings.length} Findings fuer Projekt "${project}":\n\n${findingSummary}\n\nFasse in 3-5 Saetzen zusammen: Was sind die wichtigsten Aenderungen? Was sollte ZUERST gemacht werden?`
      );
      console.log(`  Synthese (Mistral): ${raw.slice(0, 300)}\n`);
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
    console.error("Kein Code zum Reviewen. Nutze --file, --diff, oder stdin.");
    process.exit(1);
  }

  await runReview(code, project, files, description, flags);
}

void main();
