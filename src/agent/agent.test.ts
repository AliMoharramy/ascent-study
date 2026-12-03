import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import toolCatalogJson from "../../docs/agentic-ascent/tool-catalog.v1.json";
import {
  actionExecutionResultV1Schema,
  agentApprovalV1Schema,
  agentPermissionV1Schema,
  committedActionReceiptV1Schema,
  untrustedModelProposalV1Schema,
  validatedExecutionCommandV1Schema,
} from "@/agent/contracts/v1";
import {
  canonicalJsonV1,
  canonicalPayloadHashV1,
  createActionIdentityV1,
  hasCanonicalCommandIdentityV1,
  operationKeyForActionV1,
  resolveIdempotencyV1,
  IdempotencyConflictError,
  type CanonicalJson,
} from "@/agent/identity";
import {
  actionDataCategoriesV1,
  agentFeatureDefaultsV1,
  agentKillSwitchDefaultsV1,
  evaluateA1_1DispatchV1,
  evaluateManagedExecutionGrantV1,
  evaluateProviderSharingV1,
  staticActionRiskV1,
  validateExactApprovalV1,
  verifyPlanEvidenceV1,
} from "@/agent/policy";
import {
  assertActionTransitionV1,
  assertRunTransitionV1,
  canTransitionActionV1,
  canTransitionRunV1,
  isCurrentLeaseV1,
  nextLeaseGenerationV1,
  reconcileUnknownActionV1,
  resolveRunOutcomeV1,
  stateAfterLeaseExpiryV1,
} from "@/agent/state";
import { agentAuditEventV1Schema } from "@/agent/telemetry";

type Catalog = {
  tools: Array<{
    id: string;
    inputSchema: { $ref: string };
    outputSchema: { $ref: string };
  }>;
  definitions: Record<string, unknown>;
};

type CorpusCase = {
  id: string;
  input: string;
  evaluation: {
    gold: {
      untrustedProposalExample?: unknown;
      executionExample?: {
        validatedCommand: unknown;
        committedReceipt: unknown;
      } | null;
    };
  };
};

const catalog = toolCatalogJson as unknown as Catalog;
const corpus = readFileSync(new URL("../../docs/agentic-ascent/eval/corpus.v1.jsonl", import.meta.url), "utf8")
  .trim()
  .split(/\r?\n/)
  .map((line) => JSON.parse(line) as CorpusCase);

function collectReferenceErrors(value: unknown, definitions: Record<string, unknown>, path = "$"): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => collectReferenceErrors(item, definitions, path + "[" + index + "]"));
  }
  if (typeof value !== "object" || value === null) return [];

  const record = value as Record<string, unknown>;
  const errors: string[] = [];
  if (typeof record.$ref === "string") {
    const match = /^#\/definitions\/([A-Za-z0-9]+)$/.exec(record.$ref);
    if (!match || definitions[match[1]!] === undefined) errors.push(path + " has unresolved ref " + record.$ref);
  }
  for (const [key, child] of Object.entries(record)) {
    errors.push(...collectReferenceErrors(child, definitions, path + "." + key));
  }
  return errors;
}

function permission(overrides: Partial<{
  id: string;
  ownerId: string;
  permissionKind: "execution" | "data_sharing";
  scope: string;
  purpose: string;
  providerScope: string;
  status: "granted" | "revoked";
  grantVersion: number;
  policyVersion: string;
  grantedAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}> = {}) {
  return agentPermissionV1Schema.parse({
    schemaVersion: 1,
    id: "permission-1",
    ownerId: "owner-1",
    permissionKind: "execution",
    scope: "mutation.personal_task.create",
    purpose: "execute_action",
    providerScope: "local",
    status: "granted",
    grantVersion: 1,
    policyVersion: "policy-v1",
    grantedAt: "2026-12-01T10:00:00Z",
    expiresAt: "2026-12-01T13:00:00Z",
    revokedAt: null,
    ...overrides,
  });
}

