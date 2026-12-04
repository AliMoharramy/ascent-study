import { createHash, randomBytes } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { withUserTransaction, type Db, type Tx } from "@/db/client";
import { canonicalJsonV1, hasCanonicalCommandIdentityV1 } from "@/agent/identity";
import { assertRunTransitionV1, isCurrentLeaseV1, nextLeaseGenerationV1, resolveRunOutcomeV1, type ActionStateV1, type RunLeaseV1, type RunStateV1 } from "@/agent/state";
import { agentKeyOperationAuditV1Schema, decryptEnvelopeV1, encryptEnvelopeV1, encryptedFieldEnvelopeV1Schema, type AgentKeyOperationAuditV1, type EncryptedFieldEnvelopeV1, type KeyProviderV1 } from "@/agent/crypto";
import { agentApprovalV1Schema, authoritativeActionPresentationV1Schema, utcDateTimeV1Schema, validatedExecutionCommandV1Schema, type AgentApprovalV1, type AuthoritativeActionPresentationV1, type ValidatedExecutionCommandV1 } from "@/agent/contracts/v1";
import { createAuthoritativePresentationV1, staticActionRiskV1 } from "@/agent/policy";
import { newId } from "@/lib/ids";
import { agentIntakeDiagnosticCodeV1Schema, type AgentIntakeDiagnosticCodeV1 } from "@/agent/intake/diagnostics.v1";

export type AgentOperationStateV1 =
  | { kind: "never_used" }
  | { kind: "matching_replay"; actionId: string; status: string }
  | { kind: "payload_conflict" }
  | { kind: "redacted_or_tombstoned" }
  | { kind: "outcome_unknown"; actionId: string };

export class AgentPersistenceError extends Error {
  constructor(readonly code: "invalid_time" | "conversation_unavailable" | "active_run_exists" | "stale_lease" | "invalid_transition" | "idempotency_conflict" | "operation_tombstoned" | "presentation_unavailable" | "permission_unavailable" | "target_mismatch" | "corrupt_record" | "authorization_unavailable" | "export_too_large" | "planner_request_exhausted" | "invalid_message") {
    super("Agent persistence operation failed: " + code);
    this.name = "AgentPersistenceError";
  }
}

const validTime = (value: string): number => {
  if (!utcDateTimeV1Schema.safeParse(value).success) throw new AgentPersistenceError("invalid_time");
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new AgentPersistenceError("invalid_time");
  return parsed;
};

const envelopeText = (envelope: EncryptedFieldEnvelopeV1): string => JSON.stringify(encryptedFieldEnvelopeV1Schema.parse(envelope));
const envelopeFromText = (value: string): EncryptedFieldEnvelopeV1 => encryptedFieldEnvelopeV1Schema.parse(JSON.parse(value));
const executeRows = async <T extends Record<string, unknown>>(tx: Tx, query: SQL): Promise<T[]> => (await tx.execute<T>(query)).rows as T[];
const digestToken = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");
const MAX_AGENT_EXPORT_RECORDS = 2_000;
const MAX_AGENT_EXPORT_PLAINTEXT_BYTES = 5 * 1024 * 1024;
const MAX_AGENT_EXPORT_RESPONSE_BYTES = 10 * 1024 * 1024;

