#!/usr/bin/env node
/**
 * BrainDB Decision/Supersedes Test Suite
 *
 * Tests the new decision memory type and supersedes mechanism:
 * 1. Create test memories that conflict
 * 2. Create a decision that supersedes them
 * 3. Verify /recall filters out superseded memories
 * 4. Verify decision gets prominence boost
 * 5. Test /decide endpoint
 * 6. Test contradiction auto-resolution
 *
 * Usage: npx tsx src/test-decisions.ts
 */

const BRAINDB_URL = process.env.BRAINDB_URL ?? "http://localhost:3197";

async function api(path: string, body?: any) {
  const res = await fetch(`${BRAINDB_URL}${path}`, body ? {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  } : {});
  return res.json();
}

let passed = 0;
let failed = 0;

function assert(name: string, condition: boolean, detail?: string) {
  if (condition) {
    console.log(`  ✓ ${name}`);
    passed++;
  } else {
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}

async function cleanup(ids: string[]) {
  for (const id of ids) {
    await api("/forget", { id, hard: true }).catch(() => {});
  }
}

async function main() {
  console.log("\n═══ BrainDB Decision/Supersedes Tests ═══\n");

  // Check BrainDB is reachable
  const health = await api("/health");
  assert("BrainDB reachable", health.status === "ok");
  if (health.status !== "ok") {
    console.log("\nBrainDB nicht erreichbar — Tests abgebrochen.");
    process.exit(1);
  }

  const testIds: string[] = [];

  try {
    // ─── Test 1: Create conflicting memories ─────────────────
    console.log("\n1. Erstelle Test-Memories mit Konflikt...");

    const mem1 = await api("/remember", {
      type: "project",
      title: "Test: Server-Architektur Plan A",
      content: "Wir nutzen 8 Container mit je einem Agent pro Container.",
      tags: ["test", "architecture"],
      importance: 4,
      agent: "test-decisions",
    });
    testIds.push(mem1.id);
    assert("Memory A erstellt", mem1.action === "created", `action=${mem1.action}`);

    const mem2 = await api("/remember", {
      type: "project",
      title: "Test: Server-Architektur Plan B",
      content: "Server-Architektur Plan B: 3 Neuronen plus Claude Code on-demand statt 8 Container.",
      tags: ["test", "architecture"],
      importance: 3,
      agent: "test-decisions",
    });
    testIds.push(mem2.id);
    assert("Memory B erstellt", mem2.action === "created", `action=${mem2.action}`);

    // ─── Test 2: Verify both appear in recall ────────────────
    console.log("\n2. Prüfe dass beide in /recall auftauchen...");

    // Use type filter to narrow down results (1400+ memories in DB)
    const recall1 = await api("/recall", { query: "Test Server-Architektur Plan", type: "project", limit: 50 });
    const foundA = recall1.results.some((r: any) => r.id === mem1.id);
    const foundB = recall1.results.some((r: any) => r.id === mem2.id);
    assert("Memory A in Recall", foundA);
    assert("Memory B in Recall", foundB);

    // ─── Test 3: Create decision via /decide ─────────────────
    console.log("\n3. Erstelle Decision die alte Memories superseded...");

    const decision = await api("/decide", {
      title: "Test: Entscheidung Server-Architektur",
      content: "Entscheidung: 3 Neuronen + Claude Code. KEINE 8 Container mehr.",
      supersedes: [mem1.id, mem2.id],
      tags: ["test", "architecture", "decision"],
      agent: "test-decisions",
    });
    testIds.push(decision.id);
    assert("Decision erstellt", decision.id != null, `id=${decision.id}`);
    assert("Decision type korrekt", decision.endpoint === "/decide");
    assert("Superseded count", decision.superseded_count === 2, `count=${decision.superseded_count}`);

    // ─── Test 4: Verify superseded memories filtered from recall
    console.log("\n4. Prüfe dass superseded Memories aus /recall verschwinden...");

    // Small delay to ensure DB consistency
    await new Promise(r => setTimeout(r, 100));

    const recall2 = await api("/recall", { query: "Test Server-Architektur Plan", limit: 20 });
    const stillFoundA = recall2.results.some((r: any) => r.id === mem1.id);
    const stillFoundB = recall2.results.some((r: any) => r.id === mem2.id);
    const foundDecision = recall2.results.some((r: any) => r.id === decision.id);

    assert("Memory A NICHT mehr in Recall", !stillFoundA, stillFoundA ? "FEHLER: alte Memory noch sichtbar!" : "");
    assert("Memory B NICHT mehr in Recall", !stillFoundB, stillFoundB ? "FEHLER: alte Memory noch sichtbar!" : "");
    assert("Decision IN Recall", foundDecision, !foundDecision ? "FEHLER: Decision nicht gefunden!" : "");

    // ─── Test 5: Decision has relevance boost ────────────────
    console.log("\n5. Prüfe Decision Relevance Boost...");

    const recall3 = await api("/recall", { query: "Test Entscheidung Server-Architektur", limit: 5 });
    const decisionResult = recall3.results.find((r: any) => r.id === decision.id);
    if (decisionResult) {
      assert("Decision hat relevance_v2", decisionResult.relevance_v2 != null);
      assert("Decision relevance_v2 > relevance", (decisionResult.relevance_v2 ?? 0) > (decisionResult.relevance ?? 0),
        `v2=${decisionResult.relevance_v2}, v1=${decisionResult.relevance}`);
      assert("Decision _meta.is_decision", decisionResult._meta?.is_decision === true);
    } else {
      assert("Decision im Recall gefunden (fuer Boost-Test)", false, "nicht gefunden");
    }

    // ─── Test 6: Superseded memories still accessible by ID ──
    console.log("\n6. Prüfe dass superseded Memories per ID noch abrufbar...");

    const directA = await api(`/memories/${mem1.id}`);
    assert("Memory A per ID abrufbar", directA.id === mem1.id);
    assert("Memory A hat superseded_by gesetzt", directA.superseded_by === decision.id, `superseded_by=${directA.superseded_by}`);
    assert("Memory A importance = 1 (minimum)", directA.importance === 1, `importance=${directA.importance}`);

    // ─── Test 7: /remember with supersedes (without /decide) ─
    console.log("\n7. Teste /remember mit supersedes Parameter...");

    const mem3 = await api("/remember", {
      type: "project",
      title: "Test: Noch ein Architektur-Detail",
      content: "Details zum alten 8-Container-Setup",
      tags: ["test"],
      importance: 3,
      agent: "test-decisions",
    });
    testIds.push(mem3.id);

    const mem4 = await api("/remember", {
      type: "project",
      title: "Test: Neues Architektur-Detail",
      content: "Details zum neuen 3-Neuronen-Setup",
      tags: ["test"],
      importance: 4,
      supersedes: [mem3.id],
      agent: "test-decisions",
    });
    testIds.push(mem4.id);
    assert("Supersede via /remember funktioniert", (mem4.superseded_count ?? 0) >= 1 || mem4.superseded_ids?.length >= 1);

    // ─── Test 8: Decision type in /recall type filter ────────
    console.log("\n8. Teste /recall mit type=decision Filter...");

    const recall4 = await api("/recall", { query: "Test Entscheidung", type: "decision", limit: 10 });
    const foundDecType = recall4.results.some((r: any) => r.id === decision.id);
    assert("Decision via type=decision Filter gefunden", foundDecType);

    // ─── Test 9: Backward compatibility ──────────────────────
    console.log("\n9. Backward-Kompatibilität...");

    const oldStyle = await api("/remember", {
      type: "note",
      title: "Test: Legacy Remember Call",
      content: "Kein supersedes Parameter",
      tags: ["test"],
      importance: 2,
      agent: "test-decisions",
    });
    testIds.push(oldStyle.id);
    assert("Legacy /remember ohne supersedes funktioniert", oldStyle.action === "created");
    assert("Kein superseded_count bei Legacy", oldStyle.superseded_count == null || oldStyle.superseded_count === 0);

  } finally {
    // ─── Cleanup ──────────────────────────────────────────────
    console.log("\n10. Cleanup...");
    await cleanup(testIds);
    console.log(`  ${testIds.length} Test-Memories gelöscht.`);
  }

  // ─── Summary ──────────────────────────────────────────────
  console.log(`\n═══ Ergebnis: ${passed} passed, ${failed} failed ═══\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
  console.error("Test-Fehler:", err);
  process.exit(1);
});
