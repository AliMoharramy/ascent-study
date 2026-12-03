import { randomBytes } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { withUserTransaction, type Db, type Tx } from "@/db/client";
import { committedActionReceiptV1Schema, validatedExecutionCommandV1Schema, utcDateTimeV1Schema, type CommittedActionReceiptV1 } from "@/agent/contracts/v1";
import { decryptEnvelopeV1, encryptEnvelopeV1, encryptedFieldEnvelopeV1Schema, type KeyProviderV1 } from "@/agent/crypto";
import { canonicalJsonV1, hasCanonicalCommandIdentityV1 } from "@/agent/identity";
import { recordAgentKeyOperationAuditInTransactionV1, resolveAgentRunFromActionOutcomesInTransactionV1 } from "@/agent/persistence";

const rows = async <T extends Record<string, unknown>>(tx: Tx, query: SQL): Promise<T[]> => (await tx.execute<T>(query)).rows as T[];
const fromEnvelope = (value: string) => encryptedFieldEnvelopeV1Schema.parse(JSON.parse(value));

function parseCommand(value: string) {
  try {
    const parsed = validatedExecutionCommandV1Schema.safeParse(JSON.parse(value));
    if (parsed.success) return parsed.data;
  } catch { /* The public error below deliberately omits stored content. */ }
  throw new AuthoritativeReceiptError();
}

export class AuthoritativeReceiptError extends Error {
  constructor() {
    super("Authoritative action evidence is unavailable or inconsistent");
    this.name = "AuthoritativeReceiptError";
  }
}

type EventEvidence = { id: string; type: string; payload_json: string; occurred_at: string; client_request_id: string | null };

async function loadCommandAndAction(tx: Tx, ownerId: string, actionId: string, keys: KeyProviderV1) {
  const action = (await rows<{
    id: string; owner_id: string; run_id: string; tool_id: string; operation_key: string; status: string;
    payload_envelope: string | null; payload_fingerprint_envelope: string | null; target_refs: string; expected_revisions: string; redacted_at: string | null;
  }>(tx, sql`
    SELECT id,user_id AS owner_id,run_id,tool_id,operation_key,status,payload_envelope,payload_fingerprint_envelope,target_refs,expected_revisions,redacted_at
      FROM agent_actions WHERE id=${actionId} AND user_id=${ownerId} FOR UPDATE
  `))[0];
  if (!action?.payload_envelope || !action.payload_fingerprint_envelope) throw new AuthoritativeReceiptError();
  const rawCommand = await decryptEnvelopeV1(fromEnvelope(action.payload_envelope), {
    ownerId, table: "agent_actions", column: "payload_envelope", recordId: actionId, contentKind: "action_payload", schemaVersion: 1,
  }, keys, "utf8");
  const fingerprint = await decryptEnvelopeV1(fromEnvelope(action.payload_fingerprint_envelope), {
    ownerId, table: "agent_actions", column: "payload_fingerprint_envelope", recordId: actionId, contentKind: "action_fingerprint", schemaVersion: 1,
  }, keys, "utf8");
  const command = parseCommand(rawCommand);
  if (
    command.ownerId !== ownerId || command.actionId !== action.id || command.toolId !== action.tool_id ||
    command.operationKey !== action.operation_key || command.actionHash !== fingerprint || !hasCanonicalCommandIdentityV1(command) ||
    canonicalJsonV1(JSON.parse(action.target_refs)) !== canonicalJsonV1(command.targetRefs) ||
    canonicalJsonV1(JSON.parse(action.expected_revisions)) !== canonicalJsonV1(command.expectedRevisions)
  ) throw new AuthoritativeReceiptError();
  return { action, command };
}