function isPostgresUniqueViolation(error: unknown): boolean {
  const seen = new Set<object>();
  let current = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object" && !seen.has(current); depth++) {
    seen.add(current);
    if ("code" in current && (current as { code?: unknown }).code === "23505") return true;
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

/** Resolve a run after an action outcome changes, once every child action has a final outcome. */
export async function resolveAgentRunFromActionOutcomesInTransactionV1(tx: Tx, ownerId: string, runId: string, now: string): Promise<void> {
  const run = (await executeRows<{ status: RunStateV1 }>(tx, sql`
    SELECT status FROM agent_runs WHERE id=${runId} AND user_id=${ownerId} FOR UPDATE
  `))[0];
  if (!run || (run.status !== "running" && run.status !== "awaiting_user" && run.status !== "outcome_unknown")) return;
  const actions = await executeRows<{ status: ActionStateV1 }>(tx, sql`
    SELECT status FROM agent_actions WHERE run_id=${runId} AND user_id=${ownerId}
  `);
  const outcome = resolveRunOutcomeV1(actions.map(({ status }) => status));
  if (outcome === "running") return;
  if (outcome === "outcome_unknown" && run.status === "outcome_unknown") return;
  assertRunTransitionV1(run.status, outcome);
  if (outcome === "outcome_unknown") {
    await tx.execute(sql`
      UPDATE agent_runs SET status='outcome_unknown',terminal_at=NULL,updated_at=${now}
       WHERE id=${runId} AND user_id=${ownerId} AND status=${run.status}
    `);
    await tx.execute(sql`
      UPDATE agent_run_admission SET lease_token_hash=NULL,lease_expires_at=NULL,updated_at=${now}
       WHERE user_id=${ownerId} AND run_id=${runId}
    `);
    return;
  }
  await tx.execute(sql`
    UPDATE agent_runs SET status=${outcome},terminal_at=${now},updated_at=${now}
     WHERE id=${runId} AND user_id=${ownerId} AND status IN ('running','awaiting_user','outcome_unknown')
  `);
  await tx.execute(sql`
    UPDATE agent_run_admission SET lease_token_hash=NULL,lease_expires_at=NULL,updated_at=${now}
     WHERE user_id=${ownerId} AND run_id=${runId}
  `);
}

function parseValidatedCommand(value: unknown): ValidatedExecutionCommandV1 {
  const parsed = validatedExecutionCommandV1Schema.safeParse(value);
  if (!parsed.success) throw new AgentPersistenceError("corrupt_record");
  return parsed.data;
}

function parseStoredValidatedCommand(value: string): ValidatedExecutionCommandV1 {
  try { return parseValidatedCommand(JSON.parse(value)); }
  catch { throw new AgentPersistenceError("corrupt_record"); }
}

/** Persist content-free key lifecycle evidence in the same transaction as the envelope write. */
export async function recordAgentKeyOperationAuditInTransactionV1(tx: Tx, event: AgentKeyOperationAuditV1): Promise<void> {
  const parsed = agentKeyOperationAuditV1Schema.parse(event);
  await tx.execute(sql`
    INSERT INTO agent_key_audit(id,user_id,record_id,operation,from_key_version,to_key_version,occurred_at,outcome)
    VALUES(${newId()},${parsed.ownerId},${parsed.recordId},${parsed.operation},${parsed.fromKeyVersion},${parsed.toKeyVersion},${parsed.occurredAt},${parsed.outcome})
  `);
}

async function recordEnvelopeCreated(tx: Tx, ownerId: string, recordId: string, envelope: EncryptedFieldEnvelopeV1, now: string): Promise<void> {
  await recordAgentKeyOperationAuditInTransactionV1(tx, {
    schemaVersion: 1, operation: "envelope_created", ownerId, recordId,
    fromKeyVersion: null, toKeyVersion: envelope.keyVersion, occurredAt: now, outcome: "succeeded",
  });
}

async function assertCurrentLeaseInTransaction(tx: Tx, lease: RunLeaseV1, now: string): Promise<void> {
  const admission = (await executeRows<{ run_id: string; lease_generation: number; lease_token_hash: string | null; lease_expires_at: string | null }>(tx, sql`
    SELECT run_id,lease_generation,lease_token_hash,lease_expires_at FROM agent_run_admission WHERE user_id=${lease.ownerId} FOR UPDATE
  `))[0];
  if (!admission?.lease_token_hash || !admission.lease_expires_at || !isCurrentLeaseV1({
    lease: { ...lease, expiresAt: admission.lease_expires_at }, ownerId: lease.ownerId, runId: admission.run_id,
    generation: admission.lease_generation, leaseTokenHash: admission.lease_token_hash, now,
  })) throw new AgentPersistenceError("stale_lease");
}

function normalizedRevision(value: string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

async function validateCurrentTargetsInTransaction(tx: Tx, ownerId: string, command: ValidatedExecutionCommandV1): Promise<void> {
  for (const target of command.targetRefs) {
    let revision: string | null = null;
    let entitySubjectId: string | null = null;
    if (target.entityType === "subject") {
      const row = (await executeRows<{ updated_at: string }>(tx, sql`SELECT updated_at FROM subjects WHERE id=${target.id} FOR SHARE`))[0];
      if (!row) throw new AgentPersistenceError("target_mismatch");
      revision = normalizedRevision(row.updated_at);
    } else if (target.entityType === "chapter") {
      const row = (await executeRows<{ updated_at: string; subject_id: string }>(tx, sql`SELECT updated_at,subject_id FROM chapters WHERE id=${target.id} FOR SHARE`))[0];
      if (!row) throw new AgentPersistenceError("target_mismatch");
      revision = normalizedRevision(row.updated_at);
      entitySubjectId = row.subject_id;
    } else if (target.entityType === "test_source") {
      const row = (await executeRows<{ updated_at: string | null; user_id: string | null; subject_id: string | null }>(tx, sql`SELECT updated_at,user_id,subject_id FROM test_sources WHERE id=${target.id} FOR SHARE`))[0];
      if (!row || (row.user_id !== null && row.user_id !== ownerId)) throw new AgentPersistenceError("target_mismatch");
      revision = row.updated_at === null ? null : normalizedRevision(row.updated_at);
      entitySubjectId = row.subject_id;
    } else {
      throw new AgentPersistenceError("target_mismatch");
    }
    if (target.revision !== revision) throw new AgentPersistenceError("target_mismatch");
    const binding = command.expectedRevisions.find((item) => item.target.entityType === target.entityType && item.target.id === target.id);
    if ((revision === null && binding) || (revision !== null && binding?.revision !== revision)) throw new AgentPersistenceError("target_mismatch");
    if (entitySubjectId !== null) {
      const subject = command.targetRefs.find((item) => item.entityType === "subject");
      if (subject && subject.id !== entitySubjectId) throw new AgentPersistenceError("target_mismatch");
    }
  }
}

const actionEnvelopeContext = (ownerId: string, actionId: string, column: "payload_envelope" | "payload_fingerprint_envelope"): Parameters<typeof encryptEnvelopeV1>[1] => ({
  ownerId, table: "agent_actions", column, recordId: actionId,
  contentKind: column === "payload_envelope" ? "action_payload" : "action_fingerprint", schemaVersion: 1,
});

/** Durable action admission checks the lease and operation tombstone in one owner-locked transaction. */
export async function createAgentActionV1(input: {
  db: Db;
  lease: RunLeaseV1;
  command: ValidatedExecutionCommandV1;
  catalogVersion: string;
  expiresAt: string;
  now: string;
  keys: KeyProviderV1;
}): Promise<{ kind: "created"; actionId: string } | { kind: "replay"; actionId: string; status: string }> {
  validTime(input.now);
  const actionExpiry = validTime(input.expiresAt);
  const command = parseValidatedCommand(input.command);
  if (command.ownerId !== input.lease.ownerId || !hasCanonicalCommandIdentityV1(command)) throw new AgentPersistenceError("idempotency_conflict");
  const now = Date.parse(input.now);
  if (
    Date.parse(command.issuedAt) > now || Date.parse(command.authorization.decidedAt) > now ||
    Date.parse(command.authorization.expiresAt) <= now || actionExpiry <= now || actionExpiry > Date.parse(command.authorization.expiresAt)
  ) throw new AgentPersistenceError("authorization_unavailable");
  const payloadEnvelope = await encryptEnvelopeV1(JSON.stringify(command), actionEnvelopeContext(command.ownerId, command.actionId, "payload_envelope"), input.keys);
  const fingerprintEnvelope = await encryptEnvelopeV1(command.actionHash, actionEnvelopeContext(command.ownerId, command.actionId, "payload_fingerprint_envelope"), input.keys);
  return withUserTransaction(input.db, input.lease.ownerId, async (tx) => {
    await assertCurrentLeaseInTransaction(tx, input.lease, input.now);
    await validateCurrentTargetsInTransaction(tx, command.ownerId, command);
    const tombstone = (await executeRows<{ operation_key: string }>(tx, sql`
      SELECT operation_key FROM agent_operation_tombstones WHERE user_id=${command.ownerId} AND operation_key=${command.operationKey}
    `))[0];
    if (tombstone) throw new AgentPersistenceError("operation_tombstoned");
    const existing = (await executeRows<{ id: string; status: string; payload_fingerprint_envelope: string | null }>(tx, sql`
      SELECT id,status,payload_fingerprint_envelope FROM agent_actions WHERE user_id=${command.ownerId} AND operation_key=${command.operationKey} FOR UPDATE
    `))[0];
    if (existing) {
      if (!existing.payload_fingerprint_envelope) throw new AgentPersistenceError("operation_tombstoned");
      const prior = await decryptEnvelopeV1(JSON.parse(existing.payload_fingerprint_envelope), actionEnvelopeContext(command.ownerId, existing.id, "payload_fingerprint_envelope"), input.keys, "utf8");
      if (prior !== command.actionHash || existing.id !== command.actionId) throw new AgentPersistenceError("idempotency_conflict");
      return { kind: "replay", actionId: existing.id, status: existing.status };
    }
    const run = (await executeRows<{ status: string }>(tx, sql`SELECT status FROM agent_runs WHERE id=${input.lease.runId} AND user_id=${command.ownerId} FOR UPDATE`))[0];
    if (!run || run.status !== "running") throw new AgentPersistenceError("stale_lease");
    await tx.execute(sql`
      INSERT INTO agent_actions(id,user_id,run_id,tool_id,catalog_version,payload_schema_version,payload_envelope,payload_fingerprint_envelope,
        target_refs,expected_revisions,risk,status,operation_key,presentation_id,preview_envelope,presented_summary_hash_envelope,
        presented_at,preview_expires_at,expires_at,dispatch_generation,created_at,updated_at,terminal_at,redacted_at,unknown_since,manual_escalated_at,failure_code)
      VALUES(${command.actionId},${command.ownerId},${input.lease.runId},${command.toolId},${input.catalogVersion},1,${JSON.stringify(payloadEnvelope)},
        ${JSON.stringify(fingerprintEnvelope)},${canonicalJsonV1(command.targetRefs)},${canonicalJsonV1(command.expectedRevisions)},'R1','proposed',
        ${command.operationKey},NULL,NULL,NULL,NULL,NULL,${input.expiresAt},NULL,${input.now},${input.now},NULL,NULL,NULL,NULL,NULL)
    `);
    await recordEnvelopeCreated(tx, command.ownerId, command.actionId, payloadEnvelope, input.now);
    await recordEnvelopeCreated(tx, command.ownerId, command.actionId, fingerprintEnvelope, input.now);
    await tx.execute(sql`UPDATE agent_runs SET write_action_count=write_action_count+1,updated_at=${input.now} WHERE id=${input.lease.runId} AND user_id=${command.ownerId}`);
    return { kind: "created", actionId: command.actionId };
  });
}

/** Stores the server-built preview and its hash before it is returned for user rendering. */
export async function recordActionPresentationV1(input: {
  db: Db;
  ownerId: string;
  actionId: string;
  summary: string;
  presentedAt: string;
  expiresAt: string;
  now: string;
  keys: KeyProviderV1;
}): Promise<AuthoritativeActionPresentationV1> {
  validTime(input.now);
  validTime(input.presentedAt);
  validTime(input.expiresAt);
  if (Date.parse(input.expiresAt) <= Date.parse(input.presentedAt) || Date.parse(input.now) < Date.parse(input.presentedAt)) {
    throw new AgentPersistenceError("presentation_unavailable");
  }
  return withUserTransaction(input.db, input.ownerId, async (tx) => {
    const action = (await executeRows<{ tool_id: string; operation_key: string; status: string; payload_envelope: string | null; payload_fingerprint_envelope: string | null; target_refs: string; expected_revisions: string; expires_at: string }>(tx, sql`
      SELECT tool_id,operation_key,status,payload_envelope,payload_fingerprint_envelope,target_refs,expected_revisions,expires_at FROM agent_actions
       WHERE id=${input.actionId} AND user_id=${input.ownerId} FOR UPDATE
    `))[0];
    if (!action || !action.payload_envelope || !action.payload_fingerprint_envelope || !["proposed","awaiting_user"].includes(action.status)) {
      throw new AgentPersistenceError("presentation_unavailable");
    }
    const command = parseStoredValidatedCommand(await decryptEnvelopeV1(JSON.parse(action.payload_envelope), actionEnvelopeContext(input.ownerId, input.actionId, "payload_envelope"), input.keys, "utf8"));
    const actionExpiry = Date.parse(action.expires_at);
    if (!Number.isFinite(actionExpiry) || actionExpiry <= Date.parse(input.now) || Date.parse(input.expiresAt) > actionExpiry || Date.parse(input.expiresAt) > Date.parse(command.authorization.expiresAt)) {
      throw new AgentPersistenceError("presentation_unavailable");
    }
    await validateCurrentTargetsInTransaction(tx, input.ownerId, command);
    const fingerprint = await decryptEnvelopeV1(JSON.parse(action.payload_fingerprint_envelope), actionEnvelopeContext(input.ownerId, input.actionId, "payload_fingerprint_envelope"), input.keys, "utf8");
    let presentation: AuthoritativeActionPresentationV1;
    try {
      presentation = createAuthoritativePresentationV1({
        presentationId: newId(), command, summary: input.summary, presentedAt: input.presentedAt, expiresAt: input.expiresAt,
      });
    } catch { throw new AgentPersistenceError("presentation_unavailable"); }
    if (command.actionHash !== fingerprint || presentation.ownerId !== input.ownerId || presentation.actionId !== input.actionId || presentation.toolId !== action.tool_id || presentation.actionHash !== fingerprint || presentation.policyVersion !== command.authorization.policyVersion || canonicalJsonV1(JSON.parse(action.target_refs)) !== canonicalJsonV1(command.targetRefs) || canonicalJsonV1(JSON.parse(action.expected_revisions)) !== canonicalJsonV1(command.expectedRevisions) || Date.parse(presentation.expiresAt) <= Date.parse(input.now)) {
      throw new AgentPersistenceError("presentation_unavailable");
    }
    const previewEnvelope = await encryptEnvelopeV1(JSON.stringify(presentation), { ownerId: input.ownerId, table: "agent_actions", column: "preview_envelope", recordId: input.actionId, contentKind: "action_preview", schemaVersion: 1 }, input.keys);
    const summaryEnvelope = await encryptEnvelopeV1(presentation.summaryHash, { ownerId: input.ownerId, table: "agent_actions", column: "presented_summary_hash_envelope", recordId: input.actionId, contentKind: "action_summary_hash", schemaVersion: 1 }, input.keys);
    await tx.execute(sql`
      UPDATE agent_actions SET status='awaiting_user',presentation_id=${presentation.presentationId},preview_envelope=${JSON.stringify(previewEnvelope)},
        presented_summary_hash_envelope=${JSON.stringify(summaryEnvelope)},presented_at=${presentation.presentedAt},preview_expires_at=${presentation.expiresAt},updated_at=${input.now}
       WHERE id=${input.actionId} AND user_id=${input.ownerId}
    `);
    await recordEnvelopeCreated(tx, input.ownerId, input.actionId, previewEnvelope, input.now);
    await recordEnvelopeCreated(tx, input.ownerId, input.actionId, summaryEnvelope, input.now);
    return presentation;
  });
}

/** The confirmation endpoint accepts only the persisted presentation ID; all approval fields come from server storage. */
export async function approvePresentedActionV1(input: {
  db: Db;
  ownerId: string;
  actionId: string;
  presentationId: string;
  approvalId: string;
  policyVersion: string;
  now: string;
  keys: KeyProviderV1;
}): Promise<{ approvalId: string; actionId: string; presentationId: string }> {
  validTime(input.now);
  return withUserTransaction(input.db, input.ownerId, async (tx) => {
    const action = (await executeRows<{ tool_id: string; operation_key: string; status: string; payload_envelope: string | null; payload_fingerprint_envelope: string | null; target_refs: string; expected_revisions: string; presentation_id: string | null; preview_envelope: string | null; presented_summary_hash_envelope: string | null; preview_expires_at: string | null; presented_at: string | null; expires_at: string }>(tx, sql`
      SELECT tool_id,operation_key,status,payload_envelope,payload_fingerprint_envelope,presentation_id,preview_envelope,
        target_refs,expected_revisions,presented_summary_hash_envelope,preview_expires_at,presented_at,expires_at FROM agent_actions
       WHERE id=${input.actionId} AND user_id=${input.ownerId} FOR UPDATE
    `))[0];
    if (!action || action.status !== "awaiting_user" || action.presentation_id !== input.presentationId || !action.payload_envelope || !action.payload_fingerprint_envelope || !action.preview_envelope || !action.presented_summary_hash_envelope || !action.preview_expires_at || !action.presented_at || Date.parse(action.preview_expires_at) <= Date.parse(input.now) || Date.parse(action.expires_at) <= Date.parse(input.now) || Date.parse(action.presented_at) > Date.parse(input.now)) {
      throw new AgentPersistenceError("presentation_unavailable");
    }
    const command = parseStoredValidatedCommand(await decryptEnvelopeV1(JSON.parse(action.payload_envelope), actionEnvelopeContext(input.ownerId, input.actionId, "payload_envelope"), input.keys, "utf8"));
    await validateCurrentTargetsInTransaction(tx, input.ownerId, command);
    const fingerprint = await decryptEnvelopeV1(JSON.parse(action.payload_fingerprint_envelope), actionEnvelopeContext(input.ownerId, input.actionId, "payload_fingerprint_envelope"), input.keys, "utf8");
    let presentation: AuthoritativeActionPresentationV1;
    try {
      const parsed = authoritativeActionPresentationV1Schema.safeParse(JSON.parse(await decryptEnvelopeV1(JSON.parse(action.preview_envelope), { ownerId: input.ownerId, table: "agent_actions", column: "preview_envelope", recordId: input.actionId, contentKind: "action_preview", schemaVersion: 1 }, input.keys, "utf8")));
      if (!parsed.success) throw new Error("invalid");
      presentation = parsed.data;
    } catch { throw new AgentPersistenceError("corrupt_record"); }
    const summaryHash = await decryptEnvelopeV1(JSON.parse(action.presented_summary_hash_envelope), { ownerId: input.ownerId, table: "agent_actions", column: "presented_summary_hash_envelope", recordId: input.actionId, contentKind: "action_summary_hash", schemaVersion: 1 }, input.keys, "utf8");
    if (Date.parse(action.preview_expires_at) !== Date.parse(presentation.expiresAt) || Date.parse(presentation.expiresAt) > Date.parse(action.expires_at) || Date.parse(presentation.expiresAt) > Date.parse(command.authorization.expiresAt) || Date.parse(command.authorization.expiresAt) <= Date.parse(input.now)) {
      throw new AgentPersistenceError("presentation_unavailable");
    }
    let expectedPresentation: AuthoritativeActionPresentationV1;
    try { expectedPresentation = createAuthoritativePresentationV1({ presentationId: input.presentationId, command, summary: presentation.summary, presentedAt: presentation.presentedAt, expiresAt: presentation.expiresAt }); }
    catch { throw new AgentPersistenceError("presentation_unavailable"); }
    if (!hasCanonicalCommandIdentityV1(command) || command.ownerId !== input.ownerId || command.actionId !== input.actionId || command.toolId !== action.tool_id || command.operationKey !== action.operation_key || command.actionHash !== fingerprint || summaryHash !== presentation.summaryHash || expectedPresentation.summaryHash !== presentation.summaryHash || presentation.policyVersion !== input.policyVersion || canonicalJsonV1(JSON.parse(action.target_refs)) !== canonicalJsonV1(command.targetRefs) || canonicalJsonV1(JSON.parse(action.expected_revisions)) !== canonicalJsonV1(command.expectedRevisions)) {
      throw new AgentPersistenceError("presentation_unavailable");
    }
    const risk = staticActionRiskV1(command.toolId);
    if (!risk) throw new AgentPersistenceError("presentation_unavailable");
    const authorization = {
      decisionId: input.approvalId,
      permissionRef: null,
      approvalRef: { entityType: "agent_approval" as const, id: input.approvalId },
      decisionSource: "user_confirmation" as const,
      policyVersion: input.policyVersion,
      permissionGrantVersion: null,
      decidedAt: input.now,
      expiresAt: presentation.expiresAt,
    };
    const approvedCommand = parseValidatedCommand({ ...command, authorization, issuedAt: input.now });
    const parsedApproval = agentApprovalV1Schema.safeParse({
      schemaVersion: 1,
      id: input.approvalId,
      ownerId: input.ownerId,
      actionId: input.actionId,
      actionHash: command.actionHash,
      toolId: command.toolId,
      targetRefs: presentation.targetRefs,
      expectedRevisions: presentation.expectedRevisions,
      decision: "approved",
      source: "user_confirmation",
      permissionRef: null,
      permissionGrantVersion: null,
      risk: risk.risk,
      fieldSet: presentation.fieldSet,
      dataCategories: presentation.dataCategories,
      policyVersion: presentation.policyVersion,
      presentationId: presentation.presentationId,
      presentedSummaryHash: presentation.summaryHash,
      decidedAt: input.now,
      expiresAt: presentation.expiresAt,
    });
    if (!parsedApproval.success) throw new AgentPersistenceError("presentation_unavailable");
    const approval: AgentApprovalV1 = parsedApproval.data;
    const actionFingerprintEnvelope = await encryptEnvelopeV1(approval.actionHash, { ownerId: input.ownerId, table: "agent_approvals", column: "action_fingerprint_envelope", recordId: input.approvalId, contentKind: "action_fingerprint", schemaVersion: 1 }, input.keys);
    const summaryEnvelope = await encryptEnvelopeV1(approval.presentedSummaryHash, { ownerId: input.ownerId, table: "agent_approvals", column: "presented_summary_hash_envelope", recordId: input.approvalId, contentKind: "action_summary_hash", schemaVersion: 1 }, input.keys);
    const newPayloadEnvelope = await encryptEnvelopeV1(JSON.stringify(approvedCommand), actionEnvelopeContext(input.ownerId, input.actionId, "payload_envelope"), input.keys);
    await tx.execute(sql`
      INSERT INTO agent_approvals(id,user_id,action_id,action_fingerprint_envelope,target_refs,expected_revisions,risk,decision,source,
        permission_id,permission_grant_version,policy_version,presentation_id,presented_summary_hash_envelope,field_set,data_categories,
        decided_at,expires_at,redacted_at,created_at)
      VALUES(${approval.id},${approval.ownerId},${approval.actionId},${JSON.stringify(actionFingerprintEnvelope)},${canonicalJsonV1(approval.targetRefs)},
        ${canonicalJsonV1(approval.expectedRevisions)},${approval.risk},${approval.decision},${approval.source},NULL,NULL,${approval.policyVersion},
        ${approval.presentationId},${JSON.stringify(summaryEnvelope)},${canonicalJsonV1(approval.fieldSet)},${canonicalJsonV1(approval.dataCategories)},
        ${approval.decidedAt},${approval.expiresAt},NULL,${input.now})
    `);
    await tx.execute(sql`
      UPDATE agent_actions SET status='approved',payload_envelope=${JSON.stringify(newPayloadEnvelope)},updated_at=${input.now}
       WHERE id=${input.actionId} AND user_id=${input.ownerId} AND status='awaiting_user' AND presentation_id=${input.presentationId}
    `);
    await recordEnvelopeCreated(tx, input.ownerId, approval.id, actionFingerprintEnvelope, input.now);
    await recordEnvelopeCreated(tx, input.ownerId, approval.id, summaryEnvelope, input.now);
    await recordEnvelopeCreated(tx, input.ownerId, input.actionId, newPayloadEnvelope, input.now);
    return { approvalId: approval.id, actionId: input.actionId, presentationId: presentation.presentationId };
  });
}

export async function createAgentConversationV1(input: {
  db: Db;
  ownerId: string;
  conversationId: string;
  createdAt: string;
  title?: string;
  keys?: KeyProviderV1;
}): Promise<void> {
  validTime(input.createdAt);
  const expiry = new Date(Date.parse(input.createdAt) + 90 * 86_400_000).toISOString();
  if (input.title !== undefined && !input.keys) throw new AgentPersistenceError("conversation_unavailable");
  const titleEnvelope = input.title === undefined ? null : await encryptEnvelopeV1(input.title, {
    ownerId: input.ownerId, table: "agent_conversations", column: "title_envelope", recordId: input.conversationId,
    contentKind: "conversation_title", schemaVersion: 1,
  }, input.keys!);
  const title = titleEnvelope ? envelopeText(titleEnvelope) : null;
  await withUserTransaction(input.db, input.ownerId, async (tx) => {
    await tx.execute(sql`
      INSERT INTO agent_conversations (id,user_id,title_envelope,status,schema_version,created_at,updated_at,expires_at)
      VALUES (${input.conversationId},${input.ownerId},${title},'active',1,${input.createdAt},${input.createdAt},${expiry})
    `);
    if (titleEnvelope) await recordEnvelopeCreated(tx, input.ownerId, input.conversationId, titleEnvelope, input.createdAt);
  });
}

/** Stores a bounded message envelope for exactly one owner-owned active conversation. */
export async function createAgentMessageV1(input: {
  db: Db;
  ownerId: string;
  conversationId: string;
  runId?: string | null;
  messageId: string;
  role: "user" | "assistant" | "system_notice";
  content: string;
  createdAt: string;
  keys: KeyProviderV1;
}): Promise<void> {
  validTime(input.createdAt);
  if (input.role === "user" && Buffer.byteLength(input.content, "utf8") > 8 * 1024) throw new AgentPersistenceError("invalid_message");
  const contentEnvelope = await encryptEnvelopeV1(input.content, {
    ownerId: input.ownerId, table: "agent_messages", column: "content_envelope", recordId: input.messageId,
    contentKind: "message_content", schemaVersion: 1,
  }, input.keys);
  const expiry = new Date(Date.parse(input.createdAt) + 90 * 86_400_000).toISOString();
  await withUserTransaction(input.db, input.ownerId, async (tx) => {
    const conversation = (await executeRows<{ id: string }>(tx, sql`
      SELECT id FROM agent_conversations WHERE id=${input.conversationId} AND user_id=${input.ownerId}
        AND status='active' AND expires_at > ${input.createdAt} FOR UPDATE
    `))[0];
    if (!conversation) throw new AgentPersistenceError("conversation_unavailable");
    await tx.execute(sql`
      INSERT INTO agent_messages(id,user_id,conversation_id,run_id,role,content_envelope,content_fingerprint_envelope,created_at,expires_at,redacted_at)
      VALUES(${input.messageId},${input.ownerId},${input.conversationId},${input.runId ?? null},${input.role},${JSON.stringify(contentEnvelope)},NULL,${input.createdAt},${expiry},NULL)
    `);
    await recordEnvelopeCreated(tx, input.ownerId, input.messageId, contentEnvelope, input.createdAt);
  });
}

export async function admitAgentRunV1(input: {
  db: Db;
  ownerId: string;
  runId: string;
  conversationId: string;
  parentRunId?: string | null;
  clientRequestId: string;
  requestFingerprintEnvelope: EncryptedFieldEnvelopeV1;
  intentVersion: string;
  catalogVersion: string;
  now: string;
  keys: KeyProviderV1;
  initialUserMessage?: { messageId: string; content: string };
}): Promise<{ kind: "created"; runId: string } | { kind: "replay"; runId: string; status: RunStateV1 }> {
  validTime(input.now);
  if (input.initialUserMessage && (!input.initialUserMessage.messageId || Buffer.byteLength(input.initialUserMessage.content, "utf8") > 8 * 1024)) {
    throw new AgentPersistenceError("invalid_message");
  }
  const requestEnvelopeText = envelopeText(input.requestFingerprintEnvelope);
  const incomingFingerprint = await decryptEnvelopeV1(
    input.requestFingerprintEnvelope,
    { ownerId: input.ownerId, table: "agent_runs", column: "request_fingerprint_envelope", recordId: input.runId, contentKind: "run_request_fingerprint", schemaVersion: 1 },
    input.keys,
    "utf8",
  );
  if (input.initialUserMessage && incomingFingerprint !== canonicalFingerprintInputV1({
    clientRequestId: input.clientRequestId, message: input.initialUserMessage.content,
  })) throw new AgentPersistenceError("idempotency_conflict");
  const userMessageEnvelope = input.initialUserMessage ? await encryptEnvelopeV1(input.initialUserMessage.content, {
    ownerId: input.ownerId, table: "agent_messages", column: "content_envelope", recordId: input.initialUserMessage.messageId,
    contentKind: "message_content", schemaVersion: 1,
  }, input.keys) : null;
  const userMessageExpiry = new Date(Date.parse(input.now) + 90 * 86_400_000).toISOString();
  return withUserTransaction(input.db, input.ownerId, async (tx) => {
    const existing = (await executeRows<{ id: string; conversation_id: string; status: RunStateV1; request_fingerprint_envelope: string | null }>(tx, sql`
      SELECT id,conversation_id,status,request_fingerprint_envelope FROM agent_runs
       WHERE user_id=${input.ownerId} AND client_request_id=${input.clientRequestId} FOR UPDATE
    `))[0];
    if (existing) {
      // Retention/redaction deliberately removes fingerprints. A reused key must stay closed after that point.
      if (!existing.request_fingerprint_envelope || existing.conversation_id !== input.conversationId) throw new AgentPersistenceError("idempotency_conflict");
      const currentFingerprint = await decryptEnvelopeV1(
        envelopeFromText(existing.request_fingerprint_envelope),
        { ownerId: input.ownerId, table: "agent_runs", column: "request_fingerprint_envelope", recordId: existing.id, contentKind: "run_request_fingerprint", schemaVersion: 1 },
        input.keys,
        "utf8",
      );
      if (currentFingerprint !== incomingFingerprint) throw new AgentPersistenceError("idempotency_conflict");
      return { kind: "replay", runId: existing.id, status: existing.status };
    }

    const conversation = (await executeRows<{ id: string }>(tx, sql`
      SELECT id FROM agent_conversations
       WHERE id=${input.conversationId} AND user_id=${input.ownerId} AND status='active' AND expires_at > ${input.now}
       FOR UPDATE
    `))[0];
    if (!conversation) throw new AgentPersistenceError("conversation_unavailable");

    try {
      await tx.execute(sql`
        INSERT INTO agent_runs (id,user_id,conversation_id,parent_run_id,client_request_id,request_fingerprint_envelope,status,
          intent_version,catalog_version,provider,model,planner_request_count,read_resolution_count,write_action_count,
          lease_generation,created_at,updated_at,terminal_at,failure_code,budget_state,schema_version)
        VALUES (${input.runId},${input.ownerId},${input.conversationId},${input.parentRunId ?? null},${input.clientRequestId},
          ${requestEnvelopeText},'queued',${input.intentVersion},${input.catalogVersion},NULL,NULL,0,0,0,0,${input.now},${input.now},NULL,NULL,'not_requested',1)
      `);
      await recordEnvelopeCreated(tx, input.ownerId, input.runId, input.requestFingerprintEnvelope, input.now);
      if (userMessageEnvelope && input.initialUserMessage) {
        await tx.execute(sql`
          INSERT INTO agent_messages(id,user_id,conversation_id,run_id,role,content_envelope,content_fingerprint_envelope,created_at,expires_at,redacted_at)
          VALUES(${input.initialUserMessage.messageId},${input.ownerId},${input.conversationId},${input.runId},'user',${JSON.stringify(userMessageEnvelope)},NULL,${input.now},${userMessageExpiry},NULL)
        `);
        await recordEnvelopeCreated(tx, input.ownerId, input.initialUserMessage.messageId, userMessageEnvelope, input.now);
      }
    } catch (error) {
      if (isPostgresUniqueViolation(error)) throw new AgentPersistenceError("active_run_exists");
      throw error;
    }

    const admission = (await executeRows<{ lease_generation: number }>(tx, sql`
      SELECT lease_generation FROM agent_run_admission WHERE user_id=${input.ownerId} FOR UPDATE
    `))[0];
    const generation = nextLeaseGenerationV1(admission?.lease_generation ?? 0);
    await tx.execute(sql`
      INSERT INTO agent_run_admission (user_id,run_id,lease_generation,lease_token_hash,lease_expires_at,updated_at)
      VALUES (${input.ownerId},${input.runId},${generation},NULL,NULL,${input.now})
      ON CONFLICT (user_id) DO UPDATE SET run_id=EXCLUDED.run_id,lease_generation=EXCLUDED.lease_generation,
        lease_token_hash=NULL,lease_expires_at=NULL,updated_at=EXCLUDED.updated_at
    `);
    await tx.execute(sql`UPDATE agent_runs SET lease_generation=${generation},updated_at=${input.now} WHERE id=${input.runId} AND user_id=${input.ownerId}`);
    return { kind: "created", runId: input.runId };
  });
}

export type AgentIntakeProcessingClaimV1 =
  | { kind: "claimed"; lease: RunLeaseV1; requestId: string; message: string }
  | { kind: "duplicate_processing" }
  | { kind: "stale_worker" }
  | { kind: "in_progress"; status: Extract<RunStateV1, "queued" | "running"> }
  | { kind: "completed_result"; status: RunStateV1; content: string }
  | { kind: "provider_outcome_unknown" }
  | { kind: "turn_unavailable"; reason: "missing" | "redacted" | "expired" | "mismatch" };

/**
 * Binds one worker to the exact encrypted admitted turn and rotates the fencing token atomically.
 * The owner transaction ends before planning or provider I/O starts.
 */
export async function claimAgentIntakeProcessingV1(input: {
  db: Db;
  lease: RunLeaseV1;
  now: string;
  keys: KeyProviderV1;
  leaseMs?: number;
}): Promise<AgentIntakeProcessingClaimV1> {
  validTime(input.now);
  const leaseMs = input.leaseMs ?? 30_000;
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 30_000) throw new RangeError("Agent intake lease must be 1–30 seconds");
  return withUserTransaction(input.db, input.lease.ownerId, async (tx) => {
    const run = (await executeRows<{ id: string; conversation_id: string; client_request_id: string; request_fingerprint_envelope: string | null;
      status: RunStateV1; planner_request_count: number }>(tx, sql`
      SELECT id,conversation_id,client_request_id,request_fingerprint_envelope,status,planner_request_count FROM agent_runs
       WHERE id=${input.lease.runId} AND user_id=${input.lease.ownerId} FOR UPDATE
    `))[0];
    if (!run) return { kind: "turn_unavailable", reason: "missing" };

    const conversation = (await executeRows<{ status: string; expires_at: string }>(tx, sql`
      SELECT status,expires_at FROM agent_conversations WHERE id=${run.conversation_id} AND user_id=${input.lease.ownerId}
    `))[0];
    if (!conversation) return { kind: "turn_unavailable", reason: "missing" };
    if (Date.parse(conversation.expires_at) <= Date.parse(input.now) || conversation.status === "expired") {
      return { kind: "turn_unavailable", reason: "expired" };
    }
    if (conversation.status !== "active") return { kind: "turn_unavailable", reason: "redacted" };

    const turns = await executeRows<{ id: string; conversation_id: string; content_envelope: string | null; redacted_at: string | null; expires_at: string }>(tx, sql`
      SELECT id,conversation_id,content_envelope,redacted_at,expires_at FROM agent_messages
       WHERE run_id=${run.id} AND user_id=${input.lease.ownerId} AND role='user' ORDER BY created_at,id FOR UPDATE
    `);
    if (turns.length !== 1) return { kind: "turn_unavailable", reason: turns.length ? "mismatch" : "missing" };
    const turn = turns[0]!;
    if (turn.conversation_id !== run.conversation_id) return { kind: "turn_unavailable", reason: "mismatch" };
    if (turn.redacted_at !== null || !turn.content_envelope) return { kind: "turn_unavailable", reason: "redacted" };
    if (Date.parse(turn.expires_at) <= Date.parse(input.now)) return { kind: "turn_unavailable", reason: "expired" };

    let message: string;
    let storedFingerprint: string;
    try {
      message = await decryptEnvelopeV1(envelopeFromText(turn.content_envelope), {
        ownerId: input.lease.ownerId, table: "agent_messages", column: "content_envelope", recordId: turn.id,
        contentKind: "message_content", schemaVersion: 1,
      }, input.keys, "utf8");
      if (!run.request_fingerprint_envelope) return { kind: "turn_unavailable", reason: "mismatch" };
      storedFingerprint = await decryptEnvelopeV1(envelopeFromText(run.request_fingerprint_envelope), {
        ownerId: input.lease.ownerId, table: "agent_runs", column: "request_fingerprint_envelope", recordId: run.id,
        contentKind: "run_request_fingerprint", schemaVersion: 1,
      }, input.keys, "utf8");
    } catch { return { kind: "turn_unavailable", reason: "mismatch" }; }
    if (storedFingerprint !== canonicalFingerprintInputV1({ clientRequestId: run.client_request_id, message })) {
      return { kind: "turn_unavailable", reason: "mismatch" };
    }

    const completed = await executeRows<{ id: string; content_envelope: string }>(tx, sql`
      SELECT id,content_envelope FROM agent_messages WHERE run_id=${run.id} AND user_id=${input.lease.ownerId}
        AND role='assistant' AND redacted_at IS NULL AND expires_at > ${input.now}
       ORDER BY created_at DESC,id DESC LIMIT 1
    `);
    if (completed.length && (run.status === "awaiting_user" || run.status === "partially_completed" || run.status === "completed" ||
        run.status === "failed" || run.status === "cancelled" || run.status === "outcome_unknown")) {
      const saved = completed[0]!;
      try {
        const content = await decryptEnvelopeV1(envelopeFromText(saved.content_envelope), {
          ownerId: input.lease.ownerId, table: "agent_messages", column: "content_envelope", recordId: saved.id,
          contentKind: "message_content", schemaVersion: 1,
        }, input.keys, "utf8");
        return { kind: "completed_result", status: run.status, content };
      } catch { return { kind: "turn_unavailable", reason: "mismatch" }; }
    }
    const admission = (await executeRows<{ run_id: string; lease_generation: number; lease_token_hash: string | null; lease_expires_at: string | null }>(tx, sql`
      SELECT run_id,lease_generation,lease_token_hash,lease_expires_at FROM agent_run_admission WHERE user_id=${input.lease.ownerId} FOR UPDATE
    `))[0];
    const currentLease = Boolean(admission?.lease_token_hash && admission.lease_expires_at && isCurrentLeaseV1({
      lease: { ...input.lease, expiresAt: admission.lease_expires_at }, ownerId: input.lease.ownerId, runId: admission.run_id,
      generation: admission.lease_generation, leaseTokenHash: admission.lease_token_hash, now: input.now,
    }));
    if (!currentLease) {
      const anotherLeaseOwnsRun = admission?.run_id === run.id && admission.lease_token_hash && admission.lease_expires_at &&
        Date.parse(admission.lease_expires_at) > Date.parse(input.now);
      if (anotherLeaseOwnsRun) {
        const thisLeaseStillFresh = input.lease.generation < admission.lease_generation &&
          Date.parse(input.lease.expiresAt) > Date.parse(input.now);
        return thisLeaseStillFresh ? { kind: "duplicate_processing" } : { kind: "stale_worker" };
      }
      if (run.status === "outcome_unknown") return { kind: "provider_outcome_unknown" };
      if (run.status !== "queued" && run.status !== "running") return { kind: "turn_unavailable", reason: "mismatch" };
      return run.status === "running" ? { kind: "stale_worker" } : { kind: "in_progress", status: run.status };
    }

    // Only the worker holding the current fencing token may convert an interrupted provider
    // request into an unknown outcome or clear the lease. A losing worker is always read-only.
    if (run.status === "outcome_unknown" || (run.status === "running" && run.planner_request_count > 0)) {
      await tx.execute(sql`UPDATE agent_runs SET status='outcome_unknown',terminal_at=NULL,updated_at=${input.now}
        WHERE id=${run.id} AND user_id=${input.lease.ownerId} AND status='running'`);
      await tx.execute(sql`UPDATE agent_run_admission SET lease_token_hash=NULL,lease_expires_at=NULL,updated_at=${input.now}
        WHERE user_id=${input.lease.ownerId} AND run_id=${run.id} AND lease_generation=${admission!.lease_generation}`);
      return { kind: "provider_outcome_unknown" };
    }
    if (run.status !== "queued" && run.status !== "running") return { kind: "turn_unavailable", reason: "mismatch" };

    const generation = nextLeaseGenerationV1(admission!.lease_generation);
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.parse(input.now) + leaseMs).toISOString();
    await tx.execute(sql`UPDATE agent_run_admission SET lease_generation=${generation},lease_token_hash=${digestToken(token)},
        lease_expires_at=${expiresAt},updated_at=${input.now}
      WHERE user_id=${input.lease.ownerId} AND run_id=${run.id} AND lease_generation=${admission!.lease_generation}`);
    await tx.execute(sql`UPDATE agent_runs SET status='running',lease_generation=${generation},updated_at=${input.now}
      WHERE id=${run.id} AND user_id=${input.lease.ownerId}`);
    return { kind: "claimed", requestId: run.client_request_id, message,
      lease: { ownerId: input.lease.ownerId, runId: run.id, generation, leaseTokenHash: digestToken(token), expiresAt } };
  });
}

