import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { authSessions, users } from "@/db/schema";
import { createTestDb, type TestDb } from "@/db/testing";
import { SyntheticKeyProvider } from "@/agent/crypto.testing";
import { createAgentConversationV1 } from "@/agent/persistence";
import type { AgentApiDependenciesV1 } from "@/agent/api-runtime";

const harness = vi.hoisted(() => ({
  db: null as unknown,
  cookieToken: null as string | null,
  requestHeaders: new Headers(),
  dependencies: null as unknown,
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => name === "ascent_session" && harness.cookieToken ? { value: harness.cookieToken } : undefined,
  }),
  headers: async () => harness.requestHeaders,
}));

vi.mock("@/db/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/db/client")>();
  return {
    ...actual,
    getDb: () => {
      if (!harness.db) throw new Error("Agent HTTP test database is unavailable");
      return harness.db;
    },
  };
});

vi.mock("@/agent/api-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/agent/api-runtime")>();
  return { ...actual, getAgentApiDependenciesV1: () => harness.dependencies };
});

const ownerId = "agent-api-owner";
const otherOwnerId = "agent-api-other-owner";
const sessionToken = "synthetic-agent-api-session-token";
const csrfToken = "synthetic-agent-api-csrf-token";
const now = "2026-12-01T10:00:00.000Z";
const sessionHash = createHash("sha256").update(sessionToken, "utf8").digest("hex");