async function authoritativeEvidence(tx: Tx, ownerId: string, actionId: string, keys: KeyProviderV1) {
  const { action, command } = await loadCommandAndAction(tx, ownerId, actionId, keys);
  const event = (await rows<EventEvidence>(tx, sql`
    SELECT id,type,payload_json,occurred_at,client_request_id FROM events
     WHERE user_id=${ownerId} AND client_request_id=${action.operation_key} FOR UPDATE
  `))[0];
  if (!event) return { action, command, event: null, record: null };
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(event.payload_json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid");
    payload = parsed as Record<string, unknown>;
  } catch {
    throw new AuthoritativeReceiptError();
  }

  switch (command.toolId) {
    case "mutation.focus.manual_log": {
      if (event.type !== "focus.manual" || typeof payload.sessionId !== "string") throw new AuthoritativeReceiptError();
      const sessionId = payload.sessionId as string;
      const record = (await rows<{ id: string; user_id: string; status: string; manual: boolean; started_at: string; ended_at: string | null; minutes: number | null; game_day: string; kind: string; subject_id: string | null; chapter_id: string | null; updated_at: string }>(tx, sql`
        SELECT id,user_id,status,manual,started_at,ended_at,minutes,game_day,kind,subject_id,chapter_id,updated_at
          FROM focus_sessions WHERE id=${sessionId} AND user_id=${ownerId} FOR UPDATE
      `))[0];
      const expectedKind = command.input.kind ?? "other";
      const expectedSubject = command.input.subjectRef?.id ?? null;
      const expectedChapter = command.input.chapterRef?.id ?? null;
      if (!record || record.status !== "ended" || !record.manual || record.minutes !== command.input.minutes || record.game_day !== command.input.gameDay || record.started_at !== command.timeResolution.startAt || record.ended_at !== command.timeResolution.endAt || record.kind !== expectedKind || record.subject_id !== expectedSubject || record.chapter_id !== expectedChapter || payload.minutes !== command.input.minutes || payload.gameDay !== command.input.gameDay || payload.kind !== expectedKind || payload.subjectId !== expectedSubject || payload.chapterId !== expectedChapter || event.client_request_id !== action.operation_key) throw new AuthoritativeReceiptError();
      return { action, command, event, record: { id: record.id, type: "focus_session", revision: record.updated_at, summary: `Recorded a ${record.minutes}-minute focus session.` } };
    }
    case "mutation.tests.log": {
      if (event.type !== "test.logged" || typeof payload.testLogId !== "string") throw new AuthoritativeReceiptError();
      const record = (await rows<{ id: string; user_id: string; correct: number; wrong: number; blank: number; choices: number; game_day: string; subject_id: string | null; chapter_id: string | null; source_id: string | null; seconds: number | null; interleaved: boolean; updated_at: string }>(tx, sql`
        SELECT id,user_id,correct,wrong,blank,choices,game_day,subject_id,chapter_id,source_id,seconds,interleaved,updated_at FROM test_logs
         WHERE id=${payload.testLogId} AND user_id=${ownerId} FOR UPDATE
      `))[0];
      if (!record || record.correct !== command.input.correct || record.wrong !== command.input.wrong || record.blank !== command.input.blank || record.choices !== command.input.choices || record.game_day !== command.input.gameDay || record.subject_id !== (command.input.subjectRef?.id ?? null) || record.chapter_id !== (command.input.chapterRef?.id ?? null) || record.source_id !== (command.input.sourceRef?.id ?? null) || record.seconds !== (command.input.seconds ?? null) || record.interleaved !== (command.input.interleaved ?? false) || payload.correct !== record.correct || payload.wrong !== record.wrong || payload.blank !== record.blank || payload.gameDay !== record.game_day || event.client_request_id !== action.operation_key) throw new AuthoritativeReceiptError();
      return { action, command, event, record: { id: record.id, type: "test_log", revision: record.updated_at, summary: "Recorded the explicit test result." } };
    }
    case "mutation.personal_task.create": {
      if (event.type !== "personal_task.created" || typeof payload.taskId !== "string") throw new AuthoritativeReceiptError();
      const record = (await rows<{ id: string; user_id: string; title: string; created_at: string; updated_at: string }>(tx, sql`
        SELECT id,user_id,title,created_at,updated_at FROM personal_tasks WHERE id=${payload.taskId} AND user_id=${ownerId} FOR UPDATE
      `))[0];
      let eventTitle: unknown;
      try { eventTitle = (payload.request as { title?: unknown }).title; } catch { eventTitle = undefined; }
      if (!record || record.title !== command.input.title || eventTitle !== record.title || event.client_request_id !== action.operation_key) throw new AuthoritativeReceiptError();
      return { action, command, event, record: { id: record.id, type: "personal_task", revision: record.updated_at, summary: "Created the requested personal task." } };
    }
  }
}

function receiptFromEvidence(evidence: Awaited<ReturnType<typeof authoritativeEvidence>>, status: "committed" | "reconciled_committed"): CommittedActionReceiptV1 {
  if (!evidence.event || !evidence.record) throw new AuthoritativeReceiptError();
  return committedActionReceiptV1Schema.parse({
    schemaVersion: 1,
    status,
    actionId: evidence.action.id,
    ownerId: evidence.command.ownerId,
    operationKey: evidence.action.operation_key,
    actionHash: evidence.command.actionHash,
    recordRefs: [{ entityType: evidence.record.type, id: evidence.record.id, revision: evidence.record.revision }],
    eventRefs: [evidence.event.id],
    committedAt: new Date(evidence.event.occurred_at).toISOString(),
    safeSummary: evidence.record.summary,
    toolId: evidence.command.toolId,
  });
}

/** Success receipt construction is only reachable after owner-scoped record and matching event verification. */
export async function buildCommittedActionReceiptV1(input: { db: Db; ownerId: string; actionId: string; keys: KeyProviderV1 }): Promise<CommittedActionReceiptV1> {
  return withUserTransaction(input.db, input.ownerId, async (tx) => {
    const evidence = await authoritativeEvidence(tx, input.ownerId, input.actionId, input.keys);
    if (evidence.action.status !== "dispatching" && evidence.action.status !== "outcome_unknown" && evidence.action.status !== "committed") throw new AuthoritativeReceiptError();
    return receiptFromEvidence(evidence, "committed");
  });
}