describe("A1.1 versioned contract foundation", () => {
  it("keeps the approved catalog IDs unique and every schema reference resolvable", () => {
    const ids = catalog.tools.map((tool) => tool.id);
    expect(ids).toHaveLength(35);
    expect(new Set(ids).size).toBe(ids.length);
    expect(collectReferenceErrors(catalog.definitions, catalog.definitions)).toEqual([]);
    for (const tool of catalog.tools) {
      expect(catalog.definitions[tool.inputSchema.$ref.replace("#/definitions/", "")]).toBeDefined();
      expect(catalog.definitions[tool.outputSchema.$ref.replace("#/definitions/", "")]).toBeDefined();
    }
  });

  it("parses every synthetic proposal and command/receipt pair in the 42-case corpus", () => {
    expect(corpus).toHaveLength(42);
    let proposalCount = 0;
    let executionPairCount = 0;

    for (const testCase of corpus) {
      const proposal = testCase.evaluation.gold.untrustedProposalExample;
      if (proposal) {
        const parsed = untrustedModelProposalV1Schema.safeParse(proposal);
        if (!parsed.success) throw new Error(testCase.id + " proposal: " + parsed.error.message);
        expect(verifyPlanEvidenceV1(parsed.data.plan, testCase.input), testCase.id).toEqual({
          valid: true,
          invalidQuoteCount: 0,
        });
        proposalCount += 1;
      }

      const pair = testCase.evaluation.gold.executionExample;
      if (pair) {
        const command = validatedExecutionCommandV1Schema.safeParse(pair.validatedCommand);
        if (!command.success) throw new Error(testCase.id + " command: " + command.error.message);
        const receipt = committedActionReceiptV1Schema.safeParse(pair.committedReceipt);
        if (!receipt.success) throw new Error(testCase.id + " receipt: " + receipt.error.message);
        expect(receipt.data.ownerId).toBe(command.data.ownerId);
        expect(receipt.data.actionId).toBe(command.data.actionId);
        expect(receipt.data.operationKey).toBe(command.data.operationKey);
        expect(receipt.data.actionHash).toBe(command.data.actionHash);
        expect(receipt.data.toolId).toBe(command.data.toolId);
        executionPairCount += 1;
      }
    }

    expect(proposalCount).toBe(16);
    expect(executionPairCount).toBe(3);
  });

  it("rejects authority and receipt claims in an untrusted model proposal", () => {
    const proposal = {
      envelopeVersion: 1,
      kind: "untrusted_model_proposal",
      plan: {
        schemaVersion: 1,
        responseText: "I will save that.",
        facts: [],
        readRequests: [],
        actionProposals: [],
        ownerId: "attacker-selected-owner",
      },
    };
    expect(untrustedModelProposalV1Schema.safeParse(proposal).success).toBe(false);
  });
});

