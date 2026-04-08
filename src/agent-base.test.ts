/**
 * Tests für BrainDB Agent Base — Signal-Protokoll, Helpers, Circuit Breaker
 *
 * Run: npx tsx --test src/agent-base.test.ts
 */

import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { parseTags, extractBody } from "./agent-base.js";

// ─── parseTags ──────────────────────────────────────────────

describe("parseTags", () => {
  it("parses JSON string array", () => {
    const result = parseTags('["signal","from:claude","to:all"]');
    assert.deepEqual(result, ["signal", "from:claude", "to:all"]);
  });

  it("returns array if already an array", () => {
    const input = ["signal", "from:mistral"];
    assert.deepEqual(parseTags(input), input);
  });

  it("returns empty array for invalid JSON", () => {
    assert.deepEqual(parseTags("not-json"), []);
  });

  it("returns empty array for empty string", () => {
    assert.deepEqual(parseTags(""), []);
  });

  it("returns empty array for JSON object (not array)", () => {
    assert.deepEqual(parseTags('{"key": "value"}'), []);
  });

  it("filters out non-string values from parsed JSON", () => {
    const result = parseTags('[1, "valid", null, "also-valid"]');
    assert.deepEqual(result, ["valid", "also-valid"]);
  });
});

// ─── extractBody ────────────────────────────────────────────

describe("extractBody", () => {
  it("extracts body after subject: line", () => {
    const content = [
      "kind: response",
      "from: mistral",
      "to: all",
      "thread: orch-abc",
      "created_at: 2026-03-28 12:00:00",
      "",
      "subject: Re: Test",
      "",
      "Dies ist die eigentliche Antwort.",
    ].join("\n");
    assert.equal(extractBody(content), "Dies ist die eigentliche Antwort.");
  });

  it("extracts body from plain text without headers", () => {
    assert.equal(extractBody("Einfacher Text"), "Einfacher Text");
  });

  it("handles multi-line body", () => {
    const content = [
      "kind: response",
      "from: ollama",
      "to: all",
      "",
      "subject: Antwort",
      "",
      "Zeile 1",
      "Zeile 2",
      "Zeile 3",
    ].join("\n");
    assert.equal(extractBody(content), "Zeile 1\nZeile 2\nZeile 3");
  });

  it("returns empty string for empty content", () => {
    assert.equal(extractBody(""), "");
  });

  it("handles content with only headers", () => {
    const content = "kind: response\nfrom: claude\nto: all";
    // Should return empty or the whole thing since there's no body
    const result = extractBody(content);
    assert.equal(typeof result, "string");
  });
});

// ─── Timestamp consistency ──────────────────────────────────

describe("timestamp formats", () => {
  it("ISO and space-format are comparable after normalization", () => {
    const iso = "2026-03-28T12:34:56.123Z";
    const space = "2026-03-28 12:34:56.123";
    const normalize = (ts: string) => ts.replace("T", " ").replace("Z", "");
    assert.equal(normalize(iso), space);
  });

  it("normalized timestamps sort correctly", () => {
    const normalize = (ts: string) => ts.replace("T", " ").replace("Z", "").replace(/\.\d{3}$/, "");
    const t1 = normalize("2026-03-28T12:00:00.000Z");
    const t2 = normalize("2026-03-28 12:00:01");
    assert.ok(t1 < t2, `Expected "${t1}" < "${t2}"`);
  });
});

// ─── Circuit Breaker logic (inline test) ────────────────────

describe("circuit breaker behavior", () => {
  it("opens after threshold failures", async () => {
    // Simulate the circuit breaker state machine
    const THRESHOLD = 3;
    const RESET_MS = 100; // short for testing

    interface CircuitState {
      failures: number;
      lastFailure: number;
      open: boolean;
    }

    const circuit: CircuitState = { failures: 0, lastFailure: 0, open: false };

    // Simulate failures
    for (let i = 0; i < THRESHOLD; i++) {
      circuit.failures++;
      circuit.lastFailure = Date.now();
      if (circuit.failures >= THRESHOLD) {
        circuit.open = true;
      }
    }

    assert.equal(circuit.open, true);
    assert.equal(circuit.failures, THRESHOLD);
  });

  it("half-opens after reset period", async () => {
    const circuit = { failures: 3, lastFailure: Date.now() - 200, open: true };
    const RESET_MS = 100;

    // Check if enough time has passed
    if (Date.now() - circuit.lastFailure > RESET_MS) {
      circuit.open = false;
      circuit.failures = 0;
    }

    assert.equal(circuit.open, false);
    assert.equal(circuit.failures, 0);
  });
});

// ─── LLM Timeout ────────────────────────────────────────────

describe("LLM timeout", () => {
  it("rejects if LLM call exceeds timeout", async () => {
    const TIMEOUT = 50; // 50ms for test

    const slowLLM = () => new Promise<string>(resolve =>
      setTimeout(() => resolve("late"), 200)
    );

    await assert.rejects(
      () => Promise.race([
        slowLLM(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("timeout")), TIMEOUT)
        ),
      ]),
      { message: "timeout" }
    );
  });

  it("resolves if LLM responds before timeout", async () => {
    const TIMEOUT = 200;
    const fastLLM = () => Promise.resolve("quick answer");

    const result = await Promise.race([
      fastLLM(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), TIMEOUT)
      ),
    ]);

    assert.equal(result, "quick answer");
  });
});

// ─── Signal tag parsing ─────────────────────────────────────

describe("signal tag extraction", () => {
  it("extracts agent info from tags", () => {
    const tags = ["signal", "signal-kind:response", "to:all", "from:mistral", "thread:orch-abc", "model:mistral-medium-latest"];

    const from = tags.find(t => t.startsWith("from:"))?.slice("from:".length);
    const to = tags.find(t => t.startsWith("to:"))?.slice("to:".length);
    const thread = tags.find(t => t.startsWith("thread:"))?.slice("thread:".length);
    const kind = tags.find(t => t.startsWith("signal-kind:"))?.slice("signal-kind:".length);

    assert.equal(from, "mistral");
    assert.equal(to, "all");
    assert.equal(thread, "orch-abc");
    assert.equal(kind, "response");
  });

  it("handles missing tags gracefully", () => {
    const tags = ["signal"];
    const from = tags.find(t => t.startsWith("from:"))?.slice("from:".length) ?? "unknown";
    assert.equal(from, "unknown");
  });
});