/** Atomically claims the one allowed provider request while the durable run lease is current. */
export async function claimAgentPlannerRequestV1(input: {
  db: Db;
  lease: RunLeaseV1;
  now: string;
  provider: string;
  model: string;
}): Promise<void> {
  validTime(input.now);
  if (!input.provider || input.provider.length > 80 || !input.model || input.model.length > 120) throw new TypeError("Agent provider identity is invalid");
  await withUserTransaction(input.db, input.lease.ownerId, async (tx) => {
    const admission = (await executeRows<{ run_id: string; lease_generation: number; lease_token_hash: string | null; lease_expires_at: string | null }>(tx, sql`
      SELECT run_id,lease_generation,lease_token_hash,lease_expires_at FROM agent_run_admission WHERE user_id=${input.lease.ownerId} FOR UPDATE
    `))[0];
    if (!admission?.lease_token_hash || !admission.lease_expires_at || !isCurrentLeaseV1({
      lease: { ...input.lease, expiresAt: admission.lease_expires_at }, ownerId: input.lease.ownerId,
      runId: admission.run_id, generation: admission.lease_generation, leaseTokenHash: admission.lease_token_hash, now: input.now,
    })) throw new AgentPersistenceError("stale_lease");
    const claimed = await executeRows<{ id: string }>(tx, sql`
      UPDATE agent_runs SET planner_request_count=1,provider=${input.provider},model=${input.model},budget_state='reserved',updated_at=${input.now}
       WHERE id=${input.lease.runId} AND user_id=${input.lease.ownerId} AND status='running' AND planner_request_count=0
       RETURNING id
    `);
    if (!claimed.length) throw new AgentPersistenceError("planner_request_exhausted");
  });
}

