import {
  committedActionReceiptV1Schema,
  type CommittedActionReceiptV1,
} from "@/agent/contracts/v1";

export const runStatesV1 = [
  "queued",
  "running",
  "awaiting_user",
  "partially_completed",
  "completed",
  "failed",
  "cancelled",
  "outcome_unknown",
] as const;
export type RunStateV1 = (typeof runStatesV1)[number];

export const actionStatesV1 = [
  "proposed",
  "awaiting_user",
  "approved",
  "rejected",
  "expired",
  "dispatching",
  "committed",
  "failed",
  "outcome_unknown",
  "reconciled_committed",
  "reconciled_failed",
] as const;
export type ActionStateV1 = (typeof actionStatesV1)[number];

export const questionStatesV1 = ["open", "answered", "expired", "cancelled"] as const;
export type QuestionStateV1 = (typeof questionStatesV1)[number];

const runTransitions: Record<RunStateV1, readonly RunStateV1[]> = {
  queued: ["running"],
  running: ["awaiting_user", "partially_completed", "completed", "failed", "cancelled", "outcome_unknown"],
  awaiting_user: [],
  partially_completed: [],
  completed: [],
  failed: [],
  cancelled: [],
  outcome_unknown: ["completed", "partially_completed", "failed"],
};

const actionTransitions: Record<ActionStateV1, readonly ActionStateV1[]> = {
  proposed: ["awaiting_user", "approved", "rejected", "expired"],
  awaiting_user: ["approved", "rejected", "expired"],
  approved: ["dispatching"],
  rejected: [],
  expired: [],
  dispatching: ["committed", "failed", "outcome_unknown"],
  committed: [],
  failed: [],
  outcome_unknown: ["reconciled_committed", "reconciled_failed"],
  reconciled_committed: [],
  reconciled_failed: [],
};

const questionTransitions: Record<QuestionStateV1, readonly QuestionStateV1[]> = {
  open: ["answered", "expired", "cancelled"],
  answered: [],
  expired: [],
  cancelled: [],
};

export type ActionTransitionCauseV1 = "normal" | "permission_revoked";

export function canTransitionRunV1(from: RunStateV1, to: RunStateV1): boolean {
  return runTransitions[from].includes(to);
}

export function canTransitionActionV1(
  from: ActionStateV1,
  to: ActionStateV1,
  cause: ActionTransitionCauseV1 = "normal",
): boolean {
  if (cause === "permission_revoked" && (from === "awaiting_user" || from === "approved") && to === "rejected") {
    return true;
  }
  return actionTransitions[from].includes(to);
}

export function canTransitionQuestionV1(from: QuestionStateV1, to: QuestionStateV1): boolean {
  return questionTransitions[from].includes(to);
}

export class InvalidAgentStateTransitionError extends Error {
  constructor(scope: "run" | "action" | "question", from: string, to: string) {
    super("Invalid " + scope + " transition: " + from + " -> " + to);
    this.name = "InvalidAgentStateTransitionError";
  }
}

export function assertRunTransitionV1(from: RunStateV1, to: RunStateV1): void {
  if (!canTransitionRunV1(from, to)) throw new InvalidAgentStateTransitionError("run", from, to);
}

export function assertActionTransitionV1(
  from: ActionStateV1,
  to: ActionStateV1,
  cause: ActionTransitionCauseV1 = "normal",
): void {
  if (!canTransitionActionV1(from, to, cause)) throw new InvalidAgentStateTransitionError("action", from, to);
}

export function assertQuestionTransitionV1(from: QuestionStateV1, to: QuestionStateV1): void {
  if (!canTransitionQuestionV1(from, to)) throw new InvalidAgentStateTransitionError("question", from, to);
}

const pendingActionStates = new Set<ActionStateV1>(["proposed", "awaiting_user", "approved", "dispatching"]);
const committedActionStates = new Set<ActionStateV1>(["committed", "reconciled_committed"]);
const failedActionStates = new Set<ActionStateV1>(["failed", "rejected", "expired", "reconciled_failed"]);

