/**
 * Inception Knowledge Agent — Naechtlicher Self-Learning Agent fuer BrainDB
 *
 * Pipeline: Memory-Selektion → Pre-Gate (14B/Mistral) → Query-Gen (14B/Mistral) → Web-Search (SearXNG)
 *           → Fact-Check (Mistral) → Contradiction Check → Finding Storage (Transaction) → Graph Enrichment
 *
 * Referenz: KONZEPT_INCEPTION_KNOWLEDGE.md
 */

import type BetterSqlite3 from "better-sqlite3";
type Database = BetterSqlite3.Database;

// ─── Types ─────────────────────────────────────────────────────

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  engine: string;
}

export interface InceptionFinding {
  type: "confirmation" | "update" | "contradiction" | "new_knowledge";
  summary: string;
  detail: string;
  source_urls: string[];
  relevance: number;
}

export interface FactCheckResult {
  validation_status: "confirmed" | "outdated" | "partially_wrong" | "unverifiable";
  confidence: number;
  findings: InceptionFinding[];
  suggested_update: string | null;
}

export interface InceptionResult {
  run_id: number;
  memories_selected: number;
  memories_checked: number;
  findings_created: number;
  contradictions_found: number;
  graph_links_added: number;
  cost_estimate_eur: number;
  duration_ms: number;
  errors: string[];
}

export interface InceptionOptions {
  maxMemories?: number;
  maxDepth?: number;
  dryRun?: boolean;
  searxngUrl?: string;
  ollamaUrl?: string;
  mistralApiKey?: string;
  /** Wenn true: Pre-Gate und Query-Gen nutzen Mistral statt Ollama (GPU-PC offline) */
  ollamaFallbackToMistral?: boolean;
}

interface MemoryRow {
  id: string;
  type: string;
  title: string;
  content: string;
  tags: string;
  importance: number;
  inception_checked_at: string | null;
  inception_depth: number;
}

// ─── Constants ─────────────────────────────────────────────────

const DEFAULT_MAX_MEMORIES = 20;
const DEFAULT_MAX_DEPTH = 1;
const DEFAULT_SEARXNG_URL = "http://localhost:8888";
const DEFAULT_OLLAMA_URL = "http://localhost:11434";
const OLLAMA_MODEL = process.env.INCEPTION_MODEL || "qwen2.5:14b-instruct-q4_K_M";
const MISTRAL_MODEL = "mistral-small-latest";
const MISTRAL_API_URL = "https://api.mistral.ai/v1/chat/completions";
const MAX_FINDINGS_PER_MEMORY = 3;
const MAX_FINDING_IMPORTANCE = 4;
const MISTRAL_COST_PER_CALL = 0.001; // EUR
const FINDING_RELEVANCE_THRESHOLD = 3;
const OLLAMA_TIMEOUT_MS = 120_000; // 2 min for 14B model
const MISTRAL_TIMEOUT_MS = 30_000;
const SEARXNG_TIMEOUT_MS = 15_000;

// ─── Helper: Ollama Health Check ──────────────────────────────

