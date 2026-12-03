import { sql } from "drizzle-orm";
import { AgentCryptoError, reencryptEnvelopeV1, rewrapEnvelopeV1, encryptedFieldEnvelopeV1Schema, type KeyProviderV1 } from "@/agent/crypto";
import { utcDateTimeV1Schema } from "@/agent/contracts/v1";
import { withUserTransaction, type Db } from "@/db/client";
import { recordAgentKeyOperationAuditInTransactionV1 } from "@/agent/persistence";

const encryptedAgentFieldsV1 = {
  "agent_conversations.title_envelope": { table: "agent_conversations", column: "title_envelope", contentKind: "conversation_title" },
  "agent_messages.content_envelope": { table: "agent_messages", column: "content_envelope", contentKind: "message_content" },
  "agent_messages.content_fingerprint_envelope": { table: "agent_messages", column: "content_fingerprint_envelope", contentKind: "message_fingerprint" },
  "agent_runs.request_fingerprint_envelope": { table: "agent_runs", column: "request_fingerprint_envelope", contentKind: "run_request_fingerprint" },
  "agent_run_steps.input_fingerprint_envelope": { table: "agent_run_steps", column: "input_fingerprint_envelope", contentKind: "step_input_fingerprint" },
  "agent_run_steps.output_fingerprint_envelope": { table: "agent_run_steps", column: "output_fingerprint_envelope", contentKind: "step_output_fingerprint" },
  "agent_actions.payload_envelope": { table: "agent_actions", column: "payload_envelope", contentKind: "action_payload" },
  "agent_actions.payload_fingerprint_envelope": { table: "agent_actions", column: "payload_fingerprint_envelope", contentKind: "action_fingerprint" },
  "agent_actions.preview_envelope": { table: "agent_actions", column: "preview_envelope", contentKind: "action_preview" },
  "agent_actions.presented_summary_hash_envelope": { table: "agent_actions", column: "presented_summary_hash_envelope", contentKind: "action_summary_hash" },
  "agent_approvals.action_fingerprint_envelope": { table: "agent_approvals", column: "action_fingerprint_envelope", contentKind: "action_fingerprint" },
  "agent_approvals.presented_summary_hash_envelope": { table: "agent_approvals", column: "presented_summary_hash_envelope", contentKind: "action_summary_hash" },
  "agent_action_receipts.safe_summary_envelope": { table: "agent_action_receipts", column: "safe_summary_envelope", contentKind: "receipt_summary" },
  "agent_questions.choices_envelope": { table: "agent_questions", column: "choices_envelope", contentKind: "question_choices" },
} as const;

export type AgentEncryptedFieldV1 = keyof typeof encryptedAgentFieldsV1;

export class AgentKeyLifecycleError extends Error {
  constructor(readonly code: "invalid_time" | "record_unavailable" | "invalid_envelope") {
    super("Agent key lifecycle operation failed: " + code);
    this.name = "AgentKeyLifecycleError";
  }
}

function parseEnvelope(value: string) {
  try { return encryptedFieldEnvelopeV1Schema.parse(JSON.parse(value)); }
  catch { throw new AgentKeyLifecycleError("invalid_envelope"); }
}

/** Rotate one owner-scoped persisted envelope and its content-free audit row atomically. */
export async function rotateAgentStoredEnvelopeV1(input: {
  db: Db;
  ownerId: string;
  recordId: string;
  field: AgentEncryptedFieldV1;
  now: string;
  mode: "rewrap" | "compromise_reencrypt";
  keys: KeyProviderV1;
}): Promise<{ kind: "rotated"; operation: "dek_rewrapped" | "content_reencrypted"; fromKeyVersion: string; toKeyVersion: string } | { kind: "unchanged" }> {
  if (!utcDateTimeV1Schema.safeParse(input.now).success || !Number.isFinite(Date.parse(input.now))) throw new AgentKeyLifecycleError("invalid_time");
  const field = encryptedAgentFieldsV1[input.field];
  return withUserTransaction(input.db, input.ownerId, async (tx) => {
    const row = (await tx.execute<{ envelope: string | null }>(sql`
      SELECT ${sql.identifier(field.column)} AS envelope FROM ${sql.identifier(field.table)}
       WHERE id=${input.recordId} AND user_id=${input.ownerId} FOR UPDATE
    `)).rows[0];
    if (!row?.envelope) throw new AgentKeyLifecycleError("record_unavailable");
    const current = parseEnvelope(row.envelope);
    if (input.mode === "rewrap") {
      let currentKeyVersion: string;
      try { currentKeyVersion = (await input.keys.getCurrentKey()).version; }
      catch { throw new AgentCryptoError("KEY_UNAVAILABLE"); }
      if (currentKeyVersion === current.keyVersion) return { kind: "unchanged" };
    }
    const context = {
      ownerId: input.ownerId,
      table: field.table,
      column: field.column,
      recordId: input.recordId,
      contentKind: field.contentKind,
      schemaVersion: 1,
    };
    const next = input.mode === "rewrap"
      ? await rewrapEnvelopeV1(current, context, input.keys)
      : await reencryptEnvelopeV1(current, context, input.keys);
    const operation = input.mode === "rewrap" ? "dek_rewrapped" : "content_reencrypted";
    await tx.execute(sql`
      UPDATE ${sql.identifier(field.table)} SET ${sql.identifier(field.column)}=${JSON.stringify(next)}
       WHERE id=${input.recordId} AND user_id=${input.ownerId}
    `);
    await recordAgentKeyOperationAuditInTransactionV1(tx, {
      schemaVersion: 1,
      operation,
      ownerId: input.ownerId,
      recordId: input.recordId,
      fromKeyVersion: current.keyVersion,
      toKeyVersion: next.keyVersion,
      occurredAt: input.now,
      outcome: "succeeded",
    });
    return { kind: "rotated", operation, fromKeyVersion: current.keyVersion, toKeyVersion: next.keyVersion };
  });
}