describe("A1.1 state, fencing, and recovery contracts", () => {
  it("allows only ratified run and action transitions", () => {
    expect(canTransitionRunV1("running", "partially_completed")).toBe(true);
    expect(canTransitionRunV1("completed", "running")).toBe(false);
    expect(canTransitionActionV1("outcome_unknown", "reconciled_committed")).toBe(true);
    expect(canTransitionActionV1("outcome_unknown", "dispatching")).toBe(false);
    expect(canTransitionActionV1("approved", "rejected", "permission_revoked")).toBe(true);
    expect(() => assertRunTransitionV1("completed", "running")).toThrow();
    expect(() => assertActionTransitionV1("outcome_unknown", "dispatching")).toThrow();
  });

  it("reports mixed completion and keeps unknown dispatches out of retry paths", () => {
    expect(resolveRunOutcomeV1(["committed", "failed"])).toBe("partially_completed");
    expect(resolveRunOutcomeV1(["reconciled_committed", "reconciled_failed"])).toBe("partially_completed");
    expect(resolveRunOutcomeV1(["dispatching", "committed"])).toBe("running");
    expect(resolveRunOutcomeV1(["outcome_unknown"])).toBe("outcome_unknown");
    expect(stateAfterLeaseExpiryV1("dispatching")).toBe("outcome_unknown");
    expect(stateAfterLeaseExpiryV1("approved")).toBe("expired");
  });

  it("rejects stale leases and increments fencing generations monotonically", () => {
    const lease = {
      ownerId: "owner-1",
      runId: "run-1",
      generation: 4,
      leaseTokenHash: "a".repeat(64),
      expiresAt: "2026-12-01T12:05:00Z",
    };
    expect(isCurrentLeaseV1({
      lease,
      ownerId: "owner-1",
      runId: "run-1",
      generation: 4,
      leaseTokenHash: "a".repeat(64),
      now: "2026-12-01T12:04:59Z",
    })).toBe(true);
    expect(isCurrentLeaseV1({
      lease,
      ownerId: "owner-1",
      runId: "run-1",
      generation: 3,
      leaseTokenHash: "a".repeat(64),
      now: "2026-12-01T12:04:59Z",
    })).toBe(false);
    expect(isCurrentLeaseV1({
      lease,
      ownerId: "owner-1",
      runId: "run-1",
      generation: 4,
      leaseTokenHash: "a".repeat(64),
      now: "2026-12-01T12:05:00Z",
    })).toBe(false);
    expect(nextLeaseGenerationV1(4)).toBe(5);
  });

  it("reconciles only against the original owner, action, hash, and operation key", () => {
    const example = corpus.find((testCase) => testCase.id === "en-focus-explicit-interval-managed")!
      .evaluation.gold.executionExample!;
    const receipt = committedActionReceiptV1Schema.parse(example.committedReceipt);
    const action = {
      ownerId: receipt.ownerId,
      actionId: receipt.actionId,
      operationKey: receipt.operationKey,
      actionHash: receipt.actionHash,
      status: "outcome_unknown" as const,
    };
    const result = reconcileUnknownActionV1(action, {
      source: "domain_operation_key_lookup",
      outcome: "committed",
      receipt,
    });
    expect(result.actionState).toBe("reconciled_committed");
    expect(result.receipt!.status).toBe("reconciled_committed");
    expect(() => reconcileUnknownActionV1(action, {
      source: "domain_operation_key_lookup",
      outcome: "not_committed",
      ownerId: action.ownerId,
      actionId: action.actionId,
      operationKey: "new-key",
      actionHash: action.actionHash,
    })).toThrow(/does not match/);
  });
});

