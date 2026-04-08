/**
 * BrainDB API Contract Tests
 *
 * Runs against a live BrainDB instance (default: http://localhost:3197).
 * Override with BRAINDB_URL env variable.
 *
 * Usage:
 *   bun test src/tests/api.test.ts
 */

import { describe, test, expect, beforeAll, afterAll } from "bun:test";

const BASE_URL = process.env.BRAINDB_URL ?? "http://localhost:3197";
const TEST_PREFIX = `__test_${Date.now()}`;

/** Helper: POST JSON to an endpoint */
async function post(path: string, body: unknown) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

/** Helper: DELETE with JSON body */
async function del(path: string, body: unknown) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

/** Helper: GET an endpoint */
async function get(path: string) {
  const res = await fetch(`${BASE_URL}${path}`);
  return { status: res.status, data: await res.json() };
}

// Track IDs created during tests so we can clean up
const createdMemoryIds: string[] = [];
const createdAgentIds: string[] = [];
const createdClaimScopes: string[] = [];

afterAll(async () => {
  // Clean up test memories (soft-delete / archive)
  for (const id of createdMemoryIds) {
    try {
      await post("/forget", { id, hard: true });
    } catch { /* ignore cleanup errors */ }
  }
  // Clean up test agents
  for (const agentId of createdAgentIds) {
    try {
      await fetch(`${BASE_URL}/agents/${agentId}`, { method: "DELETE" });
    } catch { /* ignore */ }
  }
  // Clean up test claims
  for (const scope of createdClaimScopes) {
    try {
      await del("/claim", { owner: `${TEST_PREFIX}-agent`, scope });
    } catch { /* ignore */ }
  }
});

// ────────────────────────────────────────────────────────────────
// 1. GET /health
// ────────────────────────────────────────────────────────────────
describe("GET /health", () => {
  test("returns status ok with memories count and version", async () => {
    const { status, data } = await get("/health");
    expect(status).toBe(200);
    expect(data.status).toBe("ok");
    expect(typeof data.memories).toBe("number");
    expect(data.memories).toBeGreaterThanOrEqual(0);
    expect(typeof data.version).toBe("string");
  });
});

// ────────────────────────────────────────────────────────────────
// 2. POST /remember
// ────────────────────────────────────────────────────────────────
describe("POST /remember", () => {
  test("creates a new memory and returns id, title, type", async () => {
    const { status, data } = await post("/remember", {
      type: "note",
      title: `${TEST_PREFIX}-remember`,
      content: "Test memory content for contract test",
      tags: ["test", "contract"],
      importance: 2,
    });
    expect(status).toBe(200);
    expect(data.id).toBeDefined();
    expect(typeof data.id).toBe("string");
    expect(data.title).toBe(`${TEST_PREFIX}-remember`);
    expect(data.type).toBe("note");
    expect(["created", "updated"]).toContain(data.action);
    createdMemoryIds.push(data.id);
  });

  test("rejects missing type with 400", async () => {
    const { status, data } = await post("/remember", {
      title: "no-type",
      content: "should fail",
    });
    expect(status).toBe(400);
    expect(data.error).toBeDefined();
  });

  test("rejects invalid type with 400", async () => {
    const { status, data } = await post("/remember", {
      type: "INVALID_TYPE",
      title: "bad-type",
      content: "should fail",
    });
    expect(status).toBe(400);
    expect(data.error).toBeDefined();
  });
});

// ────────────────────────────────────────────────────────────────
// 3. GET /recall
// ────────────────────────────────────────────────────────────────
describe("GET /recall", () => {
  test("searches and returns results array", async () => {
    // Ensure at least one memory exists from the /remember test
    const { status, data } = await get(`/recall?q=${TEST_PREFIX}&limit=5`);
    expect(status).toBe(200);
    expect(Array.isArray(data.results)).toBe(true);
    expect(typeof data.total).toBe("number");
    expect(data.query).toBe(TEST_PREFIX);
  });

  test("rejects empty query with 400", async () => {
    const { status, data } = await get("/recall?q=");
    expect(status).toBe(400);
    expect(data.error).toBeDefined();
  });
});