/** Saves the encrypted foreground response and terminal/parked run state under the active fencing lease. */
export async function persistAgentIntakeResultV1(input: {
  db: Db;
  lease: RunLeaseV1;
  messageId: string;
  content: string;
  now: string;
  status: Extract<RunStateV1, "awaiting_user" | "completed" | "failed" | "cancelled" | "outcome_unknown">;
  readResolutionCount: number;
  budgetState: "not_requested" | "settled" | "uncertain" | "not_applicable";
  failureCode?: AgentIntakeDiagnosticCodeV1 | null;
  keys: KeyProviderV1;
}): Promise<void> {
  validTime(input.now);
  if (!Number.isInteger(input.readResolutionCount) || input.readResolutionCount < 0 || input.readResolutionCount > 8 ||
      Buffer.byteLength(input.content, "utf8") > 48 * 1024 ||
      (input.failureCode && !agentIntakeDiagnosticCodeV1Schema.safeParse(input.failureCode).success)) {
    throw new TypeError("Agent intake result exceeds its bounded envelope");
  }
  const contentEnvelope = await encryptEnvelopeV1(input.content, {
    ownerId: input.lease.ownerId, table: "agent_messages", column: "content_envelope", recordId: input.messageId,
    contentKind: "message_content", schemaVersion: 1,
  }, input.keys);
  const expiry = new Date(Date.parse(input.now) + 90 * 86_400_000).toISOString();
  await withUserTransaction(input.db, input.lease.ownerId, async (tx) => {
    const admission = (await executeRows<{ run_id: string; lease_generation: number; lease_token_hash: string | null; lease_expires_at: string | null }>(tx, sql`
      SELECT run_id,lease_generation,lease_token_hash,lease_expires_at FROM agent_run_admission WHERE user_id=${input.lease.ownerId} FOR UPDATE
    `))[0];
    if (!admission?.lease_token_hash || !admission.lease_expires_at || !isCurrentLeaseV1({
      lease: { ...input.lease, expiresAt: admission.lease_expires_at }, ownerId: input.lease.ownerId,
      runId: admission.run_id, generation: admission.lease_generation, leaseTokenHash: admission.lease_token_hash, now: input.now,
    })) throw new AgentPersistenceError("stale_lease");
    const run = (await executeRows<{ conversation_id: string; status: RunStateV1 }>(tx, sql`
      SELECT conversation_id,status FROM agent_runs WHERE id=${input.lease.runId} AND user_id=${input.lease.ownerId} FOR UPDATE
    `))[0];
    if (!run || run.status !== "running") throw new AgentPersistenceError("stale_lease");
    try { assertRunTransitionV1(run.status, input.status); } catch { throw new AgentPersistenceError("invalid_transition"); }
    await tx.execute(sql`
      INSERT INTO agent_messages(id,user_id,conversation_id,run_id,role,content_envelope,content_fingerprint_envelope,created_at,expires_at,redacted_at)
      VALUES(${input.messageId},${input.lease.ownerId},${run.conversation_id},${input.lease.runId},'assistant',${JSON.stringify(contentEnvelope)},NULL,${input.now},${expiry},NULL)
    `);
    await recordEnvelopeCreated(tx, input.lease.ownerId, input.messageId, contentEnvelope, input.now);
    const terminal = input.status === "completed" || input.status === "failed" || input.status === "cancelled";
    await tx.execute(sql`
      UPDATE agent_runs SET status=${input.status},read_resolution_count=${input.readResolutionCount},budget_state=${input.budgetState},
        failure_code=${input.failureCode ?? null},terminal_at=${terminal ? input.now : null},updated_at=${input.now}
       WHERE id=${input.lease.runId} AND user_id=${input.lease.ownerId}
    `);
    await tx.execute(sql`UPDATE agent_run_admission SET lease_token_hash=NULL,lease_expires_at=NULL,updated_at=${input.now}
       WHERE user_id=${input.lease.ownerId} AND run_id=${input.lease.runId} AND lease_generation=${input.lease.generation}`);
  });
}