describe("Agent HTTP boundary (disposable PostgreSQL only)", () => {
  let testDb: TestDb;
  let conversationPost: typeof import("./conversations/route").POST;
  let messagePost: typeof import("./conversations/[id]/messages/route").POST;
  let exportGet: typeof import("./export/route").GET;
  let nextId = 0;

  beforeAll(async () => {
    testDb = await createTestDb({ label: "agentapi" });
    await testDb.query("DROP INDEX uq_users_singleton");
    await testDb.db.insert(users).values([
      { id: ownerId, username: "agent-api-owner", name: "Agent API Owner", passwordHash: "synthetic", createdAt: now, updatedAt: now },
      { id: otherOwnerId, username: "agent-api-other", name: "Agent API Other", passwordHash: "synthetic", createdAt: now, updatedAt: now },
    ]);
    await testDb.db.insert(authSessions).values({
      id: sessionHash, userId: ownerId, csrfToken, expiresAt: "2099-01-01T00:00:00.000Z", createdAt: now, userAgent: "synthetic-test",
    });
    harness.db = testDb.db;
    const conversations = await import("./conversations/route");
    const messages = await import("./conversations/[id]/messages/route");
    const exportRoute = await import("./export/route");
    conversationPost = conversations.POST;
    messagePost = messages.POST;
    exportGet = exportRoute.GET;
  });

  beforeEach(async () => {
    for (const table of ["agent_action_receipts", "agent_questions", "agent_approvals", "agent_action_dependencies", "agent_actions", "agent_messages", "agent_run_steps", "agent_run_admission", "agent_runs", "agent_conversations", "agent_permissions", "agent_settings", "agent_operation_tombstones", "agent_key_audit", "agent_export_audit"]) {
      await testDb.query(`DELETE FROM ${table}`);
    }
    nextId = 0;
    harness.cookieToken = sessionToken;
    harness.dependencies = {
      keys: SyntheticKeyProvider.create("agent-api-synthetic-key"),
      now: () => now,
      newId: () => `agent-api-id-${++nextId}`,
    } satisfies AgentApiDependenciesV1;
    vi.stubEnv("AGENT_ENABLED", "true");
    vi.stubEnv("AGENT_DISABLE_ALL", "false");
    vi.stubEnv("QA_ISOLATION_MODE", "false");
  });

  afterAll(async () => {
    harness.db = null;
    await testDb?.close();
    vi.unstubAllEnvs();
  });

  function withRequestContext(request: Request): Request {
    harness.requestHeaders = new Headers(request.headers);
    return request;
  }

  function postJson(url: string, value: unknown, csrf = csrfToken): Request {
    return withRequestContext(new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify(value),
    }));
  }

  function expectPrivate(response: Response) {
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("cache-control")).toContain("private");
    expect(response.headers.get("vary")).toBe("Cookie");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  }

  it("rejects unauthenticated, CSRF-invalid, and QA-unattested requests with private responses", async () => {
    harness.cookieToken = null;
    const unauthenticated = await conversationPost(postJson("http://localhost/api/agent/conversations", { title: "Private" }));
    expect(unauthenticated.status).toBe(401);
    expectPrivate(unauthenticated);

    harness.cookieToken = sessionToken;
    const invalidCsrf = await conversationPost(postJson("http://localhost/api/agent/conversations", { title: "Private" }, "invalid"));
    expect(invalidCsrf.status).toBe(403);
    expect((await invalidCsrf.json()).error.code).toBe("csrf");
    expectPrivate(invalidCsrf);

    const markedRequest = new Request("http://localhost/api/agent/conversations", {
      method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": csrfToken, "x-ascent-qa-run-id": "not-a-verified-run" },
      body: JSON.stringify({ title: "Private" }),
    });
    const qaRejected = await conversationPost(withRequestContext(markedRequest));
    expect(qaRejected.status).toBe(403);
    expect((await qaRejected.json()).error.code).toBe("qa_isolation");
    expectPrivate(qaRejected);
  });

  it("keeps the Agent API default-off and makes the global kill switch override enablement", async () => {
    vi.stubEnv("AGENT_ENABLED", "");
    const disabled = await conversationPost(postJson("http://localhost/api/agent/conversations", { title: "Private" }));
    expect(disabled.status).toBe(503);
    expect((await disabled.json()).error.code).toBe("agent_disabled");
    expectPrivate(disabled);

    vi.stubEnv("AGENT_ENABLED", "true");
    vi.stubEnv("AGENT_DISABLE_ALL", "true");
    const killed = await conversationPost(postJson("http://localhost/api/agent/conversations", { title: "Private" }));
    expect(killed.status).toBe(503);
    expect((await killed.json()).error.code).toBe("agent_disabled");
    expectPrivate(killed);
  });

  it("fails closed when server key custody dependencies are unavailable", async () => {
    harness.dependencies = null;
    const response = await conversationPost(postJson("http://localhost/api/agent/conversations", { title: "Private" }));
    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe("agent_unavailable");
    expectPrivate(response);
  });

  it("rejects extra caller-controlled identity fields and foreign-owner conversation IDs", async () => {
    const forgedOwner = await conversationPost(postJson("http://localhost/api/agent/conversations", { title: "Private", ownerId: otherOwnerId }));
    expect(forgedOwner.status).toBe(400);
    expectPrivate(forgedOwner);

    await createAgentConversationV1({ db: testDb.db, ownerId: otherOwnerId, conversationId: "foreign-owner-conversation", createdAt: now, title: "Other owner private title", keys: (harness.dependencies as AgentApiDependenciesV1).keys });
    const foreignMessage = await messagePost(postJson("http://localhost/api/agent/conversations/foreign-owner-conversation/messages", { content: "Attempted cross-owner write" }), {
      params: Promise.resolve({ id: "foreign-owner-conversation" }),
    });
    expect(foreignMessage.status).toBe(404);
    expect((await foreignMessage.json()).error.code).toBe("not_found");
    expectPrivate(foreignMessage);
    const stored = await testDb.query<{ count: number }>("SELECT count(*)::int AS count FROM agent_messages WHERE conversation_id=$1", ["foreign-owner-conversation"]);
    expect(stored.rows[0]!.count).toBe(0);
  });

  it("persists only session-owned encrypted content and returns a no-store export", async () => {
    const created = await conversationPost(postJson("http://localhost/api/agent/conversations", { title: "Encrypted study title" }));
    expect(created.status).toBe(201);
    expectPrivate(created);
    const conversation = await created.json() as { id: string; createdAt: string; status: string };
    expect(conversation).toMatchObject({ id: "agent-api-id-1", createdAt: now, status: "active" });

    const posted = await messagePost(postJson(`http://localhost/api/agent/conversations/${conversation.id}/messages`, { content: "Only local encrypted study content" }), {
      params: Promise.resolve({ id: conversation.id }),
    });
    expect(posted.status).toBe(201);
    expectPrivate(posted);
    const message = await posted.json() as { id: string; conversationId: string; role: string };
    expect(message).toEqual({ id: "agent-api-id-2", conversationId: conversation.id, role: "user", createdAt: now });

    const rows = await testDb.query<{ user_id: string; title_envelope: string; content_envelope: string; role: string }>(
      `SELECT c.user_id,c.title_envelope,m.content_envelope,m.role FROM agent_conversations c
       JOIN agent_messages m ON m.conversation_id=c.id AND m.user_id=c.user_id WHERE c.id=$1`, [conversation.id],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({ user_id: ownerId, role: "user" });
    expect(rows.rows[0]!.title_envelope).not.toContain("Encrypted study title");
    expect(rows.rows[0]!.content_envelope).not.toContain("Only local encrypted study content");
    const runRows = await testDb.query<{ count: number }>("SELECT count(*)::int AS count FROM agent_runs WHERE user_id=$1", [ownerId]);
    const eventRows = await testDb.query<{ count: number }>("SELECT count(*)::int AS count FROM events WHERE user_id=$1", [ownerId]);
    expect(runRows.rows[0]!.count).toBe(0);
    expect(eventRows.rows[0]!.count).toBe(0);

    const exportResponse = await exportGet(withRequestContext(new Request("http://localhost/api/agent/export", { method: "GET" })));
    expect(exportResponse.status).toBe(200);
    expectPrivate(exportResponse);
    const exported = await exportResponse.json();
    expect(exported.conversations).toContainEqual(expect.objectContaining({ id: conversation.id, title: "Encrypted study title" }));
    expect(exported.messages).toContainEqual(expect.objectContaining({ id: message.id, content: "Only local encrypted study content" }));
    expect(exported.ownerId).toBe(ownerId);
  });

  it("rejects request bodies beyond the Agent byte bound", async () => {
    const request = withRequestContext(new Request("http://localhost/api/agent/conversations", {
      method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
      body: JSON.stringify({ title: "x".repeat(70_000) }),
    }));
    const response = await conversationPost(request);
    expect(response.status).toBe(413);
    expect((await response.json()).error.code).toBe("request_too_large");
    expectPrivate(response);
  });
});