// ────────────────────────────────────────────────────────────────
// 4. POST /handover + GET /handovers
// ────────────────────────────────────────────────────────────────
describe("Handover lifecycle", () => {
  let handoverId: string;

  test("POST /handover creates a handover", async () => {
    const { status, data } = await post("/handover", {
      from_agent: `${TEST_PREFIX}-agent`,
      project: `${TEST_PREFIX}-project`,
      summary: "Test handover from contract tests",
      next_steps: ["verify tests pass"],
      blockers: [],
      files_touched: ["src/tests/api.test.ts"],
    });
    expect(status).toBe(200);
    expect(data.action).toBe("created");
    expect(data.handover).toBeDefined();
    expect(data.handover.id).toBeDefined();
    handoverId = data.handover.id;
  });

  test("GET /handovers lists open handovers", async () => {
    const { status, data } = await get(`/handovers?agent=${TEST_PREFIX}-agent`);
    expect(status).toBe(200);
    expect(Array.isArray(data.handovers)).toBe(true);
    expect(typeof data.total).toBe("number");
  });

  test("GET /handover/:id returns specific handover", async () => {
    if (!handoverId) return; // skip if creation failed
    const { status, data } = await get(`/handover/${handoverId}`);
    expect(status).toBe(200);
    expect(data.id).toBe(handoverId);
    expect(data.project).toBe(`${TEST_PREFIX}-project`);
    expect(Array.isArray(data.next_steps)).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────
// 5. POST /agent/heartbeat
// ────────────────────────────────────────────────────────────────
describe("POST /agent/heartbeat", () => {
  test("registers agent and returns ok", async () => {
    const agentId = `${TEST_PREFIX}-heartbeat`;
    const { status, data } = await post("/agent/heartbeat", {
      agent_id: agentId,
      agent_type: "test-runner",
      current_task: "running contract tests",
    });
    expect(status).toBe(200);
    expect(data.status).toBe("ok");
    expect(data.agent_id).toBe(agentId);
    createdAgentIds.push(agentId);
  });

  test("rejects missing agent_id with 400", async () => {
    const { status, data } = await post("/agent/heartbeat", {
      agent_type: "test",
    });
    expect(status).toBe(400);
    expect(data.error).toBeDefined();
  });
});

// ────────────────────────────────────────────────────────────────
// 6. POST /claim + DELETE /claim
// ────────────────────────────────────────────────────────────────
describe("Claim lifecycle", () => {
  const claimScope = `file:${TEST_PREFIX}/test-file.ts`;
  const claimOwner = `${TEST_PREFIX}-agent`;

  test("POST /claim creates a lock", async () => {
    const { status, data } = await post("/claim", {
      owner: claimOwner,
      scope: claimScope,
      scope_type: "file",
    });
    expect(status).toBe(200);
    expect(data.action).toBe("claimed");
    expect(data.owner).toBe(claimOwner);
    expect(data.scope).toBe(claimScope);
    createdClaimScopes.push(claimScope);
  });

  test("POST /claim by different owner returns 409 conflict", async () => {
    const { status, data } = await post("/claim", {
      owner: "another-agent",
      scope: claimScope,
      scope_type: "file",
    });
    expect(status).toBe(409);
    expect(data.error).toContain("already claimed");
  });

  test("DELETE /claim releases the lock", async () => {
    const { status, data } = await del("/claim", {
      owner: claimOwner,
      scope: claimScope,
    });
    expect(status).toBe(200);
    expect(data.action).toBe("released");
  });

  test("POST /claim rejects missing owner with 400", async () => {
    const { status, data } = await post("/claim", {
      scope: "test",
    });
    expect(status).toBe(400);
    expect(data.error).toBeDefined();
  });
});

// ────────────────────────────────────────────────────────────────
// 7. POST /forget
// ────────────────────────────────────────────────────────────────
describe("POST /forget", () => {
  test("archives a memory (soft delete)", async () => {
    // Create a memory to forget
    const { data: created } = await post("/remember", {
      type: "note",
      title: `${TEST_PREFIX}-forget`,
      content: "This memory will be archived",
    });
    expect(created.id).toBeDefined();

    const { status, data } = await post("/forget", { id: created.id });
    expect(status).toBe(200);
    expect(data.action).toBe("archived");
    expect(data.id).toBe(created.id);
    // No need to track — already cleaned up
  });

  test("rejects missing id with 400", async () => {
    const { status, data } = await post("/forget", {});
    expect(status).toBe(400);
    expect(data.error).toBeDefined();
  });

  test("returns 404 for non-existent id", async () => {
    const { status, data } = await post("/forget", { id: "nonexistent-id-99999" });
    expect(status).toBe(404);
    expect(data.error).toBeDefined();
  });
});

// ────────────────────────────────────────────────────────────────
// 8. GET /stats
// ────────────────────────────────────────────────────────────────
describe("GET /stats", () => {
  test("returns stats with expected fields", async () => {
    const { status, data } = await get("/stats");
    expect(status).toBe(200);
    expect(typeof data.total).toBe("number");
    expect(Array.isArray(data.byType)).toBe(true);
    expect(typeof data.accesses24h).toBe("number");
    expect(typeof data.dbSizeKB).toBe("number");
  });
});

// ────────────────────────────────────────────────────────────────
// 9. POST /hybrid-search
// ────────────────────────────────────────────────────────────────
describe("Hybrid search", () => {
  test("POST /hybrid-search returns results or 503 (Ollama down)", async () => {
    const { status, data } = await post("/hybrid-search", {
      query: TEST_PREFIX,
      limit: 5,
    });
    // 200 if Ollama available, 503 if not — both are acceptable
    expect([200, 503]).toContain(status);
    if (status === 200) {
      expect(Array.isArray(data.results)).toBe(true);
      expect(typeof data.total).toBe("number");
    }
  });

  test("GET /hybrid-search works with query params", async () => {
    const { status } = await get(`/hybrid-search?q=${TEST_PREFIX}&limit=3`);
    expect([200, 503]).toContain(status);
  });
});

// ────────────────────────────────────────────────────────────────
// 10. GET /smart-context
// ────────────────────────────────────────────────────────────────
describe("Smart Context", () => {
  test("GET /smart-context returns context data", async () => {
    const { status, data } = await get("/smart-context?cwd=/workspace/braindb-oss&git_branch=main");
    expect(status).toBe(200);
    // smart-context should return an object with context info
    expect(typeof data).toBe("object");
    expect(data).not.toBeNull();
  });

  test("POST /smart-context works with body", async () => {
    const { status, data } = await post("/smart-context", {
      cwd: "/workspace/braindb-oss",
      git_branch: "main",
    });
    expect(status).toBe(200);
    expect(typeof data).toBe("object");
  });
});

// ────────────────────────────────────────────────────────────────
// Bonus: Edge cases & security
// ────────────────────────────────────────────────────────────────
describe("Edge cases", () => {
  test("GET /memories/nonexistent-id returns 404", async () => {
    const { status } = await get("/memories/nonexistent-id-99999");
    expect(status).toBe(404);
  });

  test("SQL injection in recall does not crash", async () => {
    const { status } = await get(`/recall?q=${encodeURIComponent('"test" OR 1=1')}&limit=3`);
    expect(status).toBe(200);
  });

  test("GET /health/agents returns agent health", async () => {
    const { status, data } = await get("/health/agents");
    expect(status).toBe(200);
    expect(typeof data.status).toBe("string");
    expect(typeof data.active).toBe("number");
    expect(typeof data.inactive).toBe("number");
    expect(Array.isArray(data.agents)).toBe(true);
  });
});
