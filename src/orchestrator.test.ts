/**
 * Tests für BrainDB Orchestrator — Timing, Timestamp-Normalisierung, Config
 *
 * Run: npx tsx --test src/orchestrator.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

// ─── Timestamp normalization (mirrors orchestrator logic) ───

function normalizeTimestamp(ts: string): string {
  return ts.replace("T", " ").replace("Z", "").replace(/\.\d{3}$/, "");
}

function dbTimestamp(): string {
  return normalizeTimestamp(new Date().toISOString());
}

describe("normalizeTimestamp", () => {
  it("normalizes ISO format", () => {
    assert.equal(normalizeTimestamp("2026-03-28T12:34:56.123Z"), "2026-03-28 12:34:56");
  });

  it("normalizes space format (noop)", () => {
    assert.equal(normalizeTimestamp("2026-03-28 12:34:56"), "2026-03-28 12:34:56");
  });

  it("normalizes ISO without milliseconds", () => {
    assert.equal(normalizeTimestamp("2026-03-28T12:34:56Z"), "2026-03-28 12:34:56");
  });

  it("handles space format with milliseconds", () => {
    assert.equal(normalizeTimestamp("2026-03-28 12:34:56.789"), "2026-03-28 12:34:56");
  });
});

describe("timestamp comparison", () => {
  it("agent ISO and orchestrator space-format compare correctly after normalization", () => {
    // This was the original timing bug: agent sends ISO, orchestrator uses space format
    const agentTimestamp = "2026-03-28T12:34:57.000Z";   // from agent-base sendSignal
    const orchestratorTimestamp = "2026-03-28 12:34:56";   // from orchestrator dbTimestamp

    const normalizedAgent = normalizeTimestamp(agentTimestamp);
    const normalizedOrch = normalizeTimestamp(orchestratorTimestamp);

    assert.ok(normalizedAgent > normalizedOrch,
      `Agent response (${normalizedAgent}) should be > orchestrator question (${normalizedOrch})`
    );
  });

  it("same-second timestamps are equal after normalization", () => {
    const a = normalizeTimestamp("2026-03-28T12:00:00.500Z");
    const b = normalizeTimestamp("2026-03-28 12:00:00.999");
    assert.equal(a, b);  // Both become "2026-03-28 12:00:00"
  });
});

// ─── dbTimestamp format ─────────────────────────────────────

describe("dbTimestamp", () => {
  it("produces space-separated format", () => {
    const ts = dbTimestamp();
    assert.match(ts, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.ok(!ts.includes("T"));
    assert.ok(!ts.includes("Z"));
  });
});

// ─── Config defaults ────────────────────────────────────────

describe("orchestrator config", () => {
  const DEFAULT_AGENTS = ["claude", "mistral", "ollama"];
  const DEFAULT_ROUNDS = 3;
  const DEFAULT_TIMEOUT = 60000;
  const DEFAULT_POLL = 3000;

  it("rounds are clamped between 2 and 5", () => {
    const clamp = (n: number) => Math.min(5, Math.max(2, n));
    assert.equal(clamp(1), 2);
    assert.equal(clamp(3), 3);
    assert.equal(clamp(10), 5);
  });

  it("default agents list contains 3 agents", () => {
    assert.equal(DEFAULT_AGENTS.length, 3);
  });

  it("timeout is 60s default", () => {
    assert.equal(DEFAULT_TIMEOUT, 60000);
  });

  it("poll interval is 3s default", () => {
    assert.equal(DEFAULT_POLL, 3000);
  });
});

// ─── Agent health check simulation ─────────────────────────

describe("agent health check", () => {
  it("maps agent IDs to short names", () => {
    const agents = [
      { id: "mistral-brain-agent", status: "active" },
      { id: "ollama-brain-agent", status: "inactive" },
      { id: "codex-brain-agent", status: "active" },
    ];

    const activeIds = agents
      .filter(a => a.status === "active")
      .map(a => a.id.replace(/-brain-agent$/, ""));

    assert.deepEqual(activeIds, ["mistral", "codex"]);
  });

  it("filters requested agents by health", () => {
    const requested = ["claude", "mistral", "ollama"];
    const activeIds = ["mistral", "codex"];

    const alive = requested.filter(a => activeIds.some(id => id.startsWith(a)));
    const dead = requested.filter(a => !alive.includes(a));

    assert.deepEqual(alive, ["mistral"]);
    assert.deepEqual(dead, ["claude", "ollama"]);
  });
});

// ─── waitForResponses simulation ────────────────────────────

describe("response filtering", () => {
  it("filters responses by from, kind, and timestamp", () => {
    const afterTimestamp = "2026-03-28 12:00:00";
    const expectedFrom = ["mistral", "ollama"];

    const signals = [
      { id: "1", from: "orchestrator", kind: "question", timestamp: "2026-03-28 12:00:00", body: "Frage" },
      { id: "2", from: "mistral", kind: "response", timestamp: "2026-03-28 12:00:05", body: "Antwort 1" },
      { id: "3", from: "ollama", kind: "response", timestamp: "2026-03-28 12:00:08", body: "Antwort 2" },
      { id: "4", from: "claude", kind: "response", timestamp: "2026-03-28 12:00:10", body: "Nicht erwartet" },
      { id: "5", from: "mistral", kind: "response", timestamp: "2026-03-28 11:59:59", body: "Zu alt" },
    ];

    const filtered = signals.filter(s =>
      expectedFrom.includes(s.from) &&
      s.kind === "response" &&
      normalizeTimestamp(s.timestamp) > normalizeTimestamp(afterTimestamp)
    );

    assert.equal(filtered.length, 2);
    assert.equal(filtered[0].from, "mistral");
    assert.equal(filtered[1].from, "ollama");
  });
});
