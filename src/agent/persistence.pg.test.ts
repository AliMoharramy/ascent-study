import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { personalTasks, users } from "@/db/schema";
import { createTestDb, type TestDb } from "@/db/testing";
import { encryptEnvelopeV1 } from "@/agent/crypto";
import { SyntheticKeyProvider } from "@/agent/crypto.testing";
import { validatedExecutionCommandV1Schema } from "@/agent/contracts/v1";
import { createActionIdentityV1, type CanonicalJson } from "@/agent/identity";
import {
  approvePresentedActionV1,
  admitAgentRunV1,
  claimAgentRunLeaseV1,
  claimAgentPlannerRequestV1,
  canonicalFingerprintInputV1,
  createAgentActionV1,
  createAgentConversationV1,
  createAgentMessageV1,
  deleteAgentHistoryV1,
  exportAgentDataV1,
  inspectAgentOperationV1,
  processAgentRetentionBatchV1,
  persistAgentIntakeResultV1,
  readAgentRunResultV1,
  redactAgentConversationV1,
  recordActionPresentationV1,
  revokeAgentPermissionV1,
  transitionAgentRunV1,
} from "@/agent/persistence";
import { buildCommittedActionReceiptV1, reconcileUnknownActionFromDatabaseV1 } from "@/agent/receipts";
import { rotateAgentStoredEnvelopeV1 } from "@/agent/key-lifecycle";

const ownerId = "agent-owner-test";
const otherOwnerId = "agent-other-owner-test";
const now = "2026-12-01T10:00:00.000Z";
const agentFixtureTables = [
  "agent_action_receipts", "agent_questions", "agent_approvals", "agent_action_dependencies", "agent_actions",
  "agent_messages", "agent_run_steps", "agent_run_admission", "agent_runs", "agent_conversations",
  "agent_permissions", "agent_settings", "agent_operation_tombstones", "agent_key_audit", "agent_export_audit",
];

