import { z } from "zod";
import { decryptEnvelopeV1, encryptedFieldEnvelopeV1Schema, type KeyProviderV1 } from "@/agent/crypto";
import { utcDateTimeV1Schema } from "@/agent/contracts/v1";

const retentionKind = z.enum(["conversation_content", "terminal_action_content", "receipt_metadata", "permission_history"]);
const protectedSnapshotRecordV1Schema = z.object({
  ownerId: z.string().min(1).max(80),
  recordId: z.string().min(1).max(80),
  table: z.string().min(1).max(80).regex(/^[a-z][a-z0-9_]*$/),
  column: z.string().min(1).max(80).regex(/^[a-z][a-z0-9_]*$/),
  contentKind: z.string().min(1).max(80).regex(/^[a-z][a-z0-9_]*$/),
  schemaVersion: z.number().int().min(1).max(1000),
  retentionKind,
  createdAt: utcDateTimeV1Schema,
  expiresAt: utcDateTimeV1Schema,
  terminalAt: utcDateTimeV1Schema.nullable(),
  operationKey: z.string().min(1).max(120).nullable(),
  envelope: encryptedFieldEnvelopeV1Schema,
}).strict();

export const encryptedAgentSnapshotV1Schema = z.object({
  format: z.literal("ascent-agent-snapshot"),
  version: z.literal(1),
  snapshotId: z.string().min(1).max(80),
  createdAt: utcDateTimeV1Schema,
  records: z.array(protectedSnapshotRecordV1Schema).max(100_000),
  operationTombstones: z.array(z.object({ ownerId: z.string().min(1).max(80), operationKey: z.string().min(1).max(120) }).strict()).max(100_000),
}).strict();

export type EncryptedAgentSnapshotV1 = z.infer<typeof encryptedAgentSnapshotV1Schema>;
export interface AgentDeletionMarkerStoreV1 {
  loadForOwner(ownerId: string): Promise<{ recordIds: readonly string[]; operationKeys: readonly string[] }>;
}

export type AgentRestoreErrorCode = "invalid_snapshot" | "snapshot_too_old" | "snapshot_from_future" | "deletion_marker_unavailable" | "owner_scope_mismatch" | "envelope_invalid";
export class AgentRestoreError extends Error {
  constructor(readonly code: AgentRestoreErrorCode) {
    super("Agent restore failed closed: " + code);
    this.name = "AgentRestoreError";
  }
}

const DAY_MS = 86_400_000;

function retained(record: z.infer<typeof protectedSnapshotRecordV1Schema>, now: number): boolean {
  const created = Date.parse(record.createdAt);
  if (Date.parse(record.expiresAt) <= now) return false;
  if (record.retentionKind === "conversation_content") return now < Math.min(Date.parse(record.expiresAt), created + 90 * DAY_MS);
  if (record.retentionKind === "terminal_action_content") {
    return record.terminalAt === null || now < Math.min(Date.parse(record.expiresAt), Date.parse(record.terminalAt) + 90 * DAY_MS);
  }
  if (record.retentionKind === "receipt_metadata") return now < Math.min(Date.parse(record.expiresAt), created + 365 * DAY_MS);
  return record.terminalAt === null || now < Math.min(Date.parse(record.expiresAt), Date.parse(record.terminalAt) + 365 * DAY_MS);
}

/** Isolated restore gate: verify ciphertext and retention, apply independent markers, then return encrypted rows for serving. */
export async function restoreAgentSnapshotForOwnerV1(input: {
  snapshot: unknown;
  ownerId: string;
  now: string;
  keys: KeyProviderV1;
  deletionMarkers: AgentDeletionMarkerStoreV1;
}): Promise<EncryptedAgentSnapshotV1> {
  const snapshot = encryptedAgentSnapshotV1Schema.safeParse(input.snapshot);
  if (!snapshot.success || !utcDateTimeV1Schema.safeParse(input.now).success) throw new AgentRestoreError("invalid_snapshot");
  const now = Date.parse(input.now);
  const createdAt = Date.parse(snapshot.data.createdAt);
  if (createdAt > now) throw new AgentRestoreError("snapshot_from_future");
  if (now - createdAt > 35 * DAY_MS) throw new AgentRestoreError("snapshot_too_old");

  let markers: { recordIds: readonly string[]; operationKeys: readonly string[] };
  try {
    markers = await input.deletionMarkers.loadForOwner(input.ownerId);
  } catch {
    throw new AgentRestoreError("deletion_marker_unavailable");
  }
  if (!markers || !Array.isArray(markers.recordIds) || !Array.isArray(markers.operationKeys)) {
    throw new AgentRestoreError("deletion_marker_unavailable");
  }
  const deletedRecords = new Set(markers.recordIds);
  const deletedOperations = new Set(markers.operationKeys);
  const records = [] as EncryptedAgentSnapshotV1["records"];

  for (const record of snapshot.data.records) {
    if (record.ownerId !== input.ownerId) continue;
    if (deletedRecords.has(record.recordId) || (record.operationKey !== null && deletedOperations.has(record.operationKey))) continue;
    if (!retained(record, now)) continue;
    try {
      await decryptEnvelopeV1(record.envelope, {
        ownerId: record.ownerId,
        table: record.table,
        column: record.column,
        recordId: record.recordId,
        contentKind: record.contentKind,
        schemaVersion: record.schemaVersion,
      }, input.keys);
    } catch {
      throw new AgentRestoreError("envelope_invalid");
    }
    records.push(record);
  }

  const operationTombstones = [
    ...snapshot.data.operationTombstones.filter((tombstone) => tombstone.ownerId === input.ownerId),
    ...markers.operationKeys.map((operationKey) => ({ ownerId: input.ownerId, operationKey })),
  ];
  const uniqueTombstones = [...new Map(operationTombstones.map((item) => [item.operationKey, item])).values()];
  return { ...snapshot.data, records, operationTombstones: uniqueTombstones };
}

export interface BackupSnapshotMetaV1 { id: string; createdAt: string }

/** Isolated policy helper only. Live backup pruning is intentionally unchanged. */
export function enforceSyntheticBackupRetentionV1(snapshots: readonly BackupSnapshotMetaV1[], now: string): {
  retained: BackupSnapshotMetaV1[];
  removedIds: string[];
} {
  if (!utcDateTimeV1Schema.safeParse(now).success) throw new AgentRestoreError("invalid_snapshot");
  const nowMs = Date.parse(now);
  const parsed = snapshots.map((snapshot) => {
    if (!utcDateTimeV1Schema.safeParse(snapshot.createdAt).success) throw new AgentRestoreError("invalid_snapshot");
    return { ...snapshot, instant: Date.parse(snapshot.createdAt) };
  });
  if (parsed.some((snapshot) => snapshot.instant > nowMs)) throw new AgentRestoreError("snapshot_from_future");
  const recent = parsed.sort((a, b) => b.instant - a.instant).filter((snapshot) => nowMs - snapshot.instant <= 35 * DAY_MS);
  const kept = recent.slice(0, 30);
  const keepIds = new Set(kept.map((snapshot) => snapshot.id));
  return { retained: kept.map(({ instant: _instant, ...snapshot }) => snapshot), removedIds: parsed.filter((snapshot) => !keepIds.has(snapshot.id)).map((snapshot) => snapshot.id) };
}
