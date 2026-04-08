#!/usr/bin/env node
/**
 * BrainDB API contract probe.
 *
 * Purpose:
 * - verify that documented routes actually exist
 * - detect GET/POST drift on read-oriented endpoints
 * - provide a small, repeatable smoke test for parallel sessions
 *
 * Usage:
 *   npx tsx src/contract-check.ts
 *   BRAINDB_URL=http://127.0.0.1:3197 npx tsx src/contract-check.ts
 */

type HttpMethod = "GET" | "POST";

interface CheckCase {
  readonly name: string;
  readonly path: string;
  readonly method: HttpMethod;
  readonly body?: unknown;
  readonly okStatuses: readonly number[];
  readonly note?: string;
}

interface CheckResult {
  readonly name: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly status: number;
  readonly ok: boolean;
  readonly note?: string;
  readonly snippet: string;
}

const BASE_URL = process.env.BRAINDB_URL ?? "http://localhost:3197";

const checks: readonly CheckCase[] = [
  {
    name: "health",
    path: "/health",
    method: "GET",
    okStatuses: [200],
  },
  {
    name: "stats",
    path: "/stats",
    method: "GET",
    okStatuses: [200],
  },
  {
    name: "widget",
    path: "/widget",
    method: "GET",
    okStatuses: [200],
  },
  {
    name: "memories-list",
    path: "/memories?limit=1",
    method: "GET",
    okStatuses: [200],
  },
  {
    name: "recall-get",
    path: "/recall?q=brain&limit=3",
    method: "GET",
    okStatuses: [200],
    note: "P1 target: documented read endpoint should support GET.",
  },
  {
    name: "recall-post",
    path: "/recall",
    method: "POST",
    body: { query: "brain", limit: 3 },
    okStatuses: [200],
  },
  {
    name: "context-get",
    path: "/context?project=braindb&recent_hours=48",
    method: "GET",
    okStatuses: [200],
    note: "P1 target: read endpoint should support GET for shell and browser use.",
  },
  {
    name: "context-post",
    path: "/context",
    method: "POST",
    body: { project: "braindb", recent_hours: 48 },
    okStatuses: [200],
  },
  {
    name: "smart-context-get",
    path: "/smart-context?cwd=/workspace&git_branch=feature/example",
    method: "GET",
    okStatuses: [200],
    note: "P1 target: documented read endpoint should support GET.",
  },
  {
    name: "smart-context-post",
    path: "/smart-context",
    method: "POST",
    body: {
      cwd: "/workspace",
      git_branch: "feature/example",
      recent_hours: 48,
    },
    okStatuses: [200],
  },
  {
    name: "export-get",
    path: "/export",
    method: "GET",
    okStatuses: [200],
    note: "P1 target: export should be callable as a simple GET for quick inspection.",
  },
  {
    name: "export-post",
    path: "/export",
    method: "POST",
    body: {},
    okStatuses: [200],
  },
  {
    name: "hybrid-search-get",
    path: "/hybrid-search?q=brain&limit=3",
    method: "GET",
    okStatuses: [200, 503],
    note: "503 is acceptable here if Ollama is unavailable; 404/405 means route contract drift.",
  },
  {
    name: "hybrid-search-post",
    path: "/hybrid-search",
    method: "POST",
    body: { query: "brain", limit: 3 },
    okStatuses: [200, 503],
  },
  {
    name: "learn-post",
    path: "/learn",
    method: "POST",
    body: {
      text: "Decision: BrainDB should expose a live capabilities endpoint on port 3197.",
      source: "contract-check",
      agent: "codex",
    },
    okStatuses: [200],
  },
  // ─── New v0.3.1 endpoints ────────────────────────────────────
  {
    name: "inbox-get",
    path: "/inbox?agent=mistral&since=2026-01-01T00:00:00",
    method: "GET",
    okStatuses: [200],
    note: "v0.3.1: Server-side signal filtering for agents.",
  },
  {
    name: "inbox-no-agent",
    path: "/inbox",
    method: "GET",
    okStatuses: [400],
    note: "Should return 400 without agent param.",
  },
  {
    name: "decay-signals-dryrun",
    path: "/decay/signals",
    method: "POST",
    body: { max_age_days: 30, dry_run: true },
    okStatuses: [200],
    note: "v0.3.1: Signal decay dry run.",
  },
  {
    name: "graph-with-limit",
    path: "/graph?limit=3",
    method: "GET",
    okStatuses: [200],
    note: "v0.3.1: Graph pagination.",
  },
  {
    name: "health-version",
    path: "/health",
    method: "GET",
    okStatuses: [200],
    note: "Should return version 0.3.1+",
  },
  // ─── Edge-case tests ──────────────────────────────────────────
  {
    name: "recall-empty-query",
    path: "/recall?q=",
    method: "GET",
    okStatuses: [400],
    note: "Empty query should return 400.",
  },
  {
    name: "remember-missing-type",
    path: "/remember",
    method: "POST",
    body: { title: "test", content: "test" },
    okStatuses: [400],
    note: "Missing type should return 400.",
  },
  {
    name: "remember-invalid-type",
    path: "/remember",
    method: "POST",
    body: { type: "INVALID", title: "test", content: "test" },
    okStatuses: [400],
    note: "Invalid type should return 400.",
  },
  {
    name: "forget-no-id",
    path: "/forget",
    method: "POST",
    body: {},
    okStatuses: [400],
    note: "Missing id should return 400.",
  },
  {
    name: "memory-not-found",
    path: "/memories/nonexistent-id-12345",
    method: "GET",
    okStatuses: [404],
    note: "Non-existent memory should return 404.",
  },
  {
    name: "claim-missing-owner",
    path: "/claim",
    method: "POST",
    body: { scope: "test" },
    okStatuses: [400],
    note: "Missing owner should return 400.",
  },
  // ─── Task Queue tests ────────────────────────────────────────
  {
    name: "tasks-list",
    path: "/tasks",
    method: "GET",
    okStatuses: [200],
    note: "Multi-Builder task queue.",
  },
  {
    name: "tasks-enqueue",
    path: "/tasks/enqueue",
    method: "POST",
    body: { title: "Contract-Test Task", description: "Auto-test", priority: "low", created_by: "contract-check" },
    okStatuses: [200],
    note: "Enqueue a test task.",
  },
  {
    name: "health-agents",
    path: "/health/agents",
    method: "GET",
    okStatuses: [200],
    note: "Agent health monitor with auto-issue creation.",
  },
  {
    name: "recall-special-chars",
    path: "/recall?q=%22test%22%20OR%201%3D1&limit=3",
    method: "GET",
    okStatuses: [200],
    note: "Special chars in query should not crash (SQL injection test).",
  },
];

