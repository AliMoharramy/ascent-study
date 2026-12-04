import type { AgentDeletionMarkerStoreV1 } from "@/agent/restore";

/** Disposable independent marker store used only by isolated restore tests. */
export class SyntheticDeletionMarkerStore implements AgentDeletionMarkerStoreV1 {
  private readonly records = new Map<string, Set<string>>();
  private readonly operations = new Map<string, Set<string>>();
  available = true;

  markRecordDeleted(ownerId: string, recordId: string): void {
    const set = this.records.get(ownerId) ?? new Set<string>();
    set.add(recordId);
    this.records.set(ownerId, set);
  }

  markOperationDeleted(ownerId: string, operationKey: string): void {
    const set = this.operations.get(ownerId) ?? new Set<string>();
    set.add(operationKey);
    this.operations.set(ownerId, set);
  }

  async loadForOwner(ownerId: string): Promise<{ recordIds: readonly string[]; operationKeys: readonly string[] }> {
    if (!this.available) throw new Error("Synthetic marker store unavailable");
    return { recordIds: [...(this.records.get(ownerId) ?? [])], operationKeys: [...(this.operations.get(ownerId) ?? [])] };
  }
}