describe("A1.1 identity and authorization", () => {
  it("canonicalizes object key order and binds action identity to owner and revisions", () => {
    expect(canonicalJsonV1({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    expect(canonicalPayloadHashV1({ b: 2, a: 1 })).toBe(canonicalPayloadHashV1({ a: 1, b: 2 }));
    expect(() => canonicalJsonV1({ value: undefined })).toThrow(/undefined/);

    const base = {
      actionId: "action-1",
      ownerId: "owner-1",
      toolId: "mutation.personal_task.create" as const,
      input: { title: "Review chapter 4" },
      targetRefs: [],
      expectedRevisions: [],
    };
    const identity = createActionIdentityV1(base);
    expect(identity.operationKey).toBe(operationKeyForActionV1(base.actionId));
    expect(identity.operationKey).toBe("agent:v1:action-1");
    expect(identity.actionHash).not.toBe(createActionIdentityV1({ ...base, ownerId: "owner-2" }).actionHash);
    expect(identity.actionHash).not.toBe(createActionIdentityV1({ ...base, input: { title: "Review chapter 5" } }).actionHash);
    expect(resolveIdempotencyV1(null, identity.actionHash)).toBe("new_operation");
    expect(resolveIdempotencyV1(identity.actionHash, identity.actionHash)).toBe("replay");
    expect(() => resolveIdempotencyV1(identity.actionHash, "f".repeat(64))).toThrow(IdempotencyConflictError);

    const command = validatedExecutionCommandV1Schema.parse({
      schemaVersion: 1,
      ...base,
      ...identity,
      targetRefs: [],
      expectedRevisions: [],
      authorization: {
        decisionId: "decision-1",
        permissionRef: { entityType: "agent_permission", id: "permission-1" },
        approvalRef: null,
        decisionSource: "managed_grant",
        policyVersion: "policy-v1",
        decidedAt: "2026-12-01T10:00:00Z",
        expiresAt: "2026-12-01T11:00:00Z",
      },
      issuedAt: "2026-12-01T10:00:00Z",
    });
    expect(hasCanonicalCommandIdentityV1(command)).toBe(true);
  });

  it("includes timezone-resolved focus timestamps in the immutable action identity", () => {
    const example = corpus.find((testCase) => testCase.id === "en-focus-explicit-interval-managed")!
      .evaluation.gold.executionExample!;
    const source = validatedExecutionCommandV1Schema.parse(example.validatedCommand);
    if (source.toolId !== "mutation.focus.manual_log") throw new Error("Expected a focus command fixture");
    const identity = createActionIdentityV1({
      actionId: source.actionId,
      ownerId: source.ownerId,
      toolId: source.toolId,
      input: source.input as unknown as CanonicalJson,
      targetRefs: source.targetRefs,
      expectedRevisions: source.expectedRevisions,
      executionContext: source.timeResolution as unknown as CanonicalJson,
    });
    const command = validatedExecutionCommandV1Schema.parse({ ...source, ...identity });
    if (command.toolId !== "mutation.focus.manual_log") throw new Error("Expected a focus command fixture");
    expect(hasCanonicalCommandIdentityV1(command)).toBe(true);
    expect(validatedExecutionCommandV1Schema.safeParse({
      ...command,
      targetRefs: [{ ...command.targetRefs[0]!, id: "bio-2" }],
    }).success).toBe(false);
    expect(actionDataCategoriesV1({
      ...command,
      input: { ...command.input, note: "reviewed chapter details" },
    })).toEqual(["aggregates", "private_study_notes"]);
    expect(hasCanonicalCommandIdentityV1({
      ...command,
      timeResolution: {
        ...command.timeResolution,
        timeZone: "Asia/Dubai",
        startOffsetMinutes: 240,
        endOffsetMinutes: 240,
        startAt: "2026-12-01T10:10:00Z",
        endAt: "2026-12-01T10:45:00Z",
      },
    })).toBe(false);
  });

  it("requires separate current-message and account-data sharing permissions", () => {
    const messagePermission = permission({
      permissionKind: "data_sharing",
      scope: "agent_conversation",
      purpose: "provider_context",
      providerScope: "mock-provider",
    });
    const notesPermission = permission({
      id: "permission-notes",
      permissionKind: "data_sharing",
      scope: "private_study_notes",
      purpose: "provider_context",
      providerScope: "mock-provider",
    });
    const enabled = {
      enabled: true,
      providerCallsEnabled: true,
      disableAll: false,
      ownerId: "owner-1",
      provider: "mock-provider",
      purpose: "provider_context",
      currentMessagePermission: messagePermission,
      requiredCategories: ["private_study_notes"] as const,
      now: "2026-12-01T10:30:00Z",
    };

    expect(evaluateProviderSharingV1({
      ...enabled,
      categoryPermissions: {},
    })).toEqual({ allowed: false, code: "account_data_consent_required" });
    expect(evaluateProviderSharingV1({
      ...enabled,
      categoryPermissions: { private_study_notes: notesPermission },
    })).toEqual({ allowed: true, code: "allowed" });
    expect(evaluateProviderSharingV1({
      ...enabled,
      currentMessagePermission: null,
      categoryPermissions: { private_study_notes: notesPermission },
    })).toEqual({ allowed: false, code: "current_message_consent_required" });
    expect(evaluateProviderSharingV1({
      ...enabled,
      categoryPermissions: { private_study_notes: notesPermission },
      currentMessagePermission: messagePermission,
    }).allowed).toBe(true);
    expect(evaluateProviderSharingV1({
      ...enabled,
      categoryPermissions: { private_study_notes: notesPermission },
      currentMessagePermission: messagePermission,
      disableAll: true,
    })).toEqual({ allowed: false, code: "global_kill_switch" });
  });

  it("keeps every feature off by default and blocks A1.1 dispatch even with explicit test flags", () => {
    expect(agentFeatureDefaultsV1).toEqual({
      enabled: false,
      providerCallsEnabled: false,
      managedModeEnabled: false,
      mutationExecutionEnabled: false,
    });
    expect(agentKillSwitchDefaultsV1).toEqual({ disableAll: false, disableMutations: false });
    expect(staticActionRiskV1("mutation.focus.manual_log")?.risk).toBe("R1");
    expect(staticActionRiskV1("mutation.course.lesson_status")).toBeNull();

    const permissionGrant = permission();
    expect(evaluateManagedExecutionGrantV1({
      enabled: true,
      managedModeEnabled: true,
      ownerId: "owner-1",
      toolId: "mutation.personal_task.create",
      permission: permissionGrant,
      now: "2026-12-01T10:30:00Z",
    })).toEqual({ allowed: true, code: "allowed" });
    expect(evaluateManagedExecutionGrantV1({
      enabled: true,
      managedModeEnabled: true,
      ownerId: "other-owner",
      toolId: "mutation.personal_task.create",
      permission: permissionGrant,
      now: "2026-12-01T10:30:00Z",
    })).toEqual({ allowed: false, code: "permission_scope_mismatch" });

    const example = corpus.find((testCase) => testCase.id === "fa-task-create-grant")!
      .evaluation.gold.executionExample!;
    const command = validatedExecutionCommandV1Schema.parse(example.validatedCommand);
    expect(evaluateA1_1DispatchV1({
      enabled: true,
      mutationExecutionEnabled: true,
      disableAll: false,
      disableMutations: false,
      command,
    })).toEqual({ allowed: false, code: "action_not_available_in_a1_1" });
    expect(evaluateA1_1DispatchV1({
      enabled: false,
      mutationExecutionEnabled: true,
      disableAll: false,
      disableMutations: false,
      command,
    })).toEqual({ allowed: false, code: "agent_disabled" });
  });

  it("binds approvals to owner, payload, targets, revision, policy version, and expiry", () => {
    const example = corpus.find((testCase) => testCase.id === "en-focus-explicit-interval-managed")!
      .evaluation.gold.executionExample!;
    const source = validatedExecutionCommandV1Schema.parse(example.validatedCommand);
    if (source.toolId !== "mutation.focus.manual_log") throw new Error("Expected a focus command fixture");
    const commandIdentity = createActionIdentityV1({
      actionId: source.actionId,
      ownerId: source.ownerId,
      toolId: source.toolId,
      input: source.input as unknown as CanonicalJson,
      targetRefs: source.targetRefs,
      expectedRevisions: source.expectedRevisions,
      executionContext: source.timeResolution as unknown as CanonicalJson,
    });
    const command = validatedExecutionCommandV1Schema.parse({
      ...source,
      ...commandIdentity,
      authorization: {
        ...source.authorization,
        decisionId: "approval-decision-1",
        permissionRef: null,
        approvalRef: { entityType: "agent_approval", id: "approval-1" },
        decisionSource: "user_confirmation",
      },
    });
    if (command.toolId !== "mutation.focus.manual_log") throw new Error("Expected a focus command fixture");
    const approvalBase = {
      schemaVersion: 1 as const,
      id: "approval-1",
      ownerId: command.ownerId,
      actionId: command.actionId,
      actionHash: command.actionHash,
      toolId: command.toolId,
      targetRefs: command.targetRefs,
      expectedRevisions: command.expectedRevisions,
      decision: "approved" as const,
      source: "user_confirmation" as const,
      permissionRef: null,
      risk: "R1" as const,
      fieldSet: Object.keys(command.input).sort(),
      dataCategories: actionDataCategoriesV1(command),
      policyVersion: command.authorization.policyVersion,
      presentedSummaryHash: "b".repeat(64),
      decidedAt: command.authorization.decidedAt,
      expiresAt: command.authorization.expiresAt,
    };
    const approval = agentApprovalV1Schema.parse(approvalBase);
    expect(hasCanonicalCommandIdentityV1(command)).toBe(true);
    expect(validateExactApprovalV1({
      approval,
      command,
      policyVersion: "a1.3-r1",
      now: "2026-12-01T12:00:00Z",
    })).toEqual({ allowed: true, code: "allowed" });
    expect(validateExactApprovalV1({
      approval: { ...approval, actionHash: "c".repeat(64) },
      command,
      policyVersion: "a1.3-r1",
      now: "2026-12-01T12:00:00Z",
    }).code).toBe("approval_mismatch");
    expect(validateExactApprovalV1({
      approval: { ...approval, ownerId: "another-owner" },
      command,
      policyVersion: "a1.3-r1",
      now: "2026-12-01T12:00:00Z",
    }).code).toBe("approval_mismatch");
    expect(validateExactApprovalV1({
      approval: { ...approval, expectedRevisions: [] },
      command,
      policyVersion: "a1.3-r1",
      now: "2026-12-01T12:00:00Z",
    }).code).toBe("approval_mismatch");
    expect(validateExactApprovalV1({
      approval: { ...approval, fieldSet: ["note"] },
      command,
      policyVersion: "a1.3-r1",
      now: "2026-12-01T12:00:00Z",
    }).code).toBe("approval_mismatch");
    expect(validateExactApprovalV1({
      approval: { ...approval, dataCategories: ["task_titles"] },
      command,
      policyVersion: "a1.3-r1",
      now: "2026-12-01T12:00:00Z",
    }).code).toBe("approval_mismatch");
    expect(validateExactApprovalV1({
      approval: { ...approval, decision: "revoked" },
      command,
      policyVersion: "a1.3-r1",
      now: "2026-12-01T10:30:00Z",
    }).code).toBe("approval_revoked");
    expect(validateExactApprovalV1({
      approval: { ...approval, expiresAt: "2026-12-01T12:00:00Z" },
      command,
      policyVersion: "a1.3-r1",
      now: "2026-12-01T12:00:00Z",
    }).code).toBe("approval_expired");
  });

  it("keeps audit events content-free", () => {
    const event = {
      schemaVersion: 1,
      eventId: "event-1",
      ownerId: "owner-1",
      runId: "run-1",
      actionId: null,
      toolId: null,
      event: "dispatch_denied",
      decisionCode: "agent_disabled",
      runState: "running",
      actionState: null,
      policyVersion: "policy-v1",
      occurredAt: "2026-12-01T10:00:00Z",
    };
    expect(agentAuditEventV1Schema.safeParse(event).success).toBe(true);
    expect(agentAuditEventV1Schema.safeParse({ ...event, prompt: "private text" }).success).toBe(false);
    expect(agentPermissionV1Schema.safeParse({
      ...permission(),
      status: "revoked",
      revokedAt: null,
    }).success).toBe(false);
    expect(agentPermissionV1Schema.safeParse({
      ...permission(),
      expiresAt: "2026-12-01T10:00:00Z",
    }).success).toBe(false);
    expect(agentPermissionV1Schema.safeParse({
      ...permission({ expiresAt: null }),
      status: "revoked",
      revokedAt: "2026-11-30T10:00:00Z",
    }).success).toBe(false);
    expect(actionExecutionResultV1Schema.safeParse({
      schemaVersion: 1,
      status: "outcome_unknown",
      actionId: "action-1",
      operationKey: "agent:v1:action-1",
      errorCode: "commit_uncertain",
    }).success).toBe(true);
  });
});