export type AgentRunReplayResultV1 =
  | { kind: "result"; runId: string; status: RunStateV1; content: string }
  | { kind: "in_progress"; runId: string; status: RunStateV1 }
  | { kind: "unavailable"; runId: string; status: RunStateV1 | null };

/** Owner-scoped encrypted replay lookup; a repeated client key never launches another planner request. */
export async function readAgentRunResultV1(input: {
  db: Db;
  ownerId: string;
  runId: string;
  now: string;
  keys: KeyProviderV1;
}): Promise<AgentRunReplayResultV1> {
  validTime(input.now);
  return withUserTransaction(input.db, input.ownerId, async (tx) => {
    const run = (await executeRows<{ status: RunStateV1 }>(tx, sql`
      SELECT status FROM agent_runs WHERE id=${input.runId} AND user_id=${input.ownerId}
    `))[0];
    if (!run) return { kind: "unavailable", runId: input.runId, status: null };
    const message = (await executeRows<{ id: string; content_envelope: string }>(tx, sql`
      SELECT id,content_envelope FROM agent_messages
       WHERE run_id=${input.runId} AND user_id=${input.ownerId} AND role='assistant' AND redacted_at IS NULL AND expires_at > ${input.now}
       ORDER BY created_at DESC,id DESC LIMIT 1
    `))[0];
    if (!message) {
      if (run.status === "queued" || run.status === "running") return { kind: "in_progress", runId: input.runId, status: run.status };
      return { kind: "unavailable", runId: input.runId, status: run.status };
    }
    try {
      const content = await decryptEnvelopeV1(envelopeFromText(message.content_envelope), {
        ownerId: input.ownerId, table: "agent_messages", column: "content_envelope", recordId: message.id,
        contentKind: "message_content", schemaVersion: 1,
      }, input.keys, "utf8");
      return { kind: "result", runId: input.runId, status: run.status, content };
    } catch { throw new AgentPersistenceError("corrupt_record"); }
  });
}

export async function claimAgentRunLeaseV1(input: {
  db: Db;
  ownerId: string;
  runId: string;
  now: string;
  leaseMs?: number;
}): Promise<RunLeaseV1 | null> {
  validTime(input.now);
  const leaseMs = input.leaseMs ?? 30_000;
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 30_000) throw new RangeError("Agent run lease must be 1–30 seconds");
  return withUserTransaction(input.db, input.ownerId, async (tx) => {
    const run = (await executeRows<{ status: RunStateV1 }>(tx, sql`
      SELECT status FROM agent_runs WHERE id=${input.runId} AND user_id=${input.ownerId} FOR UPDATE
    `))[0];
    if (!run || (run.status !== "queued" && run.status !== "running")) return null;
    const admission = (await executeRows<{ lease_generation: number; lease_token_hash: string | null; lease_expires_at: string | null }>(tx, sql`
      SELECT lease_generation,lease_token_hash,lease_expires_at FROM agent_run_admission
       WHERE user_id=${input.ownerId} AND run_id=${input.runId} FOR UPDATE
    `))[0];
    if (!admission) return null;
    if (admission.lease_expires_at && Date.parse(admission.lease_expires_at) > Date.parse(input.now)) return null;

    if (run.status === "running") {
      const uncertain = (await executeRows<{ id: string }>(tx, sql`
        SELECT id FROM agent_actions WHERE user_id=${input.ownerId} AND run_id=${input.runId}
          AND status IN ('dispatching','outcome_unknown') LIMIT 1 FOR UPDATE
      `))[0];
      if (uncertain) {
        await tx.execute(sql`
          UPDATE agent_actions SET status='outcome_unknown',unknown_since=COALESCE(unknown_since,${input.now}),
            terminal_at=NULL,updated_at=${input.now},failure_code='lease_expired_after_dispatch'
           WHERE user_id=${input.ownerId} AND run_id=${input.runId} AND status='dispatching'
        `);
        await tx.execute(sql`UPDATE agent_runs SET status='outcome_unknown',updated_at=${input.now} WHERE id=${input.runId} AND user_id=${input.ownerId}`);
        await tx.execute(sql`UPDATE agent_run_admission SET lease_token_hash=NULL,lease_expires_at=NULL,updated_at=${input.now} WHERE user_id=${input.ownerId}`);
        return null;
      }
    }

    const generation = nextLeaseGenerationV1(admission.lease_generation);
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.parse(input.now) + leaseMs).toISOString();
    const changed = await executeRows<{ run_id: string }>(tx, sql`
      UPDATE agent_run_admission SET lease_generation=${generation},lease_token_hash=${digestToken(token)},
        lease_expires_at=${expiresAt},updated_at=${input.now}
       WHERE user_id=${input.ownerId} AND run_id=${input.runId} AND lease_generation=${admission.lease_generation}
       RETURNING run_id
    `);
    if (!changed.length) return null;
    await tx.execute(sql`UPDATE agent_runs SET status='running',lease_generation=${generation},updated_at=${input.now} WHERE id=${input.runId} AND user_id=${input.ownerId}`);
    return { ownerId: input.ownerId, runId: input.runId, generation, leaseTokenHash: digestToken(token), expiresAt };
  });
}

export async function transitionAgentRunV1(input: {
  db: Db;
  lease: RunLeaseV1;
  to: RunStateV1;
  now: string;
}): Promise<void> {
  validTime(input.now);
  return withUserTransaction(input.db, input.lease.ownerId, async (tx) => {
    const admission = (await executeRows<{ run_id: string; lease_generation: number; lease_token_hash: string | null; lease_expires_at: string | null }>(tx, sql`
      SELECT run_id,lease_generation,lease_token_hash,lease_expires_at FROM agent_run_admission
       WHERE user_id=${input.lease.ownerId} FOR UPDATE
    `))[0];
    if (!admission?.lease_token_hash || !admission.lease_expires_at || !isCurrentLeaseV1({
      lease: { ...input.lease, expiresAt: admission.lease_expires_at },
      ownerId: input.lease.ownerId,
      runId: admission.run_id,
      generation: admission.lease_generation,
      leaseTokenHash: admission.lease_token_hash,
      now: input.now,
    })) throw new AgentPersistenceError("stale_lease");
    const run = (await executeRows<{ status: RunStateV1 }>(tx, sql`
      SELECT status FROM agent_runs WHERE id=${input.lease.runId} AND user_id=${input.lease.ownerId} FOR UPDATE
    `))[0];
    if (!run) throw new AgentPersistenceError("stale_lease");
    try { assertRunTransitionV1(run.status, input.to); } catch { throw new AgentPersistenceError("invalid_transition"); }
    const terminal = ["partially_completed", "completed", "failed", "cancelled"].includes(input.to);
    await tx.execute(sql`
      UPDATE agent_runs SET status=${input.to},terminal_at=${terminal ? input.now : null},updated_at=${input.now}
       WHERE id=${input.lease.runId} AND user_id=${input.lease.ownerId}
    `);
    await tx.execute(sql`
      UPDATE agent_run_admission SET lease_token_hash=NULL,lease_expires_at=NULL,updated_at=${input.now}
       WHERE user_id=${input.lease.ownerId} AND run_id=${input.lease.runId} AND lease_generation=${input.lease.generation}
    `);
  });
}

export async function inspectAgentOperationV1(input: {
  db: Db;
  ownerId: string;
  operationKey: string;
  actionId: string;
  actionFingerprint: string;
  keys: KeyProviderV1;
}): Promise<AgentOperationStateV1> {
  return withUserTransaction(input.db, input.ownerId, async (tx) => {
    const tombstone = (await executeRows<{ operation_key: string }>(tx, sql`
      SELECT operation_key FROM agent_operation_tombstones WHERE user_id=${input.ownerId} AND operation_key=${input.operationKey}
    `))[0];
    if (tombstone) return { kind: "redacted_or_tombstoned" };
    const existing = (await executeRows<{ id: string; status: string; payload_fingerprint_envelope: string | null }>(tx, sql`
      SELECT id,status,payload_fingerprint_envelope FROM agent_actions WHERE user_id=${input.ownerId} AND operation_key=${input.operationKey} FOR UPDATE
    `))[0];
    if (!existing) return { kind: "never_used" };
    if (!existing.payload_fingerprint_envelope) return { kind: "redacted_or_tombstoned" };
    if (existing.status === "outcome_unknown" || existing.status === "dispatching") return { kind: "outcome_unknown", actionId: existing.id };
    const prior = await decryptEnvelopeV1(envelopeFromText(existing.payload_fingerprint_envelope), {
      ownerId: input.ownerId, table: "agent_actions", column: "payload_fingerprint_envelope", recordId: existing.id,
      contentKind: "action_fingerprint", schemaVersion: 1,
    }, input.keys, "utf8");
    if (prior !== input.actionFingerprint) return { kind: "payload_conflict" };
    if (existing.id !== input.actionId) return { kind: "payload_conflict" };
    return { kind: "matching_replay", actionId: existing.id, status: existing.status };
  });
}

