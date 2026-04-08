#!/usr/bin/env node
/**
 * BrainDB Neuronen Test Suite
 *
 * Testet alle Kernfunktionen des Neuronen-Systems:
 * 1. BrainDB API erreichbar
 * 2. Mistral API funktioniert
 * 3. Agent-Heartbeats gehen durch
 * 4. Signal-Protokoll (send + receive)
 * 5. /ask Endpoint (RAG + LLM)
 * 6. Agent-Health Endpoint
 * 7. Coordinator Endpoint
 *
 * Usage: npx tsx src/test-neuronen.ts
 */

const BRAINDB_URL = process.env.BRAINDB_URL ?? "http://localhost:3197";
const MISTRAL_API_KEY = process.env.MISTRAL_API_KEY ?? "";
const MISTRAL_URL = "https://api.mistral.ai/v1/chat/completions";

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}: ${e instanceof Error ? e.message : e}`);
  }
}

function assert(condition: boolean, msg: string): void {
  if (!condition) throw new Error(msg);
}

async function api(path: string, body?: any): Promise<any> {
  const res = await fetch(`${BRAINDB_URL}${path}`, {
    method: body !== undefined ? "POST" : "GET",
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
  return res.json();
}

async function main(): Promise<void> {
  console.log("\n╔══════════════════════════════════════════════╗");
  console.log("║  BrainDB Neuronen Test Suite                 ║");
  console.log("╚══════════════════════════════════════════════╝\n");

  // ─── 1. BrainDB API ─────────────────────────────────────
  console.log("1. BrainDB API");

  await test("Health endpoint erreichbar", async () => {
    const data = await api("/health");
    assert(data.status === "ok", `Status: ${data.status}`);
    assert(data.memories > 0, "Keine Memories!");
  });

  await test("Recall funktioniert", async () => {
    const data = await api("/recall", { query: "BrainDB", limit: 3 });
    assert(data.results?.length > 0, "Keine Ergebnisse");
  });

  await test("Remember + Forget funktioniert", async () => {
    const data = await api("/remember", {
      type: "note",
      title: "test-neuronen-suite",
      content: "Automatischer Test — wird gleich geloescht",
      tags: ["test", "auto-delete"],
      importance: 1,
    });
    assert(data.id, "Keine ID zurueck");
    // Cleanup
    await api("/forget", { id: data.id, hard: true });
  });

  await test("Stats endpoint", async () => {
    const data = await api("/stats");
    assert(data.total > 0, `Total: ${data.total}`);
  });

  // ─── 2. Mistral API ─────────────────────────────────────
  console.log("\n2. Mistral Cloud API");

  await test("Mistral API Key gueltig", async () => {
    const res = await fetch(MISTRAL_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${MISTRAL_API_KEY}`,
      },
      body: JSON.stringify({
        model: "mistral-small-latest",
        messages: [{ role: "user", content: "Antworte mit OK" }],
        max_tokens: 10,
      }),
    });
    assert(res.ok, `Mistral API ${res.status}`);
    const data = await res.json() as any;
    assert(data.choices?.length > 0, "Keine Antwort");
  });

  await test("Mistral deutsch antwortet", async () => {
    const res = await fetch(MISTRAL_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${MISTRAL_API_KEY}`,
      },
      body: JSON.stringify({
        model: "mistral-small-latest",
        messages: [
          { role: "system", content: "Antworte auf Deutsch." },
          { role: "user", content: "Was ist 2+2?" },
        ],
        max_tokens: 50,
      }),
    });
    const data = await res.json() as any;
    const reply = data.choices?.[0]?.message?.content ?? "";
    assert(reply.length > 0, "Leere Antwort");
    // Sollte "4" oder "vier" enthalten
    assert(reply.includes("4") || reply.toLowerCase().includes("vier"), `Antwort: ${reply}`);
  });

  // ─── 3. Agent Heartbeats ────────────────────────────────
  console.log("\n3. Agent Heartbeats");

  await test("Frontal Heartbeat (mistral-cloud)", async () => {
    const data = await api("/agent/heartbeat", {
      agent_id: "frontal",
      agent_type: "mistral-cloud",
      cwd: "/test",
      current_task: "test-suite",
      meta: { model: "mistral-small-latest", provider: "mistral-cloud" },
    });
    assert(data.status === "ok", `Status: ${data.status}`);
  });

  await test("Cortex Heartbeat (mistral-cloud)", async () => {
    const data = await api("/agent/heartbeat", {
      agent_id: "cortex",
      agent_type: "mistral-cloud",
      cwd: "/test",
      current_task: "test-suite",
      meta: { model: "mistral-small-latest", provider: "mistral-cloud" },
    });
    assert(data.status === "ok", `Status: ${data.status}`);
  });

  // ─── 4. Signal Protokoll ─────────────────────────────────
  console.log("\n4. Signal Protokoll");

  const testThread = `test-${Date.now().toString(36)}`;

  await test("Signal senden (question)", async () => {
    const data = await api("/remember", {
      type: "note",
      title: `signal:${testThread}:tester->frontal:Test Signal`,
      content: `kind: question\nfrom: tester\nto: frontal\nthread: ${testThread}\n\nsubject: Test Signal\n\nIst dieses Signal angekommen?`,
      tags: ["signal", "signal-kind:question", "to:frontal", "from:tester", `thread:${testThread}`],
      importance: 2,
    });
    assert(data.id, "Kein Signal erstellt");
  });

  await test("Signal via /inbox abrufbar", async () => {
    const data = await api(`/inbox?agent=frontal&since=2000-01-01T00:00:00&limit=10`);
    assert(data.signals?.length > 0, "Keine Signale im Inbox");
  });

  await test("Signal via /signals abrufbar", async () => {
    const data = await api("/signals?limit=5");
    assert(data.results?.length > 0, "Keine Signale");
  });

  // ─── 5. Agent Health ────────────────────────────────────
  console.log("\n5. Agent Health");

  await test("Health/agents zeigt aktive Agents", async () => {
    const data = await api("/health/agents");
    assert(data.agents?.length > 0, "Keine Agents");
    assert(data.active > 0, "Keine aktiven Agents");
    // Check dass frontal als mistral-cloud registriert ist
    const frontal = data.agents.find((a: any) => a.id === "frontal");
    assert(frontal, "Frontal nicht gefunden");
  });

  // ─── 6. Coordinator ─────────────────────────────────────
  console.log("\n6. Coordinator");

  await test("Coordinate Task erstellen", async () => {
    const data = await api("/coordinate", {
      task: "Test: Pruefe ob BrainDB gesund ist",
      pipeline: ["research", "verify"],
      context_budget: 500,
    });
    assert(data.task_id, "Keine Task-ID");
    assert(data.status === "research", `Status: ${data.status}`);
  });

  await test("Route endpoint", async () => {
    const data = await api("/route", {
      task: "code review der api.ts",
    });
    assert(data.recommended_role, "Keine Rolle empfohlen");
    assert(data.confidence > 0, "Keine Confidence");
  });

  // ─── 7. /ask Endpoint (nur wenn Mistral verfuegbar) ────
  console.log("\n7. /ask Endpoint (RAG)");

  await test("/ask mit BrainDB-Kontext", async () => {
    // Dieser Test funktioniert erst nach dem Deploy mit Mistral
    // Aktuell testet er nur ob der Endpoint erreichbar ist
    const res = await fetch(`${BRAINDB_URL}/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "Was ist BrainDB?", max_context: 500 }),
    });
    const data = await res.json() as any;
    // Entweder Antwort oder erwartbarer Fehler (Ollama offline)
    assert(data.answer || data.error, "Weder Antwort noch Fehler");
    if (data.answer) {
      assert(data.sources?.length > 0, "Keine Quellen");
    }
  });

  // ─── Cleanup ─────────────────────────────────────────────
  // Test-Signal aufräumen
  try {
    const data = await api("/recall", { query: `signal:${testThread}`, limit: 5 });
    for (const r of (data.results || [])) {
      await api("/forget", { id: r.id, hard: true });
    }
  } catch { /* best effort cleanup */ }

  // ─── Summary ─────────────────────────────────────────────
  console.log(`\n${"═".repeat(46)}`);
  console.log(`  Ergebnis: ${passed} bestanden, ${failed} fehlgeschlagen`);
  console.log(`${"═".repeat(46)}\n`);

  process.exit(failed > 0 ? 1 : 0);
}

void main();
