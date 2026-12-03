import { describe, expect, it } from "vitest";
import { encryptEnvelopeV1 } from "@/agent/crypto";
import { SyntheticKeyProvider } from "@/agent/crypto.testing";
import { enforceSyntheticBackupRetentionV1, restoreAgentSnapshotForOwnerV1, type EncryptedAgentSnapshotV1 } from "@/agent/restore";
import { SyntheticDeletionMarkerStore } from "@/agent/restore.testing";

const now = "2026-12-01T10:00:00.000Z";
const ownerId = "restore-owner";

async function record(input: { ownerId?: string; recordId: string; createdAt?: string; expiresAt?: string; operationKey?: string | null; content?: string }) {
  const recordOwner = input.ownerId ?? ownerId;
  const context = {
    ownerId: recordOwner,
    table: "agent_messages",
    column: "content_envelope",
    recordId: input.recordId,
    contentKind: "user_message",
    schemaVersion: 1,
  } as const;
  return {
    ownerId: recordOwner,
    recordId: input.recordId,
    table: context.table,
    column: context.column,
    contentKind: context.contentKind,
    schemaVersion: 1,
    retentionKind: "conversation_content" as const,
    createdAt: input.createdAt ?? "2026-11-20T10:00:00.000Z",
    expiresAt: input.expiresAt ?? "2027-02-18T10:00:00.000Z",
    terminalAt: null,
    operationKey: input.operationKey ?? null,
    envelope: await encryptEnvelopeV1(input.content ?? "synthetic private content", context, keys),
  };
}

const keys = SyntheticKeyProvider.create("history-1");

describe("isolated Agent restore gate", () => {
  it("restores historical-key envelopes only after marker and retention checks", async () => {
    const active = await record({ recordId: "message-active" });
    const old = await record({ recordId: "message-expired", createdAt: "2026-08-01T10:00:00.000Z", expiresAt: "2026-10-30T10:00:00.000Z" });
    const deleted = await record({ recordId: "action-deleted", operationKey: "agent:v1:action-deleted" });
    const otherOwner = await record({ ownerId: "another-owner", recordId: "other-owner-message" });
    keys.addVersion("history-2");
    keys.setCurrent("history-2");
    const snapshot: EncryptedAgentSnapshotV1 = {
      format: "ascent-agent-snapshot",
      version: 1,
      snapshotId: "snapshot-1",
      createdAt: "2026-11-25T10:00:00.000Z",
      records: [active, old, deleted, otherOwner],
      operationTombstones: [],
    };
    const markers = new SyntheticDeletionMarkerStore();
    markers.markRecordDeleted(ownerId, "action-deleted");
    markers.markOperationDeleted(ownerId, "agent:v1:action-deleted");
    const restored = await restoreAgentSnapshotForOwnerV1({ snapshot, ownerId, now, keys, deletionMarkers: markers });
    expect(restored.records.map((item) => item.recordId)).toEqual(["message-active"]);
    expect(restored.operationTombstones).toContainEqual({ ownerId, operationKey: "agent:v1:action-deleted" });
  });

  it("fails closed when the marker ledger or a historical key is unavailable", async () => {
    const item = await record({ recordId: "message-keyed" });
    const snapshot: EncryptedAgentSnapshotV1 = {
      format: "ascent-agent-snapshot", version: 1, snapshotId: "snapshot-2", createdAt: "2026-11-25T10:00:00.000Z",
      records: [item], operationTombstones: [],
    };
    const markers = new SyntheticDeletionMarkerStore();
    markers.available = false;
    await expect(restoreAgentSnapshotForOwnerV1({ snapshot, ownerId, now, keys, deletionMarkers: markers }))
      .rejects.toMatchObject({ code: "deletion_marker_unavailable" });
    markers.available = true;
    const noHistoricalKey = SyntheticKeyProvider.create("history-2");
    await expect(restoreAgentSnapshotForOwnerV1({ snapshot, ownerId, now, keys: noHistoricalKey, deletionMarkers: markers }))
      .rejects.toMatchObject({ code: "envelope_invalid" });
  });

  it("rejects snapshots outside the approved age window and prunes isolated backups by age and count", () => {
    const markers = new SyntheticDeletionMarkerStore();
    const tooOld: EncryptedAgentSnapshotV1 = { format: "ascent-agent-snapshot", version: 1, snapshotId: "too-old", createdAt: "2026-10-01T10:00:00.000Z", records: [], operationTombstones: [] };
    return expect(restoreAgentSnapshotForOwnerV1({ snapshot: tooOld, ownerId, now, keys, deletionMarkers: markers }))
      .rejects.toMatchObject({ code: "snapshot_too_old" })
      .then(() => {
        const snapshots = Array.from({ length: 40 }, (_, index) => ({
          id: `snapshot-${index}`,
          createdAt: new Date(Date.parse(now) - index * 86_400_000).toISOString(),
        }));
        const result = enforceSyntheticBackupRetentionV1(snapshots, now);
        expect(result.retained).toHaveLength(30);
        expect(result.removedIds).toHaveLength(10);
      });
  });
});