export async function revokeAgentPermissionV1(input: { db: Db; ownerId: string; permissionId: string; now: string }): Promise<boolean> {
  validTime(input.now);
  return withUserTransaction(input.db, input.ownerId, async (tx) => {
    const changed = await executeRows<{ id: string }>(tx, sql`
      UPDATE agent_permissions SET status='revoked',grant_version=grant_version+1,revoked_at=${input.now},updated_at=${input.now}
       WHERE id=${input.permissionId} AND user_id=${input.ownerId} AND status='granted' RETURNING id
    `);
    if (!changed.length) return false;
    await tx.execute(sql`
      UPDATE agent_approvals SET decision='revoked'
       WHERE user_id=${input.ownerId} AND permission_id=${input.permissionId} AND decision='approved'
    `);
    const rejectedActions = await executeRows<{ run_id: string }>(tx, sql`
      UPDATE agent_actions SET status='rejected',terminal_at=COALESCE(terminal_at,${input.now}),updated_at=${input.now},failure_code='permission_revoked'
       WHERE user_id=${input.ownerId} AND id IN (SELECT action_id FROM agent_approvals WHERE user_id=${input.ownerId} AND permission_id=${input.permissionId})
         AND status IN ('awaiting_user','approved')
       RETURNING run_id
    `);
    for (const runId of new Set(rejectedActions.map(({ run_id }) => run_id))) {
      await resolveAgentRunFromActionOutcomesInTransactionV1(tx, input.ownerId, runId, input.now);
    }
    return true;
  });
}

async function redactAgentConversationInTransaction(tx: Tx, input: { ownerId: string; conversationId: string; now: string }): Promise<boolean> {
    const conversation = (await executeRows<{ id: string }>(tx, sql`
      SELECT id FROM agent_conversations WHERE id=${input.conversationId} AND user_id=${input.ownerId} FOR UPDATE
    `))[0];
    if (!conversation) return false;
    await tx.execute(sql`
      INSERT INTO agent_operation_tombstones (user_id,operation_key,action_id,reason,created_at)
      SELECT user_id,operation_key,id,'conversation_deleted',${input.now}
        FROM agent_actions WHERE user_id=${input.ownerId} AND run_id IN
          (SELECT id FROM agent_runs WHERE user_id=${input.ownerId} AND conversation_id=${input.conversationId})
      ON CONFLICT (user_id,operation_key) DO NOTHING
    `);
    await tx.execute(sql`
      UPDATE agent_actions SET
        status=CASE WHEN status='dispatching' THEN 'outcome_unknown'
          WHEN status IN ('proposed','awaiting_user','approved') THEN 'rejected' ELSE status END,
        unknown_since=CASE WHEN status='dispatching' THEN COALESCE(unknown_since,${input.now}) ELSE unknown_since END,
        terminal_at=CASE WHEN status='dispatching' THEN NULL
          WHEN status IN ('proposed','awaiting_user','approved') THEN COALESCE(terminal_at,${input.now}) ELSE terminal_at END,
        failure_code=CASE WHEN status='dispatching' THEN 'redaction_during_dispatch'
          WHEN status IN ('proposed','awaiting_user','approved') THEN 'conversation_deleted' ELSE failure_code END,
        payload_envelope=CASE WHEN status IN ('dispatching','outcome_unknown') THEN payload_envelope ELSE NULL END,
        payload_fingerprint_envelope=CASE WHEN status IN ('dispatching','outcome_unknown') THEN payload_fingerprint_envelope ELSE NULL END,
        preview_envelope=NULL,presented_summary_hash_envelope=NULL,redacted_at=COALESCE(redacted_at,${input.now}),updated_at=${input.now}
       WHERE user_id=${input.ownerId} AND run_id IN
         (SELECT id FROM agent_runs WHERE user_id=${input.ownerId} AND conversation_id=${input.conversationId})
    `);
    const affectedRuns = await executeRows<{ id: string; status: RunStateV1; has_actions: boolean }>(tx, sql`
      SELECT r.id,r.status,EXISTS(
        SELECT 1 FROM agent_actions a WHERE a.run_id=r.id AND a.user_id=r.user_id
      ) AS has_actions
        FROM agent_runs r WHERE r.user_id=${input.ownerId} AND r.conversation_id=${input.conversationId}
    `);
    for (const run of affectedRuns) {
      if (!run.has_actions) {
        if (run.status === "queued" || run.status === "running" || run.status === "awaiting_user") {
          assertRunTransitionV1(run.status, "cancelled");
          await tx.execute(sql`
            UPDATE agent_runs SET status='cancelled',terminal_at=${input.now},updated_at=${input.now}
             WHERE id=${run.id} AND user_id=${input.ownerId} AND status=${run.status}
          `);
          await tx.execute(sql`
            UPDATE agent_run_admission SET lease_token_hash=NULL,lease_expires_at=NULL,updated_at=${input.now}
             WHERE user_id=${input.ownerId} AND run_id=${run.id}
          `);
        }
        continue;
      }
      await resolveAgentRunFromActionOutcomesInTransactionV1(tx, input.ownerId, run.id, input.now);
    }
    await tx.execute(sql`
      UPDATE agent_runs SET request_fingerprint_envelope=NULL,updated_at=${input.now}
       WHERE user_id=${input.ownerId} AND conversation_id=${input.conversationId}
    `);
    await tx.execute(sql`
      UPDATE agent_run_steps SET input_fingerprint_envelope=NULL,output_fingerprint_envelope=NULL,updated_at=${input.now}
       WHERE user_id=${input.ownerId} AND run_id IN (SELECT id FROM agent_runs WHERE user_id=${input.ownerId} AND conversation_id=${input.conversationId})
    `);
    await tx.execute(sql`
      UPDATE agent_approvals SET action_fingerprint_envelope=NULL,presented_summary_hash_envelope=NULL,redacted_at=COALESCE(redacted_at,${input.now})
       WHERE user_id=${input.ownerId} AND action_id IN (SELECT id FROM agent_actions WHERE user_id=${input.ownerId} AND run_id IN
         (SELECT id FROM agent_runs WHERE user_id=${input.ownerId} AND conversation_id=${input.conversationId}))
    `);
    await tx.execute(sql`
      UPDATE agent_action_receipts SET safe_summary_envelope=NULL,summary_redacted_at=COALESCE(summary_redacted_at,${input.now})
       WHERE user_id=${input.ownerId} AND action_id IN
         (SELECT id FROM agent_actions WHERE user_id=${input.ownerId} AND run_id IN
           (SELECT id FROM agent_runs WHERE user_id=${input.ownerId} AND conversation_id=${input.conversationId}))
    `);
    await tx.execute(sql`
      UPDATE agent_questions SET choices_envelope=NULL,status=CASE WHEN status='open' THEN 'cancelled' ELSE status END
       WHERE user_id=${input.ownerId} AND run_id IN
         (SELECT id FROM agent_runs WHERE user_id=${input.ownerId} AND conversation_id=${input.conversationId})
    `);
    await tx.execute(sql`DELETE FROM agent_messages WHERE user_id=${input.ownerId} AND conversation_id=${input.conversationId}`);
    await tx.execute(sql`UPDATE agent_conversations SET title_envelope=NULL,status='deleted',updated_at=${input.now} WHERE id=${input.conversationId} AND user_id=${input.ownerId}`);
    return true;
}

export async function redactAgentConversationV1(input: { db: Db; ownerId: string; conversationId: string; now: string }): Promise<boolean> {
  validTime(input.now);
  return withUserTransaction(input.db, input.ownerId, (tx) => redactAgentConversationInTransaction(tx, input));
}