async function checkOllamaHealth(ollamaUrl: string): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    const response = await fetch(`${ollamaUrl}/api/tags`, {
      method: "GET",
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

// ─── Helper: Unified LLM Call (Ollama with Mistral Fallback) ──

async function callLLM(
  prompt: string,
  ollamaUrl: string,
  mistralApiKey: string | undefined,
  ollamaAvailable: boolean
): Promise<{ text: string; usedMistral: boolean }> {
  if (ollamaAvailable) {
    return { text: await callOllama14B(prompt, ollamaUrl), usedMistral: false };
  }
  if (mistralApiKey) {
    return { text: await callMistral(prompt, MISTRAL_MODEL, mistralApiKey), usedMistral: true };
  }
  throw new Error("No LLM available: GPU-PC offline and no Mistral API key");
}

// ─── Helper: Ollama 14B ────────────────────────────────────────

async function callOllama14B(prompt: string, ollamaUrl: string): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), OLLAMA_TIMEOUT_MS);

  try {
    const response = await fetch(`${ollamaUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        messages: [{ role: "user", content: prompt }],
        stream: false,
        options: { temperature: 0.3 },
      }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "unknown");
      throw new Error(`Ollama ${response.status}: ${errText}`);
    }

    const data = (await response.json()) as any;
    return data.message?.content?.trim() ?? "";
  } finally {
    clearTimeout(timeout);
  }
}

// ─── Helper: Mistral API ──────────────────────────────────────

async function callMistral(prompt: string, model: string, apiKey: string): Promise<string> {
  if (!apiKey) {
    throw new Error("MISTRAL_API_KEY not set — cannot call Mistral API");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), MISTRAL_TIMEOUT_MS);

  try {
    const response = await fetch(MISTRAL_API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        temperature: 0.3,
      }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "unknown");
      throw new Error(`Mistral ${response.status}: ${errText}`);
    }

    const data = (await response.json()) as any;
    return data.choices?.[0]?.message?.content?.trim() ?? "";
  } finally {
    clearTimeout(timeout);
  }
}

// ─── Helper: SearXNG Search ──────────────────────────────────

async function searchSearXNG(query: string, searxngUrl: string): Promise<SearchResult[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SEARXNG_TIMEOUT_MS);

  try {
    const params = new URLSearchParams({
      q: query,
      format: "json",
      categories: "general,it",
      language: "de",
      pageno: "1",
      engines: "google,duckduckgo,wikipedia,github",
    });

    const response = await fetch(`${searxngUrl}/search?${params.toString()}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "unknown");
      throw new Error(`SearXNG ${response.status}: ${errText}`);
    }

    const data = (await response.json()) as any;
    const results: SearchResult[] = (data.results || []).slice(0, 5).map((r: any) => ({
      title: r.title || "",
      url: r.url || "",
      snippet: (r.content || "").slice(0, 300),
      engine: r.engine || "unknown",
    }));

    return results;
  } finally {
    clearTimeout(timeout);
  }
}

// ─── Pre-Gate: Lohnt sich Recherche? ─────────────────────────

async function preGate(
  memory: MemoryRow,
  ollamaUrl: string,
  mistralApiKey: string | undefined,
  ollamaAvailable: boolean
): Promise<{ worth: boolean; reason: string; usedMistral: boolean }> {
  const prompt = `Analysiere diese Memory und entscheide: Lohnt sich eine Internet-Recherche?

Titel: ${memory.title}
Typ: ${memory.type}
Inhalt (gekuerzt): ${memory.content.slice(0, 500)}

Antworte NUR mit JSON: {"worth_researching": true, "reason": "kurze Begruendung"}
oder: {"worth_researching": false, "reason": "kurze Begruendung"}

Kriterien fuer "true":
- Enthaelt technische Fakten die sich aendern koennten (Versionen, Ports, URLs)
- Referenziert Standards/Normen die aktualisiert werden
- Beschreibt Best Practices die veralten koennten
- Enthaelt Behauptungen die ueberpruefbar sind

Kriterien fuer "false":
- Rein interne Entscheidung (z.B. "Wir nutzen Bun statt Node")
- Persoenliche Notiz ohne externe Fakten
- Bereits als "verified" markiert UND juenger als 14 Tage`;

  try {
    const llmResult = await callLLM(prompt, ollamaUrl, mistralApiKey, ollamaAvailable);
    const jsonMatch = llmResult.text.match(/\{[\s\S]*?\}/);
    if (!jsonMatch) {
      console.log(`[inception] Pre-gate parse failed for "${memory.title}", defaulting to worth=true`);
      return { worth: true, reason: "JSON parse failed — defaulting to research", usedMistral: llmResult.usedMistral };
    }
    const parsed = JSON.parse(jsonMatch[0]);
    return {
      worth: parsed.worth_researching === true,
      reason: parsed.reason || "no reason given",
      usedMistral: llmResult.usedMistral,
    };
  } catch (err: any) {
    console.error(`[inception] Pre-gate error for "${memory.title}": ${err.message}`);
    // On error, skip this memory rather than waste API calls
    return { worth: false, reason: `Pre-gate error: ${err.message}`, usedMistral: false };
  }
}