/**
 * Reconciliation acquires the same owner advisory lock as domain writes. A keyed event and its domain row must have
 * committed together in the adapter transaction; a missing event after this lock is acquired proves no commit.
 * Any query error or malformed/mismatched event throws and leaves the action outcome unknown.
 */
export async function reconcileUnknownActionFromDatabaseV1(input: { db: Db; ownerId: string; actionId: string; now: string; keys: KeyProviderV1 }): Promise<{ status: "reconciled_failed" } | { status: "reconciled_committed"; receipt: CommittedActionReceiptV1 }> {
  if (!utcDateTimeV1Schema.safeParse(input.now).success) throw new AuthoritativeReceiptError();
  return withUserTransaction(input.db, input.ownerId, async (tx) => {
    const evidence = await authoritativeEvidence(tx, input.ownerId, input.actionId, input.keys);
    if (evidence.action.status !== "outcome_unknown") throw new AuthoritativeReceiptError();
    if (!evidence.event) {
      const receiptId = randomBytes(16).toString("hex");
      await tx.execute(sql`
        INSERT INTO agent_action_receipts(id,user_id,action_id,operation_key,domain_event_id,domain_entity_type,domain_entity_id,
          outcome,receipt_version,safe_summary_envelope,summary_redacted_at,created_at,committed_at,expires_at)
        VALUES(${receiptId},${input.ownerId},${input.actionId},${evidence.action.operation_key},NULL,NULL,NULL,
          'reconciled_failed',1,NULL,NULL,${input.now},NULL,${new Date(Date.parse(input.now) + 365 * 86_400_000).toISOString()})
      `);
      await tx.execute(sql`
        UPDATE agent_actions SET status='reconciled_failed',terminal_at=${input.now},updated_at=${input.now},failure_code='authoritative_no_commit',
          payload_envelope=CASE WHEN redacted_at IS NOT NULL THEN NULL ELSE payload_envelope END,
          payload_fingerprint_envelope=CASE WHEN redacted_at IS NOT NULL THEN NULL ELSE payload_fingerprint_envelope END
         WHERE id=${input.actionId} AND user_id=${input.ownerId} AND status='outcome_unknown'
      `);
      await resolveAgentRunFromActionOutcomesInTransactionV1(tx, input.ownerId, evidence.action.run_id, input.now);
      return { status: "reconciled_failed" };
    }
    const receipt = receiptFromEvidence(evidence, "reconciled_committed");
    const receiptId = randomBytes(16).toString("hex");
    const summaryEnvelope = evidence.action.redacted_at === null ? await encryptEnvelopeV1(receipt.safeSummary, {
      ownerId: input.ownerId, table: "agent_action_receipts", column: "safe_summary_envelope", recordId: receiptId,
      contentKind: "receipt_summary", schemaVersion: 1,
    }, input.keys) : null;
    await tx.execute(sql`
      INSERT INTO agent_action_receipts(id,user_id,action_id,operation_key,domain_event_id,domain_entity_type,domain_entity_id,
        outcome,receipt_version,safe_summary_envelope,summary_redacted_at,created_at,committed_at,expires_at)
      VALUES(${receiptId},${input.ownerId},${input.actionId},${receipt.operationKey},${receipt.eventRefs[0]},
        ${receipt.recordRefs[0]!.entityType},${receipt.recordRefs[0]!.id},'reconciled_committed',1,${summaryEnvelope ? JSON.stringify(summaryEnvelope) : null},
        ${summaryEnvelope ? null : input.now},${input.now},${receipt.committedAt},${new Date(Date.parse(input.now) + 365 * 86_400_000).toISOString()})
    `);
    if (summaryEnvelope) await recordAgentKeyOperationAuditInTransactionV1(tx, {
      schemaVersion: 1, operation: "envelope_created", ownerId: input.ownerId, recordId: receiptId,
      fromKeyVersion: null, toKeyVersion: summaryEnvelope.keyVersion, occurredAt: input.now, outcome: "succeeded",
    });
    await tx.execute(sql`
      UPDATE agent_actions SET status='reconciled_committed',terminal_at=${input.now},updated_at=${input.now},failure_code=NULL,
        payload_envelope=CASE WHEN redacted_at IS NOT NULL THEN NULL ELSE payload_envelope END,
        payload_fingerprint_envelope=CASE WHEN redacted_at IS NOT NULL THEN NULL ELSE payload_fingerprint_envelope END
       WHERE id=${input.actionId} AND user_id=${input.ownerId} AND status='outcome_unknown'
    `);
    await resolveAgentRunFromActionOutcomesInTransactionV1(tx, input.ownerId, evidence.action.run_id, input.now);
    return { status: "reconciled_committed", receipt };
  });
}