export async function processAgentRetentionBatchV1(input: { db: Db; ownerId: string; now: string; limit?: number }): Promise<{ messages: number; conversations: number; runsFingerprints: number; stepFingerprints: number; actions: number; approvalsRedacted: number; approvalsDeleted: number; receiptSummariesRedacted: number; receipts: number; exportAudits: number; permissions: number; questions: number; escalatedUnknowns: number }> {
  validTime(input.now);
  const limit = input.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new RangeError("Retention batch limit must be 1–500");
  return withUserTransaction(input.db, input.ownerId, async (tx) => {
    const expiredActions = await executeRows<{ id: string; run_id: string }>(tx, sql`
      WITH due AS (SELECT id FROM agent_actions WHERE user_id=${input.ownerId} AND status IN ('proposed','awaiting_user','approved')
        AND expires_at <= ${input.now} ORDER BY expires_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      UPDATE agent_actions a SET status='expired',terminal_at=${input.now},updated_at=${input.now},failure_code='action_expired'
       FROM due WHERE a.id=due.id AND a.user_id=${input.ownerId} RETURNING a.id,a.run_id
    `);
    for (const runId of new Set(expiredActions.map(({ run_id }) => run_id))) {
      await resolveAgentRunFromActionOutcomesInTransactionV1(tx, input.ownerId, runId, input.now);
    }
    const messages = await executeRows<{ id: string }>(tx, sql`
      WITH due AS (SELECT id FROM agent_messages WHERE user_id=${input.ownerId} AND expires_at <= ${input.now} ORDER BY expires_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      DELETE FROM agent_messages m USING due WHERE m.id=due.id AND m.user_id=${input.ownerId} RETURNING m.id
    `);
    const conversations = await executeRows<{ id: string }>(tx, sql`
      WITH due AS (SELECT id FROM agent_conversations WHERE user_id=${input.ownerId} AND expires_at <= ${input.now}
        AND title_envelope IS NOT NULL AND status <> 'deleted' ORDER BY expires_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      UPDATE agent_conversations c SET title_envelope=NULL,status='archived',updated_at=${input.now}
       FROM due WHERE c.id=due.id AND c.user_id=${input.ownerId} RETURNING c.id
    `);
    const runsFingerprints = await executeRows<{ id: string }>(tx, sql`
      WITH due AS (SELECT id FROM agent_runs WHERE user_id=${input.ownerId} AND request_fingerprint_envelope IS NOT NULL
        AND created_at <= ${new Date(Date.parse(input.now) - 90 * 86_400_000).toISOString()} ORDER BY created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      UPDATE agent_runs r SET request_fingerprint_envelope=NULL,updated_at=${input.now}
       FROM due WHERE r.id=due.id AND r.user_id=${input.ownerId} RETURNING r.id
    `);
    const stepFingerprints = await executeRows<{ id: string }>(tx, sql`
      WITH due AS (SELECT id FROM agent_run_steps WHERE user_id=${input.ownerId} AND
        (input_fingerprint_envelope IS NOT NULL OR output_fingerprint_envelope IS NOT NULL) AND
        created_at <= ${new Date(Date.parse(input.now) - 90 * 86_400_000).toISOString()} ORDER BY created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      UPDATE agent_run_steps s SET input_fingerprint_envelope=NULL,output_fingerprint_envelope=NULL,updated_at=${input.now}
       FROM due WHERE s.id=due.id AND s.user_id=${input.ownerId} RETURNING s.id
    `);
    const dueActions = await executeRows<{ id: string; operation_key: string }>(tx, sql`
      SELECT id,operation_key FROM agent_actions WHERE user_id=${input.ownerId} AND (
        (terminal_at IS NOT NULL AND terminal_at <= ${new Date(Date.parse(input.now) - 90 * 86_400_000).toISOString()} AND redacted_at IS NULL)
        OR (redacted_at IS NOT NULL AND status NOT IN ('dispatching','outcome_unknown') AND payload_envelope IS NOT NULL)
      ) ORDER BY terminal_at NULLS FIRST LIMIT ${limit} FOR UPDATE SKIP LOCKED
    `);
    for (const action of dueActions) {
      await tx.execute(sql`
        INSERT INTO agent_operation_tombstones(user_id,operation_key,action_id,reason,created_at)
        VALUES(${input.ownerId},${action.operation_key},${action.id},'payload_expired',${input.now}) ON CONFLICT DO NOTHING
      `);
      await tx.execute(sql`
        UPDATE agent_actions SET payload_envelope=NULL,payload_fingerprint_envelope=NULL,preview_envelope=NULL,
          presented_summary_hash_envelope=NULL,redacted_at=${input.now},updated_at=${input.now}
         WHERE user_id=${input.ownerId} AND id=${action.id}
      `);
    }
    const approvalsRedacted = await executeRows<{ id: string }>(tx, sql`
      WITH due AS (SELECT p.id FROM agent_approvals p JOIN agent_actions a ON a.id=p.action_id AND a.user_id=p.user_id
        WHERE p.user_id=${input.ownerId} AND (p.action_fingerprint_envelope IS NOT NULL OR p.presented_summary_hash_envelope IS NOT NULL)
          AND a.terminal_at IS NOT NULL AND a.terminal_at <= ${new Date(Date.parse(input.now) - 90 * 86_400_000).toISOString()}
        ORDER BY p.created_at LIMIT ${limit} FOR UPDATE OF p SKIP LOCKED)
      UPDATE agent_approvals p SET action_fingerprint_envelope=NULL,presented_summary_hash_envelope=NULL,redacted_at=${input.now}
       FROM due WHERE p.id=due.id AND p.user_id=${input.ownerId} RETURNING p.id
    `);
    const approvalsDeleted = await executeRows<{ id: string }>(tx, sql`
      WITH due AS (SELECT id FROM agent_approvals WHERE user_id=${input.ownerId}
        AND created_at <= ${new Date(Date.parse(input.now) - 365 * 86_400_000).toISOString()}
        ORDER BY created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      DELETE FROM agent_approvals p USING due WHERE p.id=due.id AND p.user_id=${input.ownerId} RETURNING p.id
    `);
    const receiptSummariesRedacted = await executeRows<{ id: string }>(tx, sql`
      WITH due AS (SELECT id FROM agent_action_receipts WHERE user_id=${input.ownerId} AND safe_summary_envelope IS NOT NULL
        AND created_at <= ${new Date(Date.parse(input.now) - 90 * 86_400_000).toISOString()}
        ORDER BY created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      UPDATE agent_action_receipts r SET safe_summary_envelope=NULL,summary_redacted_at=${input.now}
       FROM due WHERE r.id=due.id AND r.user_id=${input.ownerId} RETURNING r.id
    `);
    const receipts = await executeRows<{ id: string }>(tx, sql`
      WITH due AS (SELECT id FROM agent_action_receipts WHERE user_id=${input.ownerId} AND expires_at <= ${input.now} ORDER BY expires_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      DELETE FROM agent_action_receipts r USING due WHERE r.id=due.id AND r.user_id=${input.ownerId} RETURNING r.id
    `);
    const exportAudits = await executeRows<{ id: string }>(tx, sql`
      WITH due AS (SELECT id FROM agent_export_audit WHERE user_id=${input.ownerId} AND expires_at <= ${input.now}
        ORDER BY expires_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      DELETE FROM agent_export_audit e USING due WHERE e.id=due.id AND e.user_id=${input.ownerId} RETURNING e.id
    `);
    const permissions = await executeRows<{ id: string }>(tx, sql`
      WITH due AS (SELECT id FROM agent_permissions WHERE user_id=${input.ownerId} AND
        ((status='revoked' AND revoked_at <= ${new Date(Date.parse(input.now) - 365 * 86_400_000).toISOString()}) OR
         (status='granted' AND expires_at IS NOT NULL AND expires_at <= ${new Date(Date.parse(input.now) - 365 * 86_400_000).toISOString()}))
        AND NOT EXISTS (SELECT 1 FROM agent_approvals approval WHERE approval.user_id=${input.ownerId} AND approval.permission_id=agent_permissions.id)
        ORDER BY COALESCE(revoked_at,expires_at) LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      DELETE FROM agent_permissions p USING due WHERE p.id=due.id AND p.user_id=${input.ownerId} RETURNING p.id
    `);
    const questions = await executeRows<{ id: string }>(tx, sql`
      WITH due AS (SELECT id FROM agent_questions WHERE user_id=${input.ownerId} AND expires_at <= ${input.now} ORDER BY expires_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      DELETE FROM agent_questions q USING due WHERE q.id=due.id AND q.user_id=${input.ownerId} RETURNING q.id
    `);
    const escalated = await executeRows<{ id: string }>(tx, sql`
      WITH due AS (SELECT id FROM agent_actions WHERE user_id=${input.ownerId} AND status='outcome_unknown' AND unknown_since <= ${new Date(Date.parse(input.now) - 30 * 86_400_000).toISOString()} AND manual_escalated_at IS NULL ORDER BY unknown_since LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      UPDATE agent_actions a SET manual_escalated_at=${input.now},updated_at=${input.now},failure_code='manual_escalation_required'
       FROM due WHERE a.id=due.id AND a.user_id=${input.ownerId} RETURNING a.id
    `);
    return { messages: messages.length, conversations: conversations.length, runsFingerprints: runsFingerprints.length, stepFingerprints: stepFingerprints.length, actions: dueActions.length, approvalsRedacted: approvalsRedacted.length, approvalsDeleted: approvalsDeleted.length, receiptSummariesRedacted: receiptSummariesRedacted.length, receipts: receipts.length, exportAudits: exportAudits.length, permissions: permissions.length, questions: questions.length, escalatedUnknowns: escalated.length };
  });
}

export async function redactAllAgentContentV1(input: { db: Db; ownerId: string; now: string }): Promise<void> {
  validTime(input.now);
  await withUserTransaction(input.db, input.ownerId, async (tx) => {
    const conversations = await executeRows<{ id: string }>(tx, sql`SELECT id FROM agent_conversations WHERE user_id=${input.ownerId} AND status <> 'deleted' FOR UPDATE`);
    for (const row of conversations) {
      await redactAgentConversationInTransaction(tx, { ownerId: input.ownerId, conversationId: row.id, now: input.now });
    }
  });
}

/** Ordinary history deletion removes content while preserving operation tombstones and unresolved reconciliation evidence. */
export async function deleteAgentHistoryV1(input: { db: Db; ownerId: string; now: string }): Promise<void> {
  return redactAllAgentContentV1(input);
}

export interface AgentDataExportV1 {
  format: "ascent-agent-export";
  version: 1;
  ownerId: string;
  exportedAt: string;
  conversations: Array<Record<string, unknown>>;
  messages: Array<Record<string, unknown>>;
  runs: Array<Record<string, unknown>>;
  steps: Array<Record<string, unknown>>;
  actions: Array<Record<string, unknown>>;
  approvals: Array<Record<string, unknown>>;
  receipts: Array<Record<string, unknown>>;
  questions: Array<Record<string, unknown>>;
  permissions: Array<Record<string, unknown>>;
  settings: Record<string, unknown> | null;
  operationTombstones: Array<Record<string, unknown>>;
  keyAudit: Array<Record<string, unknown>>;
}