describe("Agent durable persistence (disposable PostgreSQL only)", () => {
  let testDb: TestDb;
  const keys = SyntheticKeyProvider.create("synthetic-1");

  beforeAll(async () => {
    testDb = await createTestDb({ label: "agent" });
    // The app intentionally enforces one user. Drop that singleton index only inside this
    // isolated synthetic schema so owner-scoping can be tested with two populated owners.
    await testDb.query("DROP INDEX uq_users_singleton");
    await testDb.db.insert(users).values({
      id: ownerId,
      username: "agent-test",
      name: "Agent Test",
      passwordHash: "synthetic-hash",
      createdAt: now,
      updatedAt: now,
    });
    await testDb.db.insert(users).values({
      id: otherOwnerId,
      username: "agent-other-test",
      name: "Other Agent Test",
      passwordHash: "synthetic-hash",
      createdAt: now,
      updatedAt: now,
    });
  });

  beforeEach(async () => {
    for (const owner of [ownerId, otherOwnerId]) {
      for (const table of agentFixtureTables) await testDb.query(`DELETE FROM ${table} WHERE user_id=$1`, [owner]);
    }
  });

  afterAll(async () => {
    await testDb?.close();
  });

  async function conversation(id: string, conversationOwnerId = ownerId) {
    await createAgentConversationV1({ db: testDb.db, ownerId: conversationOwnerId, conversationId: id, createdAt: now });
  }

  async function requestEnvelope(runId: string, value: string, requestOwnerId = ownerId) {
    return encryptEnvelopeV1(value, {
      ownerId: requestOwnerId,
      table: "agent_runs",
      column: "request_fingerprint_envelope",
      recordId: runId,
      contentKind: "run_request_fingerprint",
      schemaVersion: 1,
    }, keys);
  }

  async function admitAt(runId: string, conversationId: string, clientRequestId = runId, fingerprint = "fingerprint-1", at = now) {
    return admitAgentRunV1({
      db: testDb.db,
      ownerId,
      runId,
      conversationId,
      clientRequestId,
      requestFingerprintEnvelope: await requestEnvelope(runId, fingerprint),
      intentVersion: "intent-v1",
      catalogVersion: "catalog-v1",
      now: at,
      keys,
    });
  }

  async function admit(runId: string, conversationId: string, clientRequestId = runId, fingerprint = "fingerprint-1") {
    return admitAt(runId, conversationId, clientRequestId, fingerprint, now);
  }

  it("admits one active run per owner under concurrent requests", async () => {
    await conversation("conversation-race");
    const results = await Promise.allSettled([
      admit("run-race-a", "conversation-race", "request-a"),
      admit("run-race-b", "conversation-race", "request-b"),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toBeDefined();
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({ code: "active_run_exists" });
    const active = await testDb.query<{ count: number }>("SELECT count(*)::int AS count FROM agent_runs WHERE user_id=$1 AND status IN ('queued','running')", [ownerId]);
    expect(active.rows[0]!.count).toBe(1);
  });

  it("replays a matching request key and rejects changed payloads", async () => {
    await conversation("conversation-replay");
    await admit("run-original", "conversation-replay", "request-stable", "same-content");
    await expect(admit("run-attempt-2", "conversation-replay", "request-stable", "same-content"))
      .resolves.toMatchObject({ kind: "replay", runId: "run-original", status: "queued" });
    await expect(admit("run-attempt-3", "conversation-replay", "request-stable", "changed-content"))
      .rejects.toMatchObject({ code: "idempotency_conflict" });
  });

  it("stores the intake turn once, claims one planner request, and replays its encrypted result by owner", async () => {
    await conversation("conversation-intake-durable");
    const storedMessage = "Keep the exact Persian input: امروز ۴۵ دقیقه.";
    const fingerprint = canonicalFingerprintInputV1({ clientRequestId: "request-intake-durable", message: storedMessage });
    const admission = await admitAgentRunV1({
      db: testDb.db, ownerId, runId: "run-intake-durable", conversationId: "conversation-intake-durable",
      clientRequestId: "request-intake-durable", requestFingerprintEnvelope: await requestEnvelope("run-intake-durable", fingerprint),
      intentVersion: "intake-v1", catalogVersion: "catalog-v1", now, keys,
      initialUserMessage: { messageId: "message-intake-user", content: storedMessage },
    });
    expect(admission).toEqual({ kind: "created", runId: "run-intake-durable" });
    await expect(admitAgentRunV1({
      db: testDb.db, ownerId, runId: "run-intake-replay", conversationId: "conversation-intake-durable",
      clientRequestId: "request-intake-durable", requestFingerprintEnvelope: await requestEnvelope("run-intake-replay", fingerprint),
      intentVersion: "intake-v1", catalogVersion: "catalog-v1", now, keys,
      initialUserMessage: { messageId: "message-intake-duplicate", content: storedMessage },
    })).resolves.toMatchObject({ kind: "replay", runId: "run-intake-durable" });
    const messages = await testDb.query<{ id: string; role: string; content_envelope: string }>(
      "SELECT id,role,content_envelope FROM agent_messages WHERE user_id=$1 AND run_id=$2 ORDER BY created_at,id", [ownerId, "run-intake-durable"],
    );
    expect(messages.rows).toHaveLength(1);
    expect(messages.rows[0]).toMatchObject({ id: "message-intake-user", role: "user" });
    expect(messages.rows[0]!.content_envelope).not.toContain("۴۵ دقیقه");

    await expect(admitAgentRunV1({
      db: testDb.db, ownerId, runId: "run-intake-altered", conversationId: "conversation-intake-durable",
      clientRequestId: "request-intake-durable", requestFingerprintEnvelope: await requestEnvelope("run-intake-altered",
        canonicalFingerprintInputV1({ clientRequestId: "request-intake-durable", message: "altered message" })),
      intentVersion: "intake-v1", catalogVersion: "catalog-v1", now, keys,
      initialUserMessage: { messageId: "message-intake-altered", content: "altered message" },
    })).rejects.toMatchObject({ code: "idempotency_conflict" });

    const lease = await claimAgentRunLeaseV1({ db: testDb.db, ownerId, runId: "run-intake-durable", now });
    expect(lease).not.toBeNull();
    await claimAgentPlannerRequestV1({ db: testDb.db, lease: lease!, now, provider: "synthetic-provider", model: "synthetic-model" });
    await expect(claimAgentPlannerRequestV1({ db: testDb.db, lease: lease!, now, provider: "synthetic-provider", model: "synthetic-model" }))
      .rejects.toMatchObject({ code: "planner_request_exhausted" });
    const responseContent = JSON.stringify({ schemaVersion: 1, kind: "agent_intake_result", result: { code: "clarification_required" } });
    await persistAgentIntakeResultV1({ db: testDb.db, lease: lease!, messageId: "message-intake-assistant", content: responseContent,
      now, status: "awaiting_user", readResolutionCount: 2, budgetState: "settled", keys });

    await expect(readAgentRunResultV1({ db: testDb.db, ownerId, runId: "run-intake-durable", now, keys }))
      .resolves.toEqual({ kind: "result", runId: "run-intake-durable", status: "awaiting_user", content: responseContent });
    await expect(readAgentRunResultV1({ db: testDb.db, ownerId: otherOwnerId, runId: "run-intake-durable", now, keys }))
      .resolves.toEqual({ kind: "unavailable", runId: "run-intake-durable", status: null });
    const run = await testDb.query<{ status: string; planner_request_count: number; read_resolution_count: number; write_action_count: number; budget_state: string }>(
      "SELECT status,planner_request_count,read_resolution_count,write_action_count,budget_state FROM agent_runs WHERE user_id=$1 AND id=$2", [ownerId, "run-intake-durable"],
    );
    expect(run.rows[0]).toEqual({ status: "awaiting_user", planner_request_count: 1, read_resolution_count: 2, write_action_count: 0, budget_state: "settled" });
  });

  it("keeps a retained request key closed after fingerprint retention and exports only the authenticated owner", async () => {
    await conversation("conversation-export-owner");
    await createAgentConversationV1({ db: testDb.db, ownerId, conversationId: "conversation-export-title", createdAt: now, title: "My private study thread", keys });
    await createAgentMessageV1({ db: testDb.db, ownerId, conversationId: "conversation-export-title", messageId: "message-export-owner", role: "user", content: "Keep this encrypted", createdAt: now, keys });
    await conversation("conversation-export-other", otherOwnerId);
    await createAgentMessageV1({ db: testDb.db, ownerId: otherOwnerId, conversationId: "conversation-export-other", messageId: "message-export-other", role: "user", content: "Other owner's private message", createdAt: now, keys });
    keys.addVersion("synthetic-2");
    keys.setCurrent("synthetic-2");
    await expect(rotateAgentStoredEnvelopeV1({
      db: testDb.db, ownerId, recordId: "message-export-owner", field: "agent_messages.content_envelope", now,
      mode: "rewrap", keys,
    })).resolves.toEqual({ kind: "rotated", operation: "dek_rewrapped", fromKeyVersion: "synthetic-1", toKeyVersion: "synthetic-2" });
    await expect(rotateAgentStoredEnvelopeV1({
      db: testDb.db, ownerId, recordId: "message-export-owner", field: "agent_messages.content_envelope", now,
      mode: "compromise_reencrypt", keys,
    })).resolves.toEqual({ kind: "rotated", operation: "content_reencrypted", fromKeyVersion: "synthetic-2", toKeyVersion: "synthetic-2" });
    await admit("run-export", "conversation-export-owner", "request-export", "export-fingerprint");
    const lease = await claimAgentRunLeaseV1({ db: testDb.db, ownerId, runId: "run-export", now });
    const actionId = "action-export-owner";
    const actionInput = { title: "Exported task title" } satisfies CanonicalJson;
    const identity = createActionIdentityV1({ actionId, ownerId, toolId: "mutation.personal_task.create", input: actionInput, targetRefs: [], expectedRevisions: [] });
    const command = validatedExecutionCommandV1Schema.parse({
      schemaVersion: 1, actionId, ownerId, ...identity, toolId: "mutation.personal_task.create", input: actionInput,
      targetRefs: [], expectedRevisions: [], authorization: {
        decisionId: "export-decision", permissionRef: null, approvalRef: { entityType: "agent_approval", id: "export-approval" },
        decisionSource: "user_confirmation", policyVersion: "policy-v1", permissionGrantVersion: null,
        decidedAt: now, expiresAt: "2026-12-01T10:30:00.000Z",
      }, issuedAt: now,
    });
    await createAgentActionV1({ db: testDb.db, lease: lease!, command, catalogVersion: "catalog-v1", expiresAt: "2026-12-01T10:30:00.000Z", now, keys });
    await testDb.query("UPDATE agent_runs SET request_fingerprint_envelope=NULL WHERE id=$1 AND user_id=$2", ["run-export", ownerId]);
    await expect(admit("run-export-again", "conversation-export-owner", "request-export", "export-fingerprint"))
      .rejects.toMatchObject({ code: "idempotency_conflict" });

    const exported = await exportAgentDataV1({ db: testDb.db, ownerId, exportedAt: now, keys });
    const otherOwnerExport = await exportAgentDataV1({ db: testDb.db, ownerId: otherOwnerId, exportedAt: now, keys });
    expect(exported).toMatchObject({ format: "ascent-agent-export", version: 1, ownerId });
    expect(exported.conversations).toContainEqual(expect.objectContaining({ id: "conversation-export-title", title: "My private study thread" }));
    expect(exported.messages).toContainEqual(expect.objectContaining({ id: "message-export-owner", content: "Keep this encrypted" }));
    expect(exported.conversations.some((item) => item.id === "conversation-export-other")).toBe(false);
    expect(exported.messages.some((item) => item.id === "message-export-other")).toBe(false);
    expect(otherOwnerExport.conversations).toContainEqual(expect.objectContaining({ id: "conversation-export-other" }));
    expect(otherOwnerExport.messages).toContainEqual(expect.objectContaining({ id: "message-export-other", content: "Other owner's private message" }));
    expect(otherOwnerExport.conversations.some((item) => item.id === "conversation-export-title")).toBe(false);
    expect(otherOwnerExport.messages.some((item) => item.id === "message-export-owner")).toBe(false);
    expect(otherOwnerExport.runs).toEqual([]);
    expect(otherOwnerExport.actions).toEqual([]);
    expect(exported.actions[0]).toMatchObject({ id: actionId, command: { input: { title: "Exported task title" } } });
    expect(exported.actions[0]!.command).not.toHaveProperty("actionHash");
    expect(exported.keyAudit).toEqual(expect.arrayContaining([
      expect.objectContaining({ record_id: "conversation-export-title", operation: "envelope_created", to_key_version: "synthetic-1" }),
      expect.objectContaining({ record_id: "message-export-owner", operation: "envelope_created", to_key_version: "synthetic-1" }),
    ]));
    expect(JSON.stringify(exported)).not.toContain("wrappedDek");
  });

  it("leaves a tampered stored envelope and key audit unchanged when rewrap authentication fails", async () => {
    keys.addVersion("synthetic-3");
    keys.setCurrent("synthetic-1");
    await createAgentConversationV1({ db: testDb.db, ownerId, conversationId: "conversation-tampered-rewrap", createdAt: now, title: "Stored encrypted title", keys });
    keys.setCurrent("synthetic-3");
    const stored = await testDb.query<{ title_envelope: string }>("SELECT title_envelope FROM agent_conversations WHERE user_id=$1 AND id=$2", [ownerId, "conversation-tampered-rewrap"]);
    const envelope = JSON.parse(stored.rows[0]!.title_envelope) as { ciphertext: string };
    const changedCiphertext = `${envelope.ciphertext[0] === "A" ? "B" : "A"}${envelope.ciphertext.slice(1)}`;
    const tampered = JSON.stringify({ ...JSON.parse(stored.rows[0]!.title_envelope), ciphertext: changedCiphertext });
    await testDb.query("UPDATE agent_conversations SET title_envelope=$1 WHERE user_id=$2 AND id=$3", [tampered, ownerId, "conversation-tampered-rewrap"]);
    const auditBefore = await testDb.query<{ count: number }>("SELECT count(*)::int AS count FROM agent_key_audit WHERE user_id=$1", [ownerId]);

    await expect(rotateAgentStoredEnvelopeV1({
      db: testDb.db, ownerId, recordId: "conversation-tampered-rewrap", field: "agent_conversations.title_envelope", now,
      mode: "rewrap", keys,
    })).rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });

    const storedAfter = await testDb.query<{ title_envelope: string }>("SELECT title_envelope FROM agent_conversations WHERE user_id=$1 AND id=$2", [ownerId, "conversation-tampered-rewrap"]);
    const auditAfter = await testDb.query<{ count: number }>("SELECT count(*)::int AS count FROM agent_key_audit WHERE user_id=$1", [ownerId]);
    expect(storedAfter.rows[0]!.title_envelope).toBe(tampered);
    expect(auditAfter.rows[0]!.count).toBe(auditBefore.rows[0]!.count);
  });

  it("redacts expired content at export time without cleanup and audits a bounded two-owner export", async () => {
    const contentCreatedAt = "2026-01-01T10:00:00.000Z";
    const titleExpiry = "2026-04-01T10:00:00.000Z";
    await createAgentConversationV1({ db: testDb.db, ownerId, conversationId: "conversation-expiry", createdAt: contentCreatedAt, title: "Expired private title", keys });
    await createAgentMessageV1({ db: testDb.db, ownerId, conversationId: "conversation-expiry", messageId: "message-expiry", role: "user", content: "Expired private message", createdAt: contentCreatedAt, keys });
    await createAgentConversationV1({ db: testDb.db, ownerId: otherOwnerId, conversationId: "conversation-expiry-other", createdAt: now, title: "Other owner title", keys });
    await createAgentMessageV1({ db: testDb.db, ownerId: otherOwnerId, conversationId: "conversation-expiry-other", messageId: "message-expiry-other", role: "user", content: "Other owner message", createdAt: now, keys });

    const runCreatedAt = "2026-01-01T10:00:00.000Z";
    await admitAt("run-expiry", "conversation-expiry", "request-expiry", "expiry-fingerprint", runCreatedAt);
    const actionId = "action-expiry";
    const actionPayload = await encryptEnvelopeV1("{\"title\":\"Expired action payload\"}", {
      ownerId, table: "agent_actions", column: "payload_envelope", recordId: actionId, contentKind: "action_payload", schemaVersion: 1,
    }, keys);
    const receiptId = "receipt-expiry";
    const receiptSummary = await encryptEnvelopeV1("Expired receipt summary", {
      ownerId, table: "agent_action_receipts", column: "safe_summary_envelope", recordId: receiptId, contentKind: "receipt_summary", schemaVersion: 1,
    }, keys);
    const terminalAt = "2026-01-02T10:00:00.000Z";
    const receiptCreatedAt = "2026-01-03T10:00:00.000Z";
    await testDb.query(`INSERT INTO agent_actions(id,user_id,run_id,tool_id,catalog_version,payload_schema_version,payload_envelope,target_refs,expected_revisions,risk,status,operation_key,expires_at,created_at,updated_at,terminal_at)
      VALUES($1,$2,$3,'mutation.personal_task.create','catalog-v1',1,$4,'[]','[]','R1','committed',$5,'2027-01-01T10:00:00Z',$6,$6,$7)`, [
      actionId, ownerId, "run-expiry", JSON.stringify(actionPayload), "agent:v1:action-expiry", runCreatedAt, terminalAt,
    ]);
    await testDb.query(`INSERT INTO agent_action_receipts(id,user_id,action_id,operation_key,outcome,receipt_version,safe_summary_envelope,created_at,expires_at)
      VALUES($1,$2,$3,$4,'failed',1,$5,$6,'2027-01-03T10:00:00Z')`, [
      receiptId, ownerId, actionId, "agent:v1:receipt-expiry", JSON.stringify(receiptSummary), receiptCreatedAt,
    ]);

    const beforeExpiry = await exportAgentDataV1({ db: testDb.db, ownerId, exportedAt: "2026-04-01T09:59:59.999Z", keys });
    expect(beforeExpiry.conversations).toContainEqual(expect.objectContaining({ id: "conversation-expiry", title: "Expired private title" }));
    expect(beforeExpiry.messages).toContainEqual(expect.objectContaining({ id: "message-expiry", content: "Expired private message" }));
    expect(beforeExpiry.actions).toContainEqual(expect.objectContaining({ id: actionId, command: { title: "Expired action payload" } }));
    expect(beforeExpiry.receipts).toContainEqual(expect.objectContaining({ id: receiptId, safeSummary: "Expired receipt summary" }));

    const atTitleExpiry = await exportAgentDataV1({ db: testDb.db, ownerId, exportedAt: titleExpiry, keys });
    expect(atTitleExpiry.conversations).toContainEqual(expect.objectContaining({ id: "conversation-expiry", title: null }));
    expect(atTitleExpiry.messages.some((item) => item.id === "message-expiry")).toBe(false);
    expect(atTitleExpiry.actions).toContainEqual(expect.objectContaining({ id: actionId, command: { title: "Expired action payload" } }));
    expect(atTitleExpiry.receipts).toContainEqual(expect.objectContaining({ id: receiptId, safeSummary: "Expired receipt summary" }));

    const atActionExpiry = await exportAgentDataV1({ db: testDb.db, ownerId, exportedAt: "2026-04-02T10:00:00.000Z", keys });
    expect(atActionExpiry.actions).toContainEqual(expect.objectContaining({ id: actionId, command: null, preview: null }));
    expect(atActionExpiry.receipts).toContainEqual(expect.objectContaining({ id: receiptId, safeSummary: "Expired receipt summary" }));

    const atReceiptSummaryExpiry = await exportAgentDataV1({ db: testDb.db, ownerId, exportedAt: "2026-04-03T10:00:00.000Z", keys });
    expect(atReceiptSummaryExpiry.receipts).toContainEqual(expect.objectContaining({ id: receiptId, safeSummary: null }));

    const afterAllContentExpiry = await exportAgentDataV1({ db: testDb.db, ownerId, exportedAt: "2026-04-03T10:00:00.001Z", keys });
    expect(afterAllContentExpiry.conversations).toContainEqual(expect.objectContaining({ id: "conversation-expiry", title: null }));
    expect(afterAllContentExpiry.messages.some((item) => item.id === "message-expiry")).toBe(false);
    expect(afterAllContentExpiry.actions).toContainEqual(expect.objectContaining({ id: actionId, command: null, preview: null }));
    const retainedReceipt = afterAllContentExpiry.receipts.find((item) => item.id === receiptId);
    expect(retainedReceipt).toMatchObject({ id: receiptId, safeSummary: null });
    expect(Date.parse(String(retainedReceipt?.expiresAt))).toBe(Date.parse("2027-01-03T10:00:00.000Z"));
    expect(afterAllContentExpiry.conversations.some((item) => item.id === "conversation-expiry-other")).toBe(false);
    expect(afterAllContentExpiry.messages.some((item) => item.id === "message-expiry-other")).toBe(false);

    const afterReceiptMetadataExpiry = await exportAgentDataV1({ db: testDb.db, ownerId, exportedAt: "2027-01-03T10:00:00.001Z", keys });
    expect(afterReceiptMetadataExpiry.receipts.some((item) => item.id === receiptId)).toBe(false);

    const retainedCiphertext = await testDb.query<{ title_envelope: string | null; content_envelope: string | null; payload_envelope: string | null; safe_summary_envelope: string | null }>(
      `SELECT c.title_envelope,m.content_envelope,a.payload_envelope,r.safe_summary_envelope
         FROM agent_conversations c JOIN agent_messages m ON m.conversation_id=c.id AND m.user_id=c.user_id
         JOIN agent_actions a ON a.run_id='run-expiry' AND a.user_id=c.user_id
         JOIN agent_action_receipts r ON r.action_id=a.id AND r.user_id=a.user_id
        WHERE c.id='conversation-expiry' AND c.user_id=$1`, [ownerId],
    );
    expect(Object.values(retainedCiphertext.rows[0] ?? {}).every((value) => typeof value === "string")).toBe(true);
    const audits = await testDb.query<{ outcome: string; response_bytes: number | null }>(
      "SELECT outcome,response_bytes FROM agent_export_audit WHERE user_id=$1 AND exported_at >= $2 ORDER BY exported_at", [ownerId, titleExpiry],
    );
    expect(audits.rows.length).toBeGreaterThanOrEqual(2);
    expect(audits.rows.every((row) => row.outcome === "succeeded" && Number(row.response_bytes) > 0)).toBe(true);

    const cleanup = await processAgentRetentionBatchV1({ db: testDb.db, ownerId, now: "2026-04-03T10:00:00.001Z" });
    expect(cleanup.receiptSummariesRedacted).toBe(1);
    expect(cleanup.receipts).toBe(0);
    const receiptMetadata = await testDb.query<{ safe_summary_envelope: string | null; expires_at: string }>(
      "SELECT safe_summary_envelope,expires_at FROM agent_action_receipts WHERE id=$1 AND user_id=$2", [receiptId, ownerId],
    );
    expect(receiptMetadata.rows[0]).toEqual({ safe_summary_envelope: null, expires_at: "2027-01-03T10:00:00.000Z" });
  });

  it("fails oversized exports closed and records only bounded audit metadata", async () => {
    await testDb.query(`INSERT INTO agent_conversations(id,user_id,status,schema_version,created_at,updated_at,expires_at)
      SELECT 'large-export-' || n::text,$1,'active',1,$2,$2,$2::timestamptz + interval '90 days'
      FROM generate_series(1,2001) AS n`, [ownerId, now]);

    await expect(exportAgentDataV1({ db: testDb.db, ownerId, exportedAt: now, keys }))
      .rejects.toMatchObject({ code: "export_too_large" });
    const audit = await testDb.query<{ outcome: string; record_count: number; response_bytes: number | null; failure_code: string | null }>(
      "SELECT outcome,record_count,response_bytes,failure_code FROM agent_export_audit WHERE user_id=$1", [ownerId],
    );
    expect(audit.rows).toEqual([{ outcome: "failed", record_count: 2001, response_bytes: null, failure_code: "export_too_large" }]);
  });

  it("deletes history content while retaining request and unknown-outcome replay closure", async () => {
    await testDb.query("DELETE FROM personal_tasks WHERE id='history-domain-task'");
    await testDb.query("DELETE FROM events WHERE id='history-domain-event'");
    await testDb.db.insert(personalTasks).values({
      id: "history-domain-task", userId: ownerId, title: "Authoritative study task", status: "open", createdAt: now, updatedAt: now,
    });
    await testDb.query("INSERT INTO events(id,user_id,type,payload_json,occurred_at,client_request_id,source,created_at) VALUES($1,$2,$3,'{}',$4,$5,'app',$4)", [
      "history-domain-event", ownerId, "study_log.created", now, "history-domain-request",
    ]);
    await createAgentConversationV1({ db: testDb.db, ownerId, conversationId: "conversation-delete-history", createdAt: now, title: "Delete this title", keys });
    await createAgentMessageV1({ db: testDb.db, ownerId, conversationId: "conversation-delete-history", messageId: "message-delete-history", role: "user", content: "Delete this message", createdAt: now, keys });
    await admit("run-delete-history", "conversation-delete-history", "request-delete-history", "same-key-content");
    const actionId = "action-delete-unknown";
    const operationKey = "agent:v1:delete-unknown";
    const payloadEnvelope = await encryptEnvelopeV1("{\"title\":\"Unknown outcome evidence\"}", {
      ownerId, table: "agent_actions", column: "payload_envelope", recordId: actionId, contentKind: "action_payload", schemaVersion: 1,
    }, keys);
    await testDb.query(`INSERT INTO agent_actions(id,user_id,run_id,tool_id,catalog_version,payload_schema_version,payload_envelope,target_refs,expected_revisions,risk,status,operation_key,expires_at,dispatch_generation,created_at,updated_at)
      VALUES($1,$2,$3,'mutation.personal_task.create','catalog-v1',1,$4,'[]','[]','R1','dispatching',$5,'2026-12-01T10:30:00Z',1,$6,$6)`, [
      actionId, ownerId, "run-delete-history", JSON.stringify(payloadEnvelope), operationKey, now,
    ]);

    await deleteAgentHistoryV1({ db: testDb.db, ownerId, now: "2026-12-01T10:01:00.000Z" });

    const conversationRow = await testDb.query<{ status: string; title_envelope: string | null }>("SELECT status,title_envelope FROM agent_conversations WHERE user_id=$1 AND id=$2", [ownerId, "conversation-delete-history"]);
    expect(conversationRow.rows[0]).toEqual({ status: "deleted", title_envelope: null });
    const messages = await testDb.query<{ count: number }>("SELECT count(*)::int AS count FROM agent_messages WHERE user_id=$1 AND conversation_id=$2", [ownerId, "conversation-delete-history"]);
    expect(messages.rows[0]!.count).toBe(0);
    const action = await testDb.query<{ status: string; payload_envelope: string | null; redacted_at: string | null }>(
      "SELECT status,payload_envelope,redacted_at FROM agent_actions WHERE user_id=$1 AND id=$2", [ownerId, actionId],
    );
    expect(action.rows[0]).toMatchObject({ status: "outcome_unknown" });
    expect(action.rows[0]!.payload_envelope).not.toBeNull();
    expect(action.rows[0]!.redacted_at).not.toBeNull();
    const tombstone = await testDb.query("SELECT reason FROM agent_operation_tombstones WHERE user_id=$1 AND operation_key=$2", [ownerId, operationKey]);
    expect(tombstone.rows[0]).toEqual({ reason: "conversation_deleted" });
    await expect(inspectAgentOperationV1({ db: testDb.db, ownerId, operationKey, actionId, actionFingerprint: "same-key-content", keys }))
      .resolves.toEqual({ kind: "redacted_or_tombstoned" });
    const redactedExport = await exportAgentDataV1({ db: testDb.db, ownerId, exportedAt: "2026-12-01T10:01:00.000Z", keys });
    expect(redactedExport.conversations).toContainEqual(expect.objectContaining({ id: "conversation-delete-history", title: null }));
    expect(redactedExport.messages.some((item) => item.id === "message-delete-history")).toBe(false);
    expect(redactedExport.actions).toContainEqual(expect.objectContaining({ id: actionId, command: null, preview: null }));

    const originalRun = await testDb.query<{ request_fingerprint_envelope: string | null }>("SELECT request_fingerprint_envelope FROM agent_runs WHERE user_id=$1 AND id=$2", [ownerId, "run-delete-history"]);
    const admission = await testDb.query<{ run_id: string }>("SELECT run_id FROM agent_run_admission WHERE user_id=$1", [ownerId]);
    expect(originalRun.rows[0]!.request_fingerprint_envelope).toBeNull();
    expect(admission.rows[0]).toEqual({ run_id: "run-delete-history" });
    await expect(admitAt("run-delete-repeat", "conversation-delete-history", "request-delete-history", "same-key-content", "2026-12-01T10:02:00.000Z"))
      .rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(admitAt("run-delete-delayed", "conversation-delete-history", "request-delete-history", "same-key-content", "2027-01-01T10:00:00.000Z"))
      .rejects.toMatchObject({ code: "idempotency_conflict" });

    const domainTask = await testDb.query("SELECT title,status FROM personal_tasks WHERE id='history-domain-task' AND user_id=$1", [ownerId]);
    const domainEvent = await testDb.query("SELECT id FROM events WHERE id='history-domain-event' AND user_id=$1", [ownerId]);
    expect(domainTask.rows[0]).toEqual({ title: "Authoritative study task", status: "open" });
    expect(domainEvent.rows[0]).toEqual({ id: "history-domain-event" });
  });

  it("fences an expired worker with a monotonic generation and token", async () => {
    await conversation("conversation-fence");
    await admit("run-fence", "conversation-fence");
    const first = await claimAgentRunLeaseV1({ db: testDb.db, ownerId, runId: "run-fence", now });
    expect(first).not.toBeNull();
    await expect(claimAgentRunLeaseV1({ db: testDb.db, ownerId, runId: "run-fence", now: "2026-12-01T10:00:01.000Z" }))
      .resolves.toBeNull();
    const second = await claimAgentRunLeaseV1({ db: testDb.db, ownerId, runId: "run-fence", now: "2026-12-01T10:00:31.000Z" });
    expect(second?.generation).toBe((first?.generation ?? 0) + 1);
    expect(second?.leaseTokenHash).not.toBe(first?.leaseTokenHash);
    await expect(transitionAgentRunV1({ db: testDb.db, lease: first!, to: "completed", now: "2026-12-01T10:00:32.000Z" }))
      .rejects.toMatchObject({ code: "stale_lease" });
    await expect(transitionAgentRunV1({ db: testDb.db, lease: second!, to: "completed", now: "2026-12-01T10:00:32.000Z" }))
      .resolves.toBeUndefined();
  });

  it("stores the preview server-side and binds confirmation to its opaque presentation ID", async () => {
    await conversation("conversation-approval");
    await admit("run-approval", "conversation-approval");
    const lease = await claimAgentRunLeaseV1({ db: testDb.db, ownerId, runId: "run-approval", now });
    expect(lease).not.toBeNull();
    const actionId = "action-approval";
    const actionInput = { title: "Review chapter 4" } satisfies CanonicalJson;
    const identity = createActionIdentityV1({ actionId, ownerId, toolId: "mutation.personal_task.create", input: actionInput, targetRefs: [], expectedRevisions: [] });
    const command = validatedExecutionCommandV1Schema.parse({
      schemaVersion: 1,
      actionId,
      ownerId,
      ...identity,
      toolId: "mutation.personal_task.create",
      input: actionInput,
      targetRefs: [],
      expectedRevisions: [],
      authorization: {
        decisionId: "preview-decision",
        permissionRef: null,
        approvalRef: { entityType: "agent_approval", id: "preview-approval" },
        decisionSource: "user_confirmation",
        policyVersion: "policy-v1",
        permissionGrantVersion: null,
        decidedAt: now,
        expiresAt: "2026-12-01T10:30:00.000Z",
      },
      issuedAt: now,
    });
    await createAgentActionV1({ db: testDb.db, lease: lease!, command, catalogVersion: "catalog-v1", expiresAt: "2026-12-01T10:30:00.000Z", now, keys });
    await testDb.query("UPDATE agent_actions SET expires_at=$1 WHERE id=$2 AND user_id=$3", ["2026-12-01T10:32:00.000Z", actionId, ownerId]);
    await expect(recordActionPresentationV1({
      db: testDb.db,
      ownerId,
      actionId,
      summary: "Create the personal task: Review chapter 4",
      presentedAt: now,
      expiresAt: "2026-12-01T10:31:00.000Z",
      now,
      keys,
    })).rejects.toMatchObject({ code: "presentation_unavailable" });
    await testDb.query("UPDATE agent_actions SET expires_at=$1 WHERE id=$2 AND user_id=$3", ["2026-12-01T10:30:00.000Z", actionId, ownerId]);
    const presentation = await recordActionPresentationV1({
      db: testDb.db,
      ownerId,
      actionId,
      summary: "Create the personal task: Review chapter 4",
      presentedAt: now,
      expiresAt: "2026-12-01T10:30:00.000Z",
      now,
      keys,
    });
    await expect(recordActionPresentationV1({
      db: testDb.db,
      ownerId,
      actionId,
      summary: "Create the personal task: Review chapter 4",
      presentedAt: now,
      expiresAt: "2026-12-01T10:31:00.000Z",
      now,
      keys,
    })).rejects.toMatchObject({ code: "presentation_unavailable" });
    await expect(approvePresentedActionV1({ db: testDb.db, ownerId, actionId, presentationId: "client-invented-id", approvalId: "approval-bad", policyVersion: "policy-v1", now: "2026-12-01T10:05:00.000Z", keys }))
      .rejects.toMatchObject({ code: "presentation_unavailable" });
    await testDb.query("UPDATE agent_actions SET preview_expires_at=$1 WHERE id=$2 AND user_id=$3", ["2026-12-01T10:29:00.000Z", actionId, ownerId]);
    await expect(approvePresentedActionV1({ db: testDb.db, ownerId, actionId, presentationId: presentation.presentationId, approvalId: "approval-expiry-mismatch", policyVersion: "policy-v1", now: "2026-12-01T10:05:00.000Z", keys }))
      .rejects.toMatchObject({ code: "presentation_unavailable" });
    await testDb.query("UPDATE agent_actions SET preview_expires_at=$1,expires_at=$1 WHERE id=$2 AND user_id=$3", ["2026-12-01T10:29:00.000Z", actionId, ownerId]);
    await expect(approvePresentedActionV1({ db: testDb.db, ownerId, actionId, presentationId: presentation.presentationId, approvalId: "approval-action-expired", policyVersion: "policy-v1", now: "2026-12-01T10:05:00.000Z", keys }))
      .rejects.toMatchObject({ code: "presentation_unavailable" });
    await testDb.query("UPDATE agent_actions SET preview_expires_at=$1,expires_at=$2 WHERE id=$3 AND user_id=$4", [presentation.expiresAt, "2026-12-01T10:30:00.000Z", actionId, ownerId]);
    await expect(approvePresentedActionV1({ db: testDb.db, ownerId, actionId, presentationId: presentation.presentationId, approvalId: "approval-good", policyVersion: "policy-v1", now: "2026-12-01T10:05:00.000Z", keys }))
      .resolves.toEqual({ approvalId: "approval-good", actionId, presentationId: presentation.presentationId });
    const persisted = await testDb.query<{ presented_summary_hash_envelope: string; preview_envelope: string; action_fingerprint_envelope: string; status: string }>(
      "SELECT a.presented_summary_hash_envelope,a.preview_envelope,p.action_fingerprint_envelope,a.status FROM agent_actions a JOIN agent_approvals p ON p.action_id=a.id AND p.user_id=a.user_id WHERE a.id=$1 AND a.user_id=$2 AND p.id='approval-good'",
      [actionId, ownerId],
    );
    expect(persisted.rows[0]!.status).toBe("approved");
    expect(persisted.rows[0]!.preview_envelope).not.toContain(presentation.summary);
    expect(persisted.rows[0]!.presented_summary_hash_envelope).not.toContain(presentation.summaryHash);
    expect(persisted.rows[0]!.action_fingerprint_envelope).not.toContain(command.actionHash);

    await testDb.query(`INSERT INTO agent_permissions(id,user_id,permission_kind,scope,purpose,provider_scope,status,grant_version,granted_at,revoked_at,expires_at,source,policy_version,created_at,updated_at)
      VALUES($1,$2,'execution','study','create_personal_task','none','granted',1,$3,NULL,NULL,'user_confirmation','policy-v1',$3,$3)`, ["permission-revoke-test", ownerId, now]);
    await testDb.query("UPDATE agent_approvals SET permission_id=$1 WHERE id=$2 AND user_id=$3", ["permission-revoke-test", "approval-good", ownerId]);
    await expect(revokeAgentPermissionV1({ db: testDb.db, ownerId, permissionId: "permission-revoke-test", now })).resolves.toBe(true);
    const revoked = await testDb.query<{ status: string; terminal_at: string | null }>("SELECT status,terminal_at FROM agent_actions WHERE id=$1 AND user_id=$2", [actionId, ownerId]);
    expect(revoked.rows[0]).toMatchObject({ status: "rejected" });
    expect(new Date(revoked.rows[0]!.terminal_at!).toISOString()).toBe(now);
    await processAgentRetentionBatchV1({ db: testDb.db, ownerId, now: "2027-03-02T10:00:00.000Z" });
    const revokedContent = await testDb.query<{ payload_envelope: string | null; payload_fingerprint_envelope: string | null }>(
      "SELECT payload_envelope,payload_fingerprint_envelope FROM agent_actions WHERE id=$1 AND user_id=$2", [actionId, ownerId],
    );
    expect(revokedContent.rows[0]).toEqual({ payload_envelope: null, payload_fingerprint_envelope: null });
  });

  it("builds success receipts only from matching owner-scoped domain record and event evidence", async () => {
    await conversation("conversation-receipt");
    await admit("run-receipt", "conversation-receipt");
    const lease = await claimAgentRunLeaseV1({ db: testDb.db, ownerId, runId: "run-receipt", now });
    const actionId = "action-receipt";
    const actionInput = { title: "Review chapter 5" } satisfies CanonicalJson;
    const identity = createActionIdentityV1({ actionId, ownerId, toolId: "mutation.personal_task.create", input: actionInput, targetRefs: [], expectedRevisions: [] });
    const command = validatedExecutionCommandV1Schema.parse({
      schemaVersion: 1, actionId, ownerId, ...identity, toolId: "mutation.personal_task.create", input: actionInput,
      targetRefs: [], expectedRevisions: [], authorization: {
        decisionId: "decision-receipt", permissionRef: null,
        approvalRef: { entityType: "agent_approval", id: "approval-receipt" }, decisionSource: "user_confirmation",
        policyVersion: "policy-v1", permissionGrantVersion: null, decidedAt: now, expiresAt: "2026-12-01T10:30:00.000Z",
      }, issuedAt: now,
    });
    await createAgentActionV1({ db: testDb.db, lease: lease!, command, catalogVersion: "catalog-v1", expiresAt: command.authorization.expiresAt, now, keys });
    const siblingActionId = "action-receipt-sibling";
    const siblingInput = { title: "Review chapter 7" } satisfies CanonicalJson;
    const siblingIdentity = createActionIdentityV1({ actionId: siblingActionId, ownerId, toolId: "mutation.personal_task.create", input: siblingInput, targetRefs: [], expectedRevisions: [] });
    const siblingCommand = validatedExecutionCommandV1Schema.parse({
      schemaVersion: 1, actionId: siblingActionId, ownerId, ...siblingIdentity, toolId: "mutation.personal_task.create", input: siblingInput,
      targetRefs: [], expectedRevisions: [], authorization: {
        decisionId: "decision-receipt-sibling", permissionRef: null,
        approvalRef: { entityType: "agent_approval", id: "approval-receipt-sibling" }, decisionSource: "user_confirmation",
        policyVersion: "policy-v1", permissionGrantVersion: null, decidedAt: now, expiresAt: "2026-12-01T10:30:00.000Z",
      }, issuedAt: now,
    });
    await createAgentActionV1({ db: testDb.db, lease: lease!, command: siblingCommand, catalogVersion: "catalog-v1", expiresAt: siblingCommand.authorization.expiresAt, now, keys });
    const taskId = "domain-task-receipt";
    const eventId = "domain-event-receipt";
    await testDb.query("INSERT INTO personal_tasks(id,user_id,title,status,created_at,updated_at,completed_at) VALUES($1,$2,$3,'open',$4,$4,NULL)", [taskId, ownerId, actionInput.title, now]);
    await testDb.query("INSERT INTO events(id,user_id,type,payload_json,occurred_at,client_request_id,source,created_at) VALUES($1,$2,'personal_task.created',$3,$4,$5,'app',$4)", [eventId, ownerId, JSON.stringify({ taskId, request: { title: actionInput.title } }), now, command.operationKey]);
    await testDb.query("UPDATE agent_actions SET status='outcome_unknown',dispatch_generation=1,unknown_since=$1 WHERE id=$2 AND user_id=$3", [now, actionId, ownerId]);
    const receipt = await buildCommittedActionReceiptV1({ db: testDb.db, ownerId, actionId, keys });
    expect(receipt).toMatchObject({ status: "committed", actionId, operationKey: command.operationKey, ownerId, toolId: command.toolId });
    expect(receipt.recordRefs).toEqual([{ entityType: "personal_task", id: taskId, revision: new Date(now).toISOString() }]);
    expect(receipt.eventRefs).toEqual([eventId]);
    await testDb.query("UPDATE agent_runs SET status='outcome_unknown' WHERE id=$1 AND user_id=$2", ["run-receipt", ownerId]);
    const reconciled = await reconcileUnknownActionFromDatabaseV1({ db: testDb.db, ownerId, actionId, now: "2026-12-01T10:01:00.000Z", keys });
    expect(reconciled).toMatchObject({ status: "reconciled_committed", receipt: { actionId, ownerId, operationKey: command.operationKey } });
    const runWithPendingSibling = await testDb.query<{ status: string; terminal_at: string | null }>("SELECT status,terminal_at FROM agent_runs WHERE id=$1 AND user_id=$2", ["run-receipt", ownerId]);
    expect(runWithPendingSibling.rows[0]).toMatchObject({ status: "outcome_unknown", terminal_at: null });
    await processAgentRetentionBatchV1({ db: testDb.db, ownerId, now: "2027-03-02T10:00:00.000Z" });
    const partiallyCompletedRun = await testDb.query<{ status: string; terminal_at: string | null }>("SELECT status,terminal_at FROM agent_runs WHERE id=$1 AND user_id=$2", ["run-receipt", ownerId]);
    expect(partiallyCompletedRun.rows[0]).toMatchObject({ status: "partially_completed" });
    expect(new Date(partiallyCompletedRun.rows[0]!.terminal_at!).toISOString()).toBe("2027-03-02T10:00:00.000Z");
  });

  it("keeps inconclusive reconciliation unknown and marks only a locked authoritative absence as non-commit", async () => {
    await conversation("conversation-unknown");
    await admit("run-unknown", "conversation-unknown");
    const lease = await claimAgentRunLeaseV1({ db: testDb.db, ownerId, runId: "run-unknown", now });
    const actionId = "action-unknown";
    const actionInput = { title: "Review chapter 6" } satisfies CanonicalJson;
    const identity = createActionIdentityV1({ actionId, ownerId, toolId: "mutation.personal_task.create", input: actionInput, targetRefs: [], expectedRevisions: [] });
    const command = validatedExecutionCommandV1Schema.parse({
      schemaVersion: 1, actionId, ownerId, ...identity, toolId: "mutation.personal_task.create", input: actionInput,
      targetRefs: [], expectedRevisions: [], authorization: {
        decisionId: "decision-unknown", permissionRef: null,
        approvalRef: { entityType: "agent_approval", id: "approval-unknown" }, decisionSource: "user_confirmation",
        policyVersion: "policy-v1", permissionGrantVersion: null, decidedAt: now, expiresAt: "2026-12-01T10:30:00.000Z",
      }, issuedAt: now,
    });
    await createAgentActionV1({ db: testDb.db, lease: lease!, command, catalogVersion: "catalog-v1", expiresAt: command.authorization.expiresAt, now, keys });
    await testDb.query("UPDATE agent_actions SET status='outcome_unknown',dispatch_generation=1,unknown_since=$1 WHERE id=$2 AND user_id=$3", [now, actionId, ownerId]);
    await testDb.query("UPDATE agent_runs SET status='outcome_unknown' WHERE id=$1 AND user_id=$2", ["run-unknown", ownerId]);
    await testDb.query("INSERT INTO events(id,user_id,type,payload_json,occurred_at,client_request_id,source,created_at) VALUES($1,$2,'test.logged','{}',$3,$4,'app',$3)", ["inconclusive-event", ownerId, now, command.operationKey]);
    await expect(reconcileUnknownActionFromDatabaseV1({ db: testDb.db, ownerId, actionId, now: "2026-12-01T10:01:00.000Z", keys })).rejects.toThrow(/evidence/);
    const stillUnknown = await testDb.query<{ status: string }>("SELECT status FROM agent_actions WHERE id=$1 AND user_id=$2", [actionId, ownerId]);
    expect(stillUnknown.rows[0]!.status).toBe("outcome_unknown");
    await redactAgentConversationV1({ db: testDb.db, ownerId, conversationId: "conversation-unknown", now: "2026-12-01T10:02:00.000Z" });
    const retainedForReconciliation = await testDb.query<{ status: string; payload_envelope: string | null; redacted_at: string | null }>(
      "SELECT status,payload_envelope,redacted_at FROM agent_actions WHERE id=$1 AND user_id=$2", [actionId, ownerId],
    );
    expect(retainedForReconciliation.rows[0]!.status).toBe("outcome_unknown");
    expect(new Date(retainedForReconciliation.rows[0]!.redacted_at!).toISOString()).toBe("2026-12-01T10:02:00.000Z");
    expect(retainedForReconciliation.rows[0]!.payload_envelope).not.toBeNull();
    const redactedExport = await exportAgentDataV1({ db: testDb.db, ownerId, exportedAt: "2026-12-01T10:02:00.000Z", keys });
    expect(redactedExport.actions.find((item) => item.id === actionId)).toMatchObject({ command: null, preview: null });
    await testDb.query("DELETE FROM events WHERE id=$1 AND user_id=$2", ["inconclusive-event", ownerId]);
    const absence = await reconcileUnknownActionFromDatabaseV1({ db: testDb.db, ownerId, actionId, now: "2026-12-01T10:03:00.000Z", keys });
    expect(absence).toEqual({ status: "reconciled_failed" });
    const state = await testDb.query<{ status: string; payload_envelope: string | null; payload_fingerprint_envelope: string | null }>(
      "SELECT status,payload_envelope,payload_fingerprint_envelope FROM agent_actions WHERE id=$1 AND user_id=$2", [actionId, ownerId],
    );
    expect(state.rows[0]).toMatchObject({ status: "reconciled_failed", payload_envelope: null, payload_fingerprint_envelope: null });
    const failedRun = await testDb.query<{ status: string; terminal_at: string | null }>("SELECT status,terminal_at FROM agent_runs WHERE id=$1 AND user_id=$2", ["run-unknown", ownerId]);
    expect(failedRun.rows[0]).toMatchObject({ status: "failed" });
    expect(new Date(failedRun.rows[0]!.terminal_at!).toISOString()).toBe("2026-12-01T10:03:00.000Z");
    const failureReceipt = await testDb.query<{ outcome: string; domain_event_id: string | null; domain_entity_id: string | null; safe_summary_envelope: string | null }>(
      "SELECT outcome,domain_event_id,domain_entity_id,safe_summary_envelope FROM agent_action_receipts WHERE user_id=$1 AND action_id=$2", [ownerId, actionId],
    );
    expect(failureReceipt.rows[0]).toEqual({ outcome: "reconciled_failed", domain_event_id: null, domain_entity_id: null, safe_summary_envelope: null });
  });

  it("does not reveal another owner’s conversation and does not create a new run for a tombstoned request", async () => {
    await conversation("conversation-owner");
    await expect(admitAgentRunV1({
      db: testDb.db,
      ownerId: "other-owner",
      runId: "run-cross-owner",
      conversationId: "conversation-owner",
      clientRequestId: "request-cross-owner",
      requestFingerprintEnvelope: await requestEnvelope("run-cross-owner", "fingerprint", "other-owner"),
      intentVersion: "intent-v1",
      catalogVersion: "catalog-v1",
      now,
      keys,
    })).rejects.toMatchObject({ code: "conversation_unavailable" });

    await admit("run-tombstone", "conversation-owner");
    await testDb.query("INSERT INTO agent_operation_tombstones(user_id,operation_key,action_id,reason,created_at) VALUES($1,$2,$3,'payload_expired',$4)", [ownerId, "agent:v1:action-tombstone", "action-tombstone", now]);
    await expect(inspectAgentOperationV1({ db: testDb.db, ownerId, operationKey: "agent:v1:action-tombstone", actionId: "action-tombstone", actionFingerprint: "hash", keys }))
      .resolves.toEqual({ kind: "redacted_or_tombstoned" });
  });

  it("cancels a redacted run that has not proposed any actions", async () => {
    await conversation("conversation-redact-before-actions");
    await admit("run-redact-before-actions", "conversation-redact-before-actions");
    await expect(claimAgentRunLeaseV1({ db: testDb.db, ownerId, runId: "run-redact-before-actions", now })).resolves.not.toBeNull();
    await expect(redactAgentConversationV1({
      db: testDb.db, ownerId, conversationId: "conversation-redact-before-actions", now: "2026-12-01T10:01:00.000Z",
    })).resolves.toBe(true);
    const run = await testDb.query<{ status: string; terminal_at: string | null }>(
      "SELECT status,terminal_at FROM agent_runs WHERE id=$1 AND user_id=$2", ["run-redact-before-actions", ownerId],
    );
    expect(run.rows[0]).toMatchObject({ status: "cancelled" });
    expect(new Date(run.rows[0]!.terminal_at!).toISOString()).toBe("2026-12-01T10:01:00.000Z");
  });

  it("resolves an awaiting-user run after redaction rejects its pending action", async () => {
    await conversation("conversation-redact-awaiting");
    await admit("run-redact-awaiting", "conversation-redact-awaiting");
    const lease = await claimAgentRunLeaseV1({ db: testDb.db, ownerId, runId: "run-redact-awaiting", now });
    const actionId = "action-redact-awaiting";
    const actionInput = { title: "Review chapter 8" } satisfies CanonicalJson;
    const identity = createActionIdentityV1({ actionId, ownerId, toolId: "mutation.personal_task.create", input: actionInput, targetRefs: [], expectedRevisions: [] });
    const command = validatedExecutionCommandV1Schema.parse({
      schemaVersion: 1, actionId, ownerId, ...identity, toolId: "mutation.personal_task.create", input: actionInput,
      targetRefs: [], expectedRevisions: [], authorization: {
        decisionId: "decision-redact-awaiting", permissionRef: null,
        approvalRef: { entityType: "agent_approval", id: "approval-redact-awaiting" }, decisionSource: "user_confirmation",
        policyVersion: "policy-v1", permissionGrantVersion: null, decidedAt: now, expiresAt: "2026-12-01T10:30:00.000Z",
      }, issuedAt: now,
    });
    await createAgentActionV1({ db: testDb.db, lease: lease!, command, catalogVersion: "catalog-v1", expiresAt: command.authorization.expiresAt, now, keys });
    await transitionAgentRunV1({ db: testDb.db, lease: lease!, to: "awaiting_user", now });
    await redactAgentConversationV1({ db: testDb.db, ownerId, conversationId: "conversation-redact-awaiting", now: "2026-12-01T10:01:00.000Z" });
    const run = await testDb.query<{ status: string; terminal_at: string | null }>(
      "SELECT status,terminal_at FROM agent_runs WHERE id=$1 AND user_id=$2", ["run-redact-awaiting", ownerId],
    );
    expect(run.rows[0]).toMatchObject({ status: "failed" });
    expect(new Date(run.rows[0]!.terminal_at!).toISOString()).toBe("2026-12-01T10:01:00.000Z");
  });

  it("applies bounded retention and preserves operation tombstones after action payload expiry", async () => {
    await conversation("conversation-retention");
    await admit("run-retention", "conversation-retention");
    const actionId = "action-retention";
    const operationKey = "agent:v1:action-retention";
    const fingerprintEnvelope = await encryptEnvelopeV1("hash-value", {
      ownerId, table: "agent_actions", column: "payload_fingerprint_envelope", recordId: actionId, contentKind: "action_fingerprint", schemaVersion: 1,
    }, keys);
    const payloadEnvelope = await encryptEnvelopeV1("{\"title\":\"private task\"}", {
      ownerId, table: "agent_actions", column: "payload_envelope", recordId: actionId, contentKind: "action_payload", schemaVersion: 1,
    }, keys);
    const terminalAt = "2026-08-01T10:00:00.000Z";
    await testDb.query(`INSERT INTO agent_actions(id,user_id,run_id,tool_id,catalog_version,payload_schema_version,payload_envelope,payload_fingerprint_envelope,target_refs,expected_revisions,risk,status,operation_key,expires_at,created_at,updated_at,terminal_at)
      VALUES($1,$2,$3,'mutation.personal_task.create','catalog-v1',1,$4,$5,'[]','[]','R1','committed',$6,$7,$8,$8,$9)`, [
      actionId, ownerId, "run-retention", JSON.stringify(payloadEnvelope), JSON.stringify(fingerprintEnvelope), operationKey,
      "2026-12-01T11:00:00Z", now, terminalAt,
    ]);
    const result = await processAgentRetentionBatchV1({ db: testDb.db, ownerId, now });
    expect(result.actions).toBe(1);
    const row = await testDb.query<{ payload_envelope: string | null }>("SELECT payload_envelope FROM agent_actions WHERE user_id=$1 AND id=$2", [ownerId, actionId]);
    expect(row.rows[0]!.payload_envelope).toBeNull();
    await expect(inspectAgentOperationV1({ db: testDb.db, ownerId, operationKey, actionId, actionFingerprint: "hash-value", keys }))
      .resolves.toEqual({ kind: "redacted_or_tombstoned" });
  });
});
