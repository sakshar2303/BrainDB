#!/usr/bin/env node
/**
 * BrainDB Performance Benchmarks
 *
 * Misst Latenz und Throughput für alle kritischen Operationen.
 * Run: npx tsx src/benchmark.ts [--url http://host:port] [--count 1000]
 */

const BRAINDB_URL = process.argv.find(a => a.startsWith("--url="))?.split("=")[1]
  || process.env.BRAINDB_URL || "http://localhost:3197";
const COUNT = parseInt(process.argv.find(a => a.startsWith("--count="))?.split("=")[1] || "100");
const API_KEY = process.env.BRAINDB_API_KEY || "";

interface BenchResult {
  name: string;
  ops: number;
  avg_ms: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  min_ms: number;
  max_ms: number;
  errors: number;
}

async function api(path: string, body?: any, method?: string): Promise<any> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (API_KEY) headers["Authorization"] = `Bearer ${API_KEY}`;

  const res = await fetch(`${BRAINDB_URL}${path}`, {
    method: method ?? (body !== undefined ? "POST" : "GET"),
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

function percentile(sorted: number[], p: number): number {
  const idx = Math.ceil(sorted.length * p / 100) - 1;
  return sorted[Math.max(0, idx)];
}

async function bench(name: string, fn: () => Promise<void>, count: number): Promise<BenchResult> {
  const times: number[] = [];
  let errors = 0;

  // Warmup (5 ops)
  for (let i = 0; i < Math.min(5, count); i++) {
    try { await fn(); } catch { /* warmup */ }
  }

  for (let i = 0; i < count; i++) {
    const start = performance.now();
    try {
      await fn();
      times.push(performance.now() - start);
    } catch {
      errors++;
    }
  }

  times.sort((a, b) => a - b);
  const avg = times.reduce((s, t) => s + t, 0) / times.length;

  return {
    name,
    ops: count,
    avg_ms: Math.round(avg * 100) / 100,
    p50_ms: Math.round(percentile(times, 50) * 100) / 100,
    p95_ms: Math.round(percentile(times, 95) * 100) / 100,
    p99_ms: Math.round(percentile(times, 99) * 100) / 100,
    min_ms: Math.round(times[0] * 100) / 100,
    max_ms: Math.round(times[times.length - 1] * 100) / 100,
    errors,
  };
}

async function main() {
  console.log(`\n  BrainDB Benchmark`);
  console.log(`  URL:   ${BRAINDB_URL}`);
  console.log(`  Ops:   ${COUNT} per test\n`);

  // Check health first
  const health = await api("/health");
  console.log(`  DB:    ${health.memories} memories, ${health.version}\n`);

  const results: BenchResult[] = [];
  let testId = "";

  // ─── 1. Health Check (baseline) ───
  results.push(await bench("GET /health", () => api("/health"), COUNT));
  process.stdout.write(".");

  // ─── 2. Write (remember) ───
  let writeCounter = 0;
  results.push(await bench("POST /remember (create)", async () => {
    const r = await api("/remember", {
      type: "note",
      title: `bench-${Date.now()}-${writeCounter++}`,
      content: `Benchmark test memory #${writeCounter}. Lorem ipsum dolor sit amet.`,
      tags: ["benchmark", "test"],
      importance: 2,
    });
    if (writeCounter === 1) testId = r.id;
  }, COUNT));
  process.stdout.write(".");

  // ─── 3. Read by ID ───
  if (testId) {
    results.push(await bench("GET /memories/:id", () => api(`/memories/${testId}`), COUNT));
    process.stdout.write(".");
  }

  // ─── 4. FTS Search ───
  results.push(await bench("GET /recall (FTS)", () => api(`/recall?q=benchmark&limit=10`), COUNT));
  process.stdout.write(".");

  // ─── 5. List memories ───
  results.push(await bench("GET /memories (list)", () => api(`/memories?limit=50`), COUNT));
  process.stdout.write(".");

  // ─── 6. Stats ───
  results.push(await bench("GET /stats", () => api("/stats"), COUNT));
  process.stdout.write(".");

  // ─── 7. Inbox (signal filter) ───
  results.push(await bench("GET /inbox", () => api(`/inbox?agent=benchmark&since=2000-01-01`), COUNT));
  process.stdout.write(".");

  // ─── 8. Agent Health ───
  results.push(await bench("GET /health/agents", () => api("/health/agents"), COUNT));
  process.stdout.write(".");

  // ─── 9. Claims ───
  results.push(await bench("GET /claims", () => api("/claims"), COUNT));
  process.stdout.write(".");

  // ─── 10. Stale facts (temporal) ───
  results.push(await bench("GET /stale", () => api("/stale?threshold=0.3&limit=20"), COUNT));
  process.stdout.write(".");

  // ─── 11. Hybrid Search (if Ollama available) ───
  if (!process.argv.includes("--skip-hybrid")) {
    try {
      // Quick probe with 5s timeout
      const probe = await Promise.race([
        api("/hybrid-search", { query: "test", limit: 1 }),
        new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 5000)),
      ]);
      const hybridResult = await bench("POST /hybrid-search", () => api("/hybrid-search", {
        query: "benchmark test", limit: 5,
      }), Math.min(COUNT, 10));
      results.push(hybridResult);
      process.stdout.write(".");
    } catch {
      console.log("\n  [skip] hybrid-search (Ollama nicht erreichbar)");
    }
  } else {
    console.log("\n  [skip] hybrid-search (--skip-hybrid)");
  }

  // ─── Cleanup benchmark data ───
  const cleanup = await api("/recall?q=bench-&limit=200");
  const benchMemories = (cleanup.results || []).filter((m: any) =>
    m.title?.startsWith("bench-") && m.tags?.includes("benchmark")
  );
  for (const m of benchMemories) {
    await api("/forget", { id: m.id, hard: true });
  }

  // ─── Results ───
  console.log(`\n\n${"─".repeat(95)}`);
  console.log(`  ${"Endpoint".padEnd(30)} ${"Ops".padStart(5)} ${"Avg".padStart(8)} ${"P50".padStart(8)} ${"P95".padStart(8)} ${"P99".padStart(8)} ${"Min".padStart(8)} ${"Max".padStart(8)} ${"Err".padStart(5)}`);
  console.log(`${"─".repeat(95)}`);

  for (const r of results) {
    console.log(`  ${r.name.padEnd(30)} ${String(r.ops).padStart(5)} ${(r.avg_ms + "ms").padStart(8)} ${(r.p50_ms + "ms").padStart(8)} ${(r.p95_ms + "ms").padStart(8)} ${(r.p99_ms + "ms").padStart(8)} ${(r.min_ms + "ms").padStart(8)} ${(r.max_ms + "ms").padStart(8)} ${String(r.errors).padStart(5)}`);
  }

  console.log(`${"─".repeat(95)}`);
  console.log(`  Cleaned up ${benchMemories.length} benchmark memories`);

  // Grading
  const avgAll = results.reduce((s, r) => s + r.avg_ms, 0) / results.length;
  const grade = avgAll < 5 ? "A" : avgAll < 15 ? "B" : avgAll < 50 ? "C" : "D";
  console.log(`\n  Overall: avg ${avgAll.toFixed(1)}ms — Grade: ${grade}\n`);
}

void main().catch(e => {
  console.error(`Benchmark failed: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