// ─── Query Generation ─────────────────────────────────────────

async function generateQueries(
  memory: MemoryRow,
  ollamaUrl: string,
  mistralApiKey: string | undefined,
  ollamaAvailable: boolean
): Promise<{ queries: string[]; usedMistral: boolean }> {
  const prompt = `Generiere 2-3 praezise Suchbegriffe fuer eine Internet-Recherche zu dieser Memory.

Titel: ${memory.title}
Typ: ${memory.type}
Inhalt: ${memory.content.slice(0, 800)}

Die Suchbegriffe sollen:
- Fakten in der Memory ueberpruefen (Versionen, Status, URLs)
- Verwandtes Wissen finden (Alternativen, Updates, Best Practices)
- NICHT generisch sein ("was ist X") sondern spezifisch ("X version 2026", "X security advisory")

Antworte NUR mit JSON: {"queries": ["query1", "query2", "query3"]}`;

  try {
    const llmResult = await callLLM(prompt, ollamaUrl, mistralApiKey, ollamaAvailable);
    const jsonMatch = llmResult.text.match(/\{[\s\S]*?\}/);
    if (!jsonMatch) {
      // Fallback: use memory title as search query
      console.log(`[inception] Query-gen parse failed for "${memory.title}", using title as fallback`);
      return { queries: [memory.title], usedMistral: llmResult.usedMistral };
    }
    const parsed = JSON.parse(jsonMatch[0]);
    const queries = Array.isArray(parsed.queries) ? parsed.queries : [];
    return {
      queries: queries.slice(0, 3).filter((q: any) => typeof q === "string" && q.length > 2),
      usedMistral: llmResult.usedMistral,
    };
  } catch (err: any) {
    console.error(`[inception] Query-gen error for "${memory.title}": ${err.message}`);
    return { queries: [memory.title], usedMistral: false };
  }
}

// ─── Fact-Check via Mistral ───────────────────────────────────

async function factCheck(
  memory: MemoryRow,
  searchResults: SearchResult[],
  apiKey: string
): Promise<FactCheckResult> {
  const context = searchResults
    .map((r) => `[${r.title}](${r.url}): ${r.snippet}`)
    .join("\n\n");

  const prompt = `Du bist ein Fact-Checker. Vergleiche die gespeicherte Memory mit den Recherche-Ergebnissen.

## Gespeicherte Memory
Titel: ${memory.title}
Typ: ${memory.type}
Inhalt: ${memory.content.slice(0, 1500)}

## Recherche-Ergebnisse
${context}

Analysiere:
1. Ist die Memory noch korrekt? (confirmed / outdated / partially_wrong / unverifiable)
2. Gibt es neue relevante Informationen?
3. Gibt es Widersprueche?

Antworte als JSON:
{
  "validation_status": "confirmed|outdated|partially_wrong|unverifiable",
  "confidence": 1-5,
  "findings": [
    {
      "type": "confirmation|update|contradiction|new_knowledge",
      "summary": "Was wurde gefunden",
      "detail": "Ausfuehrlichere Erklaerung",
      "source_urls": ["url1", "url2"],
      "relevance": 1-5
    }
  ],
  "suggested_update": "Falls die Memory aktualisiert werden sollte, der vorgeschlagene neue Text (oder null)"
}

Maximal 3 Findings. Nur wirklich relevante Erkenntnisse. Antworte NUR mit JSON, kein Markdown.`;

  const raw = await callMistral(prompt, MISTRAL_MODEL, apiKey);

  // Extract JSON from response (Mistral sometimes wraps in markdown)
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error(`Fact-check JSON parse failed. Raw: ${raw.slice(0, 200)}`);
  }

  const parsed = JSON.parse(jsonMatch[0]) as FactCheckResult;

  // Sanitize and validate
  const validStatuses = ["confirmed", "outdated", "partially_wrong", "unverifiable"];
  if (!validStatuses.includes(parsed.validation_status)) {
    parsed.validation_status = "unverifiable";
  }
  parsed.confidence = Math.max(1, Math.min(5, Math.round(parsed.confidence || 3)));
  parsed.findings = (parsed.findings || []).slice(0, MAX_FINDINGS_PER_MEMORY);
  parsed.suggested_update = parsed.suggested_update || null;

  // Sanitize each finding
  const validTypes = ["confirmation", "update", "contradiction", "new_knowledge"];
  for (const finding of parsed.findings) {
    if (!validTypes.includes(finding.type)) {
      finding.type = "new_knowledge";
    }
    finding.relevance = Math.max(1, Math.min(5, Math.round(finding.relevance || 3)));
    finding.source_urls = Array.isArray(finding.source_urls) ? finding.source_urls : [];
    finding.summary = String(finding.summary || "").slice(0, 200);
    finding.detail = String(finding.detail || "").slice(0, 1000);
  }

  return parsed;
}