/** Derives truthful parent-run completion after every child has reached a final outcome. */
export function resolveRunOutcomeV1(actionStates: readonly ActionStateV1[]): RunStateV1 {
  if (actionStates.some((state) => state === "outcome_unknown")) return "outcome_unknown";
  if (actionStates.some((state) => pendingActionStates.has(state))) return "running";

  const committedCount = actionStates.filter((state) => committedActionStates.has(state)).length;
  const failedCount = actionStates.filter((state) => failedActionStates.has(state)).length;
  if (committedCount > 0 && failedCount > 0) return "partially_completed";
  if (committedCount > 0 || actionStates.length === 0) return "completed";
  return "failed";
}

export interface RunLeaseV1 {
  ownerId: string;
  runId: string;
  generation: number;
  leaseTokenHash: string;
  expiresAt: string;
}

export function isCurrentLeaseV1(input: {
  lease: RunLeaseV1;
  ownerId: string;
  runId: string;
  generation: number;
  leaseTokenHash: string;
  now: string;
}): boolean {
  const { lease } = input;
  return (
    lease.ownerId === input.ownerId &&
    lease.runId === input.runId &&
    lease.generation === input.generation &&
    lease.leaseTokenHash === input.leaseTokenHash &&
    Date.parse(lease.expiresAt) > Date.parse(input.now)
  );
}

export function nextLeaseGenerationV1(currentGeneration: number): number {
  if (!Number.isSafeInteger(currentGeneration) || currentGeneration < 0 || currentGeneration === Number.MAX_SAFE_INTEGER) {
    throw new RangeError("Lease generation must be a non-negative safe integer below the maximum");
  }
  return currentGeneration + 1;
}

/** An expired dispatch is uncertain; it must not be re-approved or retried with a fresh key. */
export function stateAfterLeaseExpiryV1(actionState: ActionStateV1): ActionStateV1 | null {
  if (actionState === "dispatching") return "outcome_unknown";
  if (actionState === "proposed" || actionState === "awaiting_user" || actionState === "approved") return "expired";
  return null;
}

export interface UnknownActionIdentityV1 {
  actionId: string;
  ownerId: string;
  operationKey: string;
  actionHash: string;
  status: "outcome_unknown";
}

export type ReconciliationEvidenceV1 =
  | {
      source: "domain_operation_key_lookup";
      outcome: "committed";
      receipt: CommittedActionReceiptV1;
    }
  | {
      source: "domain_operation_key_lookup";
      outcome: "not_committed";
      ownerId: string;
      actionId: string;
      operationKey: string;
      actionHash: string;
    };

export type ReconciliationResultV1 =
  | { actionState: "reconciled_committed"; receipt: CommittedActionReceiptV1 }
  | { actionState: "reconciled_failed"; receipt: null };

/** Reconciliation is identity-bound and never returns an action to dispatchable state. */
export function reconcileUnknownActionV1(
  action: UnknownActionIdentityV1,
  evidence: ReconciliationEvidenceV1,
): ReconciliationResultV1 {
  if (action.status !== "outcome_unknown") {
    throw new InvalidAgentStateTransitionError("action", action.status, "reconciled");
  }

  if (evidence.outcome === "committed") {
    const receipt = committedActionReceiptV1Schema.parse(evidence.receipt);
    if (
      receipt.ownerId !== action.ownerId ||
      receipt.actionId !== action.actionId ||
      receipt.operationKey !== action.operationKey ||
      receipt.actionHash !== action.actionHash
    ) {
      throw new Error("Reconciliation receipt does not match the unknown action identity");
    }
    return { actionState: "reconciled_committed", receipt: { ...receipt, status: "reconciled_committed" } };
  }

  if (
    evidence.ownerId !== action.ownerId ||
    evidence.actionId !== action.actionId ||
    evidence.operationKey !== action.operationKey ||
    evidence.actionHash !== action.actionHash
  ) {
    throw new Error("Negative reconciliation evidence does not match the unknown action identity");
  }
  return { actionState: "reconciled_failed", receipt: null };
}