/** Owner-scoped JSON export. Decrypts user-facing content and omits content-derived hashes and key material. */
export async function exportAgentDataV1(input: { db: Db; ownerId: string; exportedAt: string; keys: KeyProviderV1 }): Promise<AgentDataExportV1> {
  validTime(input.exportedAt);
  const auditId = newId();
  const outcome = await withUserTransaction(input.db, input.ownerId, async (tx) => {
    let recordCount = 0;
    let plaintextBytes = 0;
    const audit = async (result: "succeeded" | "failed", responseBytes: number | null, failureCode: string | null) => {
      await tx.execute(sql`
        INSERT INTO agent_export_audit(id,user_id,exported_at,outcome,record_count,response_bytes,failure_code,expires_at)
        VALUES(${auditId},${input.ownerId},${input.exportedAt},${result},${recordCount},${responseBytes},${failureCode},
          ${new Date(Date.parse(input.exportedAt) + 365 * 86_400_000).toISOString()})
      `);
    };
    try {
    const boundedCount = await executeRows<{ record_count: number }>(tx, sql`
      SELECT count(*)::int AS record_count FROM (
        SELECT 1 FROM agent_conversations WHERE user_id=${input.ownerId}
        UNION ALL SELECT 1 FROM agent_messages WHERE user_id=${input.ownerId}
        UNION ALL SELECT 1 FROM agent_runs WHERE user_id=${input.ownerId}
        UNION ALL SELECT 1 FROM agent_run_steps WHERE user_id=${input.ownerId}
        UNION ALL SELECT 1 FROM agent_actions WHERE user_id=${input.ownerId}
        UNION ALL SELECT 1 FROM agent_approvals WHERE user_id=${input.ownerId}
        UNION ALL SELECT 1 FROM agent_action_receipts WHERE user_id=${input.ownerId}
        UNION ALL SELECT 1 FROM agent_questions WHERE user_id=${input.ownerId}
        UNION ALL SELECT 1 FROM agent_permissions WHERE user_id=${input.ownerId}
        UNION ALL SELECT 1 FROM agent_settings WHERE user_id=${input.ownerId}
        UNION ALL SELECT 1 FROM agent_operation_tombstones WHERE user_id=${input.ownerId}
        UNION ALL SELECT 1 FROM agent_key_audit WHERE user_id=${input.ownerId}
        LIMIT ${MAX_AGENT_EXPORT_RECORDS + 1}
      ) AS bounded_records
    `);
    recordCount = boundedCount[0]?.record_count ?? 0;
    if (recordCount > MAX_AGENT_EXPORT_RECORDS) throw new AgentPersistenceError("export_too_large");

    const decryptField = async (value: string | null, context: Parameters<typeof decryptEnvelopeV1>[1]): Promise<string | null> => {
      if (value === null) return null;
      try {
        const plaintext = await decryptEnvelopeV1(envelopeFromText(value), context, input.keys, "utf8");
        plaintextBytes += Buffer.byteLength(plaintext, "utf8");
        if (plaintextBytes > MAX_AGENT_EXPORT_PLAINTEXT_BYTES) throw new AgentPersistenceError("export_too_large");
        return plaintext;
      }
      catch (error) {
        if (error instanceof AgentPersistenceError) throw error;
        throw new AgentPersistenceError("corrupt_record");
      }
    };
    const parseExportJson = (value: string | null): unknown => {
      if (value === null) return null;
      try { return JSON.parse(value); } catch { throw new AgentPersistenceError("corrupt_record"); }
    };
    const exportCommand = (value: string | null): Record<string, unknown> | null => {
      const command = parseExportJson(value);
      if (command === null) return null;
      if (!command || typeof command !== "object" || Array.isArray(command)) throw new AgentPersistenceError("corrupt_record");
      return Object.fromEntries(Object.entries(command as Record<string, unknown>).filter(([key]) => key !== "actionHash"));
    };
    const exportPresentation = (value: string | null): Record<string, unknown> | null => {
      const presentation = parseExportJson(value);
      if (presentation === null) return null;
      if (!presentation || typeof presentation !== "object" || Array.isArray(presentation)) throw new AgentPersistenceError("corrupt_record");
      return Object.fromEntries(Object.entries(presentation as Record<string, unknown>).filter(([key]) => key !== "actionHash" && key !== "summaryHash"));
    };

    const conversations = await executeRows<{ id: string; title_envelope: string | null; status: string; schema_version: number; created_at: string; updated_at: string; expires_at: string }>(tx, sql`
      SELECT id,title_envelope,status,schema_version,created_at,updated_at,expires_at FROM agent_conversations WHERE user_id=${input.ownerId} ORDER BY created_at,id
    `);
    const messages = await executeRows<{ id: string; conversation_id: string; run_id: string | null; role: string; content_envelope: string; created_at: string; expires_at: string; redacted_at: string | null }>(tx, sql`
      SELECT id,conversation_id,run_id,role,content_envelope,created_at,expires_at,redacted_at FROM agent_messages
       WHERE user_id=${input.ownerId} AND expires_at > ${input.exportedAt} ORDER BY created_at,id
    `);
    const runs = await executeRows<{ id: string; conversation_id: string; parent_run_id: string | null; client_request_id: string; status: string; intent_version: string; catalog_version: string; provider: string | null; model: string | null; planner_request_count: number; read_resolution_count: number; write_action_count: number; lease_generation: number; created_at: string; updated_at: string; terminal_at: string | null; failure_code: string | null; budget_state: string; schema_version: number }>(tx, sql`
      SELECT id,conversation_id,parent_run_id,client_request_id,status,intent_version,catalog_version,provider,model,planner_request_count,
        read_resolution_count,write_action_count,lease_generation,created_at,updated_at,terminal_at,failure_code,budget_state,schema_version
      FROM agent_runs WHERE user_id=${input.ownerId} ORDER BY created_at,id
    `);
    const steps = await executeRows<{ id: string; run_id: string; step_index: number; kind: string; status: string; tool_id: string | null; safe_output_ref: string | null; created_at: string; updated_at: string; failure_code: string | null }>(tx, sql`
      SELECT id,run_id,step_index,kind,status,tool_id,safe_output_ref,created_at,updated_at,failure_code FROM agent_run_steps WHERE user_id=${input.ownerId} ORDER BY run_id,step_index
    `);
    const actions = await executeRows<{ id: string; run_id: string; tool_id: string; catalog_version: string; status: string; operation_key: string; payload_envelope: string | null; preview_envelope: string | null; target_refs: string; expected_revisions: string; risk: string; expires_at: string; created_at: string; updated_at: string; terminal_at: string | null; redacted_at: string | null; unknown_since: string | null; manual_escalated_at: string | null; failure_code: string | null }>(tx, sql`
      SELECT id,run_id,tool_id,catalog_version,status,operation_key,payload_envelope,preview_envelope,target_refs,expected_revisions,risk,
        expires_at,created_at,updated_at,terminal_at,redacted_at,unknown_since,manual_escalated_at,failure_code
      FROM agent_actions WHERE user_id=${input.ownerId} ORDER BY created_at,id
    `);
    const approvals = await executeRows<{ id: string; action_id: string; target_refs: string; expected_revisions: string; risk: string; decision: string; source: string; permission_id: string | null; permission_grant_version: number | null; policy_version: string; presentation_id: string; field_set: string; data_categories: string; decided_at: string; expires_at: string; redacted_at: string | null; created_at: string }>(tx, sql`
      SELECT id,action_id,target_refs,expected_revisions,risk,decision,source,permission_id,permission_grant_version,policy_version,presentation_id,
        field_set,data_categories,decided_at,expires_at,redacted_at,created_at FROM agent_approvals
       WHERE user_id=${input.ownerId} AND created_at > ${new Date(Date.parse(input.exportedAt) - 365 * 86_400_000).toISOString()} ORDER BY created_at,id
    `);
    const receipts = await executeRows<{ id: string; action_id: string; operation_key: string; domain_event_id: string | null; domain_entity_type: string | null; domain_entity_id: string | null; outcome: string; receipt_version: number; safe_summary_envelope: string | null; summary_redacted_at: string | null; created_at: string; committed_at: string | null; expires_at: string }>(tx, sql`
      SELECT id,action_id,operation_key,domain_event_id,domain_entity_type,domain_entity_id,outcome,receipt_version,safe_summary_envelope,
        summary_redacted_at,created_at,committed_at,expires_at FROM agent_action_receipts
       WHERE user_id=${input.ownerId} AND expires_at > ${input.exportedAt} ORDER BY created_at,id
    `);
    const questions = await executeRows<{ id: string; run_id: string; action_id: string | null; question_kind: string; field_path: string; prompt_key: string; choices_envelope: string | null; status: string; source_message_id: string | null; created_at: string; answered_at: string | null; expires_at: string }>(tx, sql`
      SELECT id,run_id,action_id,question_kind,field_path,prompt_key,choices_envelope,status,source_message_id,created_at,answered_at,expires_at
      FROM agent_questions WHERE user_id=${input.ownerId} AND expires_at > ${input.exportedAt} ORDER BY created_at,id
    `);
    const permissions = await executeRows<Record<string, unknown>>(tx, sql`
      SELECT id,permission_kind,scope,purpose,provider_scope,status,grant_version,granted_at,revoked_at,expires_at,source,policy_version,created_at,updated_at
      FROM agent_permissions p WHERE user_id=${input.ownerId} AND NOT (
        ((status='revoked' AND revoked_at <= ${new Date(Date.parse(input.exportedAt) - 365 * 86_400_000).toISOString()}) OR
         (status='granted' AND expires_at IS NOT NULL AND expires_at <= ${new Date(Date.parse(input.exportedAt) - 365 * 86_400_000).toISOString()}))
        AND NOT EXISTS (SELECT 1 FROM agent_approvals approval WHERE approval.user_id=${input.ownerId} AND approval.permission_id=p.id
          AND approval.created_at > ${new Date(Date.parse(input.exportedAt) - 365 * 86_400_000).toISOString()})
      ) ORDER BY created_at,id
    `);
    const settings = (await executeRows<Record<string, unknown>>(tx, sql`
      SELECT mode,timezone,daily_question_cap,daily_proactive_cap,settings_version,created_at,updated_at FROM agent_settings WHERE user_id=${input.ownerId}
    `))[0] ?? null;
    const operationTombstones = await executeRows<Record<string, unknown>>(tx, sql`
      SELECT operation_key,action_id,reason,created_at FROM agent_operation_tombstones WHERE user_id=${input.ownerId} ORDER BY created_at,operation_key
    `);
    const keyAudit = await executeRows<Record<string, unknown>>(tx, sql`
      SELECT record_id,operation,from_key_version,to_key_version,occurred_at,outcome FROM agent_key_audit WHERE user_id=${input.ownerId} ORDER BY occurred_at,id
    `);

    const exportTime = Date.parse(input.exportedAt);
    const contentExpired = (expiresAt: string): boolean => Date.parse(expiresAt) <= exportTime;
    const terminalActionStatuses = new Set(["rejected", "expired", "committed", "failed", "reconciled_committed", "reconciled_failed"]);
    const exportedConversations: Array<Record<string, unknown>> = [];
    for (const row of conversations) exportedConversations.push({
      id: row.id,
      title: contentExpired(row.expires_at) ? null : await decryptField(row.title_envelope, { ownerId: input.ownerId, table: "agent_conversations", column: "title_envelope", recordId: row.id, contentKind: "conversation_title", schemaVersion: 1 }),
      status: row.status, schemaVersion: row.schema_version, createdAt: row.created_at, updatedAt: row.updated_at, expiresAt: row.expires_at,
    });
    const exportedMessages: Array<Record<string, unknown>> = [];
    for (const row of messages) exportedMessages.push({
      id: row.id, conversationId: row.conversation_id, runId: row.run_id, role: row.role,
      content: row.redacted_at !== null || contentExpired(row.expires_at) ? null : await decryptField(row.content_envelope, { ownerId: input.ownerId, table: "agent_messages", column: "content_envelope", recordId: row.id, contentKind: "message_content", schemaVersion: 1 }),
      createdAt: row.created_at, expiresAt: row.expires_at, redactedAt: row.redacted_at,
    });
    const exportedActions: Array<Record<string, unknown>> = [];
    for (const row of actions) {
      // Unknown actions may retain encrypted reconciliation material after deletion; never surface it in user exports.
      const terminalContentExpired = terminalActionStatuses.has(row.status) &&
        (row.terminal_at === null || Date.parse(row.terminal_at) + 90 * 86_400_000 <= exportTime);
      const pendingActionExpired = ["proposed", "awaiting_user", "approved"].includes(row.status) && contentExpired(row.expires_at);
      const contentAvailable = row.redacted_at === null && !terminalContentExpired && !pendingActionExpired;
      const payload = contentAvailable ? await decryptField(row.payload_envelope, { ownerId: input.ownerId, table: "agent_actions", column: "payload_envelope", recordId: row.id, contentKind: "action_payload", schemaVersion: 1 }) : null;
      const preview = contentAvailable ? await decryptField(row.preview_envelope, { ownerId: input.ownerId, table: "agent_actions", column: "preview_envelope", recordId: row.id, contentKind: "action_preview", schemaVersion: 1 }) : null;
      exportedActions.push({
        id: row.id, runId: row.run_id, toolId: row.tool_id, catalogVersion: row.catalog_version, status: row.status, operationKey: row.operation_key,
        command: exportCommand(payload), preview: exportPresentation(preview),
        targetRefs: parseExportJson(row.target_refs), expectedRevisions: parseExportJson(row.expected_revisions), risk: row.risk,
        expiresAt: row.expires_at, createdAt: row.created_at, updatedAt: row.updated_at, terminalAt: row.terminal_at,
        redactedAt: row.redacted_at, unknownSince: row.unknown_since, manualEscalatedAt: row.manual_escalated_at, failureCode: row.failure_code,
      });
    }
    const exportedReceipts: Array<Record<string, unknown>> = [];
    for (const row of receipts) exportedReceipts.push({
      id: row.id, actionId: row.action_id, operationKey: row.operation_key, domainEventId: row.domain_event_id,
      domainEntityType: row.domain_entity_type, domainEntityId: row.domain_entity_id, outcome: row.outcome, receiptVersion: row.receipt_version,
      safeSummary: row.summary_redacted_at !== null || Date.parse(row.created_at) + 90 * 86_400_000 <= exportTime ? null : await decryptField(row.safe_summary_envelope, { ownerId: input.ownerId, table: "agent_action_receipts", column: "safe_summary_envelope", recordId: row.id, contentKind: "receipt_summary", schemaVersion: 1 }),
      summaryRedactedAt: row.summary_redacted_at, createdAt: row.created_at, committedAt: row.committed_at, expiresAt: row.expires_at,
    });
    const exportedQuestions: Array<Record<string, unknown>> = [];
    for (const row of questions) {
      const choices = contentExpired(row.expires_at) ? null : await decryptField(row.choices_envelope, { ownerId: input.ownerId, table: "agent_questions", column: "choices_envelope", recordId: row.id, contentKind: "question_choices", schemaVersion: 1 });
      exportedQuestions.push({
        id: row.id, runId: row.run_id, actionId: row.action_id, questionKind: row.question_kind, fieldPath: row.field_path,
        promptKey: row.prompt_key, choices: choices === null ? null : parseExportJson(choices), status: row.status,
        sourceMessageId: row.source_message_id, createdAt: row.created_at, answeredAt: row.answered_at, expiresAt: row.expires_at,
      });
    }
    const data: AgentDataExportV1 = {
      format: "ascent-agent-export", version: 1, ownerId: input.ownerId, exportedAt: input.exportedAt,
      conversations: exportedConversations, messages: exportedMessages, runs: runs as Array<Record<string, unknown>>,
      steps: steps as Array<Record<string, unknown>>, actions: exportedActions, approvals: approvals.map((row) => ({
        id: row.id, actionId: row.action_id, targetRefs: parseExportJson(row.target_refs), expectedRevisions: parseExportJson(row.expected_revisions), risk: row.risk,
        decision: row.decision, source: row.source, permissionId: row.permission_id, permissionGrantVersion: row.permission_grant_version,
        policyVersion: row.policy_version, presentationId: row.presentation_id, fieldSet: parseExportJson(row.field_set),
        dataCategories: parseExportJson(row.data_categories), decidedAt: row.decided_at, expiresAt: row.expires_at,
        redactedAt: row.redacted_at, createdAt: row.created_at,
      })),
      receipts: exportedReceipts, questions: exportedQuestions, permissions, settings,
      operationTombstones, keyAudit,
    };
    const responseBytes = Buffer.byteLength(JSON.stringify(data), "utf8");
    if (responseBytes > MAX_AGENT_EXPORT_RESPONSE_BYTES) throw new AgentPersistenceError("export_too_large");
    await audit("succeeded", responseBytes, null);
    return { data };
    } catch (error) {
      const failureCode = error instanceof AgentPersistenceError ? error.code : "export_failed";
      await audit("failed", null, failureCode);
      return { error };
    }
  });
  if ("error" in outcome) throw outcome.error;
  return outcome.data;
}

/** Hashes used to compare operation identity are encrypted with field-specific AAD, never persisted as plaintext. */
export async function encryptActionFingerprintV1(ownerId: string, actionId: string, fingerprint: string, keys: KeyProviderV1): Promise<EncryptedFieldEnvelopeV1> {
  return encryptEnvelopeV1(fingerprint, {
    ownerId, table: "agent_actions", column: "payload_fingerprint_envelope", recordId: actionId,
    contentKind: "action_fingerprint", schemaVersion: 1,
  }, keys);
}

export function canonicalFingerprintInputV1(value: unknown): string {
  return createHash("sha256").update(canonicalJsonV1(value), "utf8").digest("hex");
}