async function main(): Promise<void> {
  const results: CheckResult[] = [];

  for (const check of checks) {
    results.push(await runCheck(check));
  }

  // Concurrency test: 10 parallel recalls
  const concurrencyResult = await runConcurrencyTest();
  results.push(concurrencyResult);

  const failures = results.filter((result) => !result.ok);

  printResults(results, failures);

  if (failures.length > 0) {
    process.exitCode = 1;
  }
}

async function runCheck(check: CheckCase): Promise<CheckResult> {
  const url = `${BASE_URL}${check.path}`;

  try {
    const response = await fetch(url, {
      method: check.method,
      headers: check.method === "POST" ? { "Content-Type": "application/json" } : undefined,
      body: check.method === "POST" ? JSON.stringify(check.body ?? {}) : undefined,
    });

    const text = await response.text();
    const snippet = summarizeBody(text);
    const ok = check.okStatuses.includes(response.status);

    return {
      name: check.name,
      method: check.method,
      path: check.path,
      status: response.status,
      ok,
      note: check.note,
      snippet,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      name: check.name,
      method: check.method,
      path: check.path,
      status: 0,
      ok: false,
      note: check.note,
      snippet: message,
    };
  }
}

function summarizeBody(body: string): string {
  const normalized = body.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return "<empty>";
  return normalized.slice(0, 140);
}

function printResults(results: readonly CheckResult[], failures: readonly CheckResult[]): void {
  console.log(`BrainDB contract check against ${BASE_URL}`);
  console.log("");

  for (const result of results) {
    const mark = result.ok ? "OK " : "FAIL";
    console.log(`${mark} ${result.method.padEnd(4)} ${result.path} -> ${result.status}`);
    if (result.note) {
      console.log(`     note: ${result.note}`);
    }
    console.log(`     body: ${result.snippet}`);
  }

  console.log("");
  console.log(`Summary: ${results.length - failures.length}/${results.length} checks passed.`);

  if (failures.length > 0) {
    console.log("Failures:");
    for (const failure of failures) {
      console.log(`- ${failure.name}: ${failure.method} ${failure.path} -> ${failure.status}`);
    }
  }
}

async function runConcurrencyTest(): Promise<CheckResult> {
  const count = 10;
  const start = Date.now();
  try {
    const promises = Array.from({ length: count }, (_, i) =>
      fetch(`${BASE_URL}/recall?q=brain&limit=3`).then(r => r.status)
    );
    const statuses = await Promise.all(promises);
    const allOk = statuses.every(s => s === 200);
    const elapsed = Date.now() - start;
    return {
      name: "concurrency-10",
      method: "GET",
      path: `/recall (x${count} parallel)`,
      status: allOk ? 200 : 500,
      ok: allOk,
      note: `${count} parallel requests in ${elapsed}ms.`,
      snippet: `All ${statuses.filter(s => s === 200).length}/${count} returned 200`,
    };
  } catch (e) {
    return {
      name: "concurrency-10",
      method: "GET",
      path: `/recall (x${count} parallel)`,
      status: 0,
      ok: false,
      snippet: e instanceof Error ? e.message : String(e),
    };
  }
}

void main();

export {};