// ─── Dedup Check via FTS ──────────────────────────────────────

function isDuplicateFinding(db: Database, title: string): boolean {
  try {
    // Sanitize FTS query: remove special chars that break FTS5 syntax
    const sanitized = title
      .replace(/['"()*:^~{}<>@!\\]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .split(" ")
      .filter((w) => w.length > 2)
      .slice(0, 5)
      .join(" ");

    if (!sanitized) return false;

    const existing = db
      .prepare(
        `SELECT COUNT(*) as cnt FROM memories_fts
         WHERE memories_fts MATCH ?
         AND rowid IN (SELECT rowid FROM memories WHERE type = 'research' AND (expires_at IS NULL OR expires_at > datetime('now')))`
      )
      .get(sanitized) as any;

    return (existing?.cnt || 0) > 0;
  } catch {
    // FTS errors are non-fatal for dedup
    return false;
  }
}

// ─── Memory Selection Query ───────────────────────────────────

function selectMemoryCandidates(db: Database, maxMemories: number): MemoryRow[] {
  return db
    .prepare(
      `SELECT m.id, m.title, m.content, m.type, m.importance, m.tags,
              m.inception_checked_at, m.inception_depth
       FROM memories m
       WHERE m.type IN ('project', 'research', 'lesson', 'reference', 'decision', 'service')
         AND m.importance >= 3
         AND m.dream_status != 'archived'
         AND m.superseded_by IS NULL
         AND (m.expires_at IS NULL OR m.expires_at > datetime('now'))
         AND (m.inception_checked_at IS NULL
              OR m.inception_checked_at < datetime('now', '-30 days'))
       ORDER BY
         CASE
           WHEN m.tags LIKE '%isms%' OR m.tags LIKE '%security%'
                OR m.tags LIKE '%bsi%' OR m.tags LIKE '%iso%' THEN 0
           WHEN m.type = 'decision' THEN 1
           WHEN m.type = 'project' THEN 2
           WHEN m.type = 'lesson' THEN 3
           ELSE 4
         END,
         COALESCE(m.inception_checked_at, '2000-01-01') ASC,
         m.importance DESC
       LIMIT ?`
    )
    .all(maxMemories) as MemoryRow[];
}

// ─── Store Finding as Research Memory ─────────────────────────

function storeFinding(
  db: Database,
  stmts: any,
  finding: InceptionFinding,
  sourceMemoryId: string,
  runId: number,
  depth: number
): string | null {
  // Dedup check
  const findingTitle = `[Inception] ${finding.summary.slice(0, 80)}`;
  if (isDuplicateFinding(db, findingTitle)) {
    console.log(`[inception] Skipping duplicate finding: ${findingTitle.slice(0, 60)}`);
    return null;
  }

  // Relevance threshold
  if (finding.relevance < FINDING_RELEVANCE_THRESHOLD) {
    console.log(`[inception] Skipping low-relevance finding (${finding.relevance}): ${finding.summary.slice(0, 60)}`);
    return null;
  }

  const content =
    `${finding.detail}\n\n` +
    `**Typ:** ${finding.type}\n` +
    `**Quellen:** ${finding.source_urls.join(", ") || "keine"}\n` +
    `**Original-Memory:** ${sourceMemoryId}\n` +
    `**Inception-Tiefe:** ${depth}\n` +
    `**Relevanz:** ${finding.relevance}/5`;

  const tags = JSON.stringify(["inception", `depth-${depth}`, finding.type]);
  const importance = Math.min(finding.relevance, MAX_FINDING_IMPORTANCE);

  const result = stmts.insert.get(
    "research",
    findingTitle,
    content,
    tags,
    importance,
    `inception-run-${runId}`,
    "inception-agent"
  ) as any;

  const newId = result?.id;
  if (!newId) {
    console.error("[inception] Failed to insert finding — no ID returned");
    return null;
  }

  return newId;
}

// ─── Store Inception Finding Record ───────────────────────────

function storeInceptionFinding(
  db: Database,
  runId: number,
  sourceMemoryId: string,
  resultMemoryId: string | null,
  finding: InceptionFinding,
  validationStatus: string,
  confidence: number,
  depth: number
): void {
  db.prepare(
    `INSERT INTO inception_findings
       (inception_run_id, source_memory_id, result_memory_id, finding_type,
        validation_status, confidence, source_urls, depth)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    runId,
    sourceMemoryId,
    resultMemoryId,
    finding.type,
    validationStatus,
    confidence,
    JSON.stringify(finding.source_urls),
    depth
  );
}

// ─── Graph Enrichment ─────────────────────────────────────────

function createGraphLinks(
  db: Database,
  stmts: any,
  sourceMemoryId: string,
  resultMemoryId: string,
  finding: InceptionFinding
): number {
  let linksAdded = 0;

  // Memory-to-Memory relation
  try {
    stmts.addRelation.run(sourceMemoryId, resultMemoryId, "inception_finding");
    linksAdded++;
  } catch {
    // Relation may already exist (UNIQUE constraint)
  }

  // Reverse relation for graph traversal
  try {
    stmts.addRelation.run(resultMemoryId, sourceMemoryId, "validates");
    linksAdded++;
  } catch {
    // Relation may already exist
  }

  return linksAdded;
}

// ─── Contradiction Check ──────────────────────────────────────

function checkContradiction(
  db: Database,
  memory: MemoryRow,
  factCheckResult: FactCheckResult
): boolean {
  if (
    factCheckResult.validation_status === "outdated" ||
    factCheckResult.validation_status === "partially_wrong"
  ) {
    const description =
      "Inception Knowledge hat Widersprueche zur aktuellen Faktenlage gefunden: " +
      factCheckResult.findings.map((f) => f.summary).join("; ");

    const severity = memory.importance >= 4 ? "high" : "medium";

    try {
      db.prepare(
        `INSERT INTO contradictions (memory_a_id, type, description, severity)
         VALUES (?, 'content_conflict', ?, ?)`
      ).run(memory.id, description.slice(0, 1000), severity);

      // Mark memory as having a contradiction
      db.prepare(
        "UPDATE memories SET has_contradiction = TRUE WHERE id = ?"
      ).run(memory.id);

      return true;
    } catch (err: any) {
      console.error(`[inception] Contradiction insert error: ${err.message}`);
      return false;
    }
  }

  return false;
}

// ─── Update inception_checked_at ──────────────────────────────

function updateInceptionStatus(
  db: Database,
  memoryId: string,
  depth: number,
  validationStatus: string
): void {
  db.prepare(
    `UPDATE memories
     SET inception_checked_at = datetime('now'),
         inception_depth = MAX(COALESCE(inception_depth, 0), ?),
         validation_status = ?
     WHERE id = ?`
  ).run(depth, validationStatus, memoryId);
}

// ─── Main: runInception ───────────────────────────────────────

export async function runInception(
  db: Database,
  stmts: any,
  options?: InceptionOptions
): Promise<InceptionResult> {
  const maxMemories = options?.maxMemories ?? DEFAULT_MAX_MEMORIES;
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const dryRun = options?.dryRun ?? false;
  const searxngUrl = options?.searxngUrl ?? DEFAULT_SEARXNG_URL;
  const ollamaUrl = options?.ollamaUrl ?? DEFAULT_OLLAMA_URL;
  const mistralApiKey = options?.mistralApiKey ?? process.env.MISTRAL_API_KEY ?? "";
  let useOllamaFallback = options?.ollamaFallbackToMistral ?? false;
  let ollamaFailCount = 0;

  const startTime = Date.now();
  const errors: string[] = [];

  // ── GPU-PC Health Check ──────────────────────────────────
  const ollamaAvailable = await checkOllamaHealth(ollamaUrl);
  if (!ollamaAvailable) {
    console.log(`[inception] GPU-PC offline — switching to Mistral API fallback`);
    if (!mistralApiKey) {
      console.error(`[inception] GPU-PC offline and no MISTRAL_API_KEY — cannot proceed`);
      return {
        run_id: 0,
        memories_selected: 0,
        memories_checked: 0,
        findings_created: 0,
        contradictions_found: 0,
        graph_links_added: 0,
        cost_estimate_eur: 0,
        duration_ms: Date.now() - startTime,
        errors: ["No LLM available: GPU-PC offline and no Mistral API key"],
      };
    }
  } else {
    console.log(`[inception] GPU-PC online — using Ollama ${OLLAMA_MODEL}`);
  }

  const result: InceptionResult = {
    run_id: 0,
    memories_selected: 0,
    memories_checked: 0,
    findings_created: 0,
    contradictions_found: 0,
    graph_links_added: 0,
    cost_estimate_eur: 0,
    duration_ms: 0,
    errors: [],
  };

  // ── Step 1: Create Inception Run ──────────────────────────

  const run = db
    .prepare("INSERT INTO inception_runs (status) VALUES ('running') RETURNING id")
    .get() as any;
  const runId = run.id;
  result.run_id = runId;
  console.log(`[inception] Run #${runId} started (maxMemories=${maxMemories}, maxDepth=${maxDepth}, dryRun=${dryRun})`);

  try {
    // ── Step 2: Select Memory Candidates ──────────────────────

    const candidates = selectMemoryCandidates(db, maxMemories);
    result.memories_selected = candidates.length;
    console.log(`[inception] Selected ${candidates.length} memory candidates`);

    if (candidates.length === 0) {
      console.log("[inception] No candidates found — completing run");
      db.prepare(
        `UPDATE inception_runs
         SET status = 'completed', completed_at = datetime('now'),
             memories_selected = 0, memories_checked = 0
         WHERE id = ?`
      ).run(runId);
      result.duration_ms = Date.now() - startTime;
      return result;
    }

    // Update run with selection count
    db.prepare("UPDATE inception_runs SET memories_selected = ? WHERE id = ?").run(
      candidates.length,
      runId
    );

    // ── Step 3: Process Each Memory Sequentially ──────────────

    for (const memory of candidates) {
      try {
        console.log(`[inception] Processing: "${memory.title}" (${memory.type}, importance=${memory.importance})`);

        // ── 3a: Pre-Gate ──────────────────────────────────────

        console.log(`[inception]   Pre-gate check...`);
        const gate = await preGate(memory, ollamaUrl, mistralApiKey, ollamaAvailable);
        if (gate.usedMistral) {
          result.cost_estimate_eur += MISTRAL_COST_PER_CALL;
        }

        if (!gate.worth) {
          console.log(`[inception]   Pre-gate: SKIP — ${gate.reason}`);
          // Still mark as checked so we don't re-evaluate for 30 days
          if (!dryRun) {
            updateInceptionStatus(db, memory.id, 0, "unchecked");
          }
          continue;
        }

        console.log(`[inception]   Pre-gate: PASS — ${gate.reason}`);

        // ── 3b: Query Generation ──────────────────────────────

        console.log(`[inception]   Generating search queries...`);
        const queryResult = await generateQueries(memory, ollamaUrl, mistralApiKey, ollamaAvailable);
        const queries = queryResult.queries;
        if (queryResult.usedMistral) {
          result.cost_estimate_eur += MISTRAL_COST_PER_CALL;
        }
        console.log(`[inception]   Generated ${queries.length} queries: ${queries.join(" | ")}`);

        if (queries.length === 0) {
          console.log(`[inception]   No queries generated — skipping`);
          if (!dryRun) {
            updateInceptionStatus(db, memory.id, 0, "unchecked");
          }
          continue;
        }

        // ── 3c: Web Search ────────────────────────────────────

        console.log(`[inception]   Searching web...`);
        const allSearchResults: SearchResult[] = [];

        for (const query of queries) {
          try {
            const results = await searchSearXNG(query, searxngUrl);
            console.log(`[inception]     "${query}" → ${results.length} results`);
            allSearchResults.push(...results);
          } catch (err: any) {
            console.error(`[inception]     Search error for "${query}": ${err.message}`);
            errors.push(`Search error (${memory.id}): ${err.message}`);
          }
        }

        // Deduplicate search results by URL
        const seenUrls = new Set<string>();
        const uniqueResults = allSearchResults.filter((r) => {
          if (seenUrls.has(r.url)) return false;
          seenUrls.add(r.url);
          return true;
        });

        console.log(`[inception]   ${uniqueResults.length} unique search results`);

        if (uniqueResults.length === 0) {
          console.log(`[inception]   No search results — marking as unverifiable`);
          if (!dryRun) {
            updateInceptionStatus(db, memory.id, maxDepth, "unverifiable");
          }
          result.memories_checked++;
          continue;
        }

        // ── 3d: Fact-Check via Mistral ────────────────────────

        console.log(`[inception]   Fact-checking via Mistral...`);
        let factCheckResult: FactCheckResult;

        try {
          factCheckResult = await factCheck(memory, uniqueResults, mistralApiKey);
          result.cost_estimate_eur += MISTRAL_COST_PER_CALL;
          console.log(
            `[inception]   Fact-check: status=${factCheckResult.validation_status}, confidence=${factCheckResult.confidence}, findings=${factCheckResult.findings.length}`
          );
        } catch (err: any) {
          console.error(`[inception]   Fact-check error: ${err.message}`);
          errors.push(`Fact-check error (${memory.id}): ${err.message}`);
          if (!dryRun) {
            updateInceptionStatus(db, memory.id, 0, "unverifiable");
          }
          result.memories_checked++;
          continue;
        }

        if (dryRun) {
          console.log(`[inception]   DRY RUN — would store ${factCheckResult.findings.length} findings`);
          result.memories_checked++;
          continue;
        }

        // ── 3e: Contradiction Check BEFORE Storage ─────────

        const hasContradiction = checkContradiction(db, memory, factCheckResult);
        if (hasContradiction) {
          result.contradictions_found++;
          console.log(`[inception]   CONTRADICTION detected for "${memory.title}"`);
        }

        // Determine if findings should be tagged as contradicting existing knowledge
        const contradictionSeverity = memory.importance >= 4 ? "high" : "medium";
        const shouldTagContradiction = hasContradiction && contradictionSeverity === "high";

        // ── 3f: Store Findings (in transaction) ──────────────

        const memoryFindingsResult = db.transaction(() => {
          let findingsStoredForMemory = 0;
          let findingsCreated = 0;
          let graphLinksAdded = 0;

          for (const finding of factCheckResult.findings) {
            if (findingsStoredForMemory >= MAX_FINDINGS_PER_MEMORY) {
              console.log(`[inception]   Max findings per memory reached (${MAX_FINDINGS_PER_MEMORY})`);
              break;
            }

            // Confidence gate: only store if confidence >= 2
            if (factCheckResult.confidence < 2) {
              console.log(`[inception]   Confidence too low (${factCheckResult.confidence}) — skipping finding`);
              continue;
            }

            // If high-severity contradiction, tag the finding
            if (shouldTagContradiction && (
              factCheckResult.validation_status === "outdated" ||
              factCheckResult.validation_status === "partially_wrong"
            )) {
              // Add contradicts-existing tag to finding before storage
              const originalSummary = finding.summary;
              finding.summary = `[contradicts-existing] ${originalSummary}`;
            }

            const newMemoryId = storeFinding(db, stmts, finding, memory.id, runId, maxDepth);

            // If tagged, also update the tags in the stored memory
            if (shouldTagContradiction && newMemoryId) {
              try {
                const existingMem = db.prepare("SELECT tags FROM memories WHERE id = ?").get(newMemoryId) as any;
                if (existingMem) {
                  const tags = JSON.parse(existingMem.tags || "[]");
                  tags.push("contradicts-existing");
                  db.prepare("UPDATE memories SET tags = ? WHERE id = ?").run(JSON.stringify(tags), newMemoryId);
                }
              } catch {
                // Non-fatal: tag update failed
              }
            }

            // Always record in inception_findings table
            storeInceptionFinding(
              db,
              runId,
              memory.id,
              newMemoryId,
              finding,
              factCheckResult.validation_status,
              factCheckResult.confidence,
              maxDepth
            );

            if (newMemoryId) {
              findingsStoredForMemory++;
              findingsCreated++;

              // ── Graph Links ─────────────────────────────

              const linksAdded = createGraphLinks(db, stmts, memory.id, newMemoryId, finding);
              graphLinksAdded += linksAdded;
              console.log(`[inception]   Stored finding: "${finding.summary.slice(0, 60)}" (id=${newMemoryId}, +${linksAdded} links)`);
            }
          }

          // Update inception_checked_at within the same transaction
          updateInceptionStatus(db, memory.id, maxDepth, factCheckResult.validation_status);

          return { findingsCreated, graphLinksAdded };
        })();

        result.findings_created += memoryFindingsResult.findingsCreated;
        result.graph_links_added += memoryFindingsResult.graphLinksAdded;
        result.memories_checked++;

        console.log(`[inception]   Done: "${memory.title}" → ${factCheckResult.validation_status} (${memoryFindingsResult.findingsCreated} findings stored)`);
      } catch (err: any) {
        // Per-memory error handling: log and continue
        console.error(`[inception] ERROR processing "${memory.title}": ${err.message}`);
        errors.push(`Memory ${memory.id} ("${memory.title}"): ${err.message}`);
      }
    }

    // ── Step 4: Complete Inception Run ─────────────────────────

    result.duration_ms = Date.now() - startTime;
    result.errors = errors;

    db.prepare(
      `UPDATE inception_runs
       SET status = 'completed',
           completed_at = datetime('now'),
           memories_selected = ?,
           memories_checked = ?,
           findings_created = ?,
           contradictions_found = ?,
           graph_links_added = ?,
           depth_reached = ?,
           cost_estimate_eur = ?
       WHERE id = ?`
    ).run(
      result.memories_selected,
      result.memories_checked,
      result.findings_created,
      result.contradictions_found,
      result.graph_links_added,
      maxDepth,
      result.cost_estimate_eur,
      runId
    );

    console.log(
      `[inception] Run #${runId} completed in ${(result.duration_ms / 1000).toFixed(1)}s — ` +
        `selected=${result.memories_selected}, checked=${result.memories_checked}, ` +
        `findings=${result.findings_created}, contradictions=${result.contradictions_found}, ` +
        `links=${result.graph_links_added}, cost=~${result.cost_estimate_eur.toFixed(3)}EUR, ` +
        `errors=${errors.length}`
    );
  } catch (err: any) {
    // Fatal error — mark run as failed
    result.duration_ms = Date.now() - startTime;
    result.errors = [...errors, `Fatal: ${err.message}`];

    db.prepare(
      "UPDATE inception_runs SET status = 'error', completed_at = datetime('now'), error_message = ? WHERE id = ?"
    ).run(err.message, runId);

    console.error(`[inception] Run #${runId} FATAL ERROR: ${err.message}`);
  }

  // ── Step 5: Return Summary ────────────────────────────────

  return result;
}
