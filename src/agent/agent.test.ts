import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import toolCatalogJson from "../../docs/agentic-ascent/tool-catalog.v1.json";
import toolCatalogSchemaJson from "../../docs/agentic-ascent/tool-catalog.v1.schema.json";
import {
  agentActionProposalV1Schema,
  agentDataCategoryV1Schema,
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
  createAuthoritativePresentationV1,
  validateCurrentPermissionV1,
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
  resolveRunOutcomeV1,
  stateAfterLeaseExpiryV1,
} from "@/agent/state";
import { agentAuditEventV1Schema } from "@/agent/telemetry";

type Catalog = {
  $id: string;
  sharingCategories: string[];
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

  it("keeps sharing-category JSON Schema and incomplete task proposals in parity with runtime Zod contracts", () => {
    const categories = [...agentDataCategoryV1Schema.options];
    const definitions = catalog.definitions as Record<string, unknown>;
    const schema = toolCatalogSchemaJson as { required: string[]; properties: Record<string, unknown>; definitions: Record<string, unknown> };
    expect(catalog.$id).toBe("https://ascent-study.invalid/schemas/agentic-ascent-tool-catalog-v1.json");
    expect(catalog.sharingCategories).toEqual(categories);
    expect(definitions.AgentDataCategoryV1).toEqual({ type: "string", enum: categories });
    expect(schema.required).toContain("sharingCategories");
    expect(schema.properties.sharingCategories).toMatchObject({ type: "array", uniqueItems: true, items: { $ref: "#/definitions/AgentDataCategoryV1" } });
    expect(schema.definitions.AgentDataCategoryV1).toEqual({ type: "string", enum: categories });

    expect(definitions.PersonalTaskCreateProposalInputV1).toMatchObject({ type: "object", required: [] });
    expect(definitions.TaskCreateInput).toMatchObject({ type: "object", required: ["title"] });
    expect(agentActionProposalV1Schema.safeParse({ actionType: "mutation.personal_task.create", fields: {},
      evidence: [{ field: "intent", quote: "Add a task" }], missingRequiredFields: ["title"] }).success).toBe(true);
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

  it("keeps unknown dispatches out of local identity-only reconciliation", () => {
    expect(canTransitionActionV1("outcome_unknown", "dispatching")).toBe(false);
    expect(canTransitionActionV1("outcome_unknown", "reconciled_committed")).toBe(true);
    expect(canTransitionActionV1("outcome_unknown", "reconciled_failed")).toBe(true);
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
    expect(operationKeyForActionV1("x".repeat(71))).toHaveLength(80);
    expect(() => operationKeyForActionV1("x".repeat(72))).toThrow();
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
        permissionGrantVersion: 1,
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
      policyVersion: "policy-v1",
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
      policyVersion: "policy-v1",
      grantVersion: 1,
    })).toEqual({ allowed: true, code: "allowed" });
    expect(evaluateManagedExecutionGrantV1({
      enabled: true,
      managedModeEnabled: true,
      ownerId: "other-owner",
      toolId: "mutation.personal_task.create",
      permission: permissionGrant,
      now: "2026-12-01T10:30:00Z",
      policyVersion: "policy-v1",
      grantVersion: 1,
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
    expect(evaluateA1_1DispatchV1({
      enabled: true,
      mutationExecutionEnabled: true,
      disableAll: true,
      disableMutations: false,
      command,
    })).toEqual({ allowed: false, code: "global_kill_switch" });
    expect(evaluateA1_1DispatchV1({
      enabled: true,
      mutationExecutionEnabled: true,
      disableAll: false,
      disableMutations: true,
      command,
    })).toEqual({ allowed: false, code: "mutation_kill_switch" });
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
        permissionGrantVersion: null,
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
      presentationId: "presentation-1",
      presentedSummaryHash: "b".repeat(64),
      permissionGrantVersion: command.authorization.permissionGrantVersion,
      decidedAt: command.authorization.decidedAt,
      expiresAt: command.authorization.expiresAt,
    };
    const presentation = createAuthoritativePresentationV1({
      presentationId: "presentation-1",
      command,
      summary: "Record a 35-minute biology focus session on 2026-12-01.",
      presentedAt: command.authorization.decidedAt,
      expiresAt: command.authorization.expiresAt,
    });
    approvalBase.presentedSummaryHash = presentation.summaryHash;
    const approval = agentApprovalV1Schema.parse(approvalBase);
    expect(hasCanonicalCommandIdentityV1(command)).toBe(true);
    expect(validateExactApprovalV1({
      approval,
      command,
      presentation,
      currentPermission: null,
      policyVersion: "a1.3-r1",
      now: "2026-12-01T12:00:00Z",
    })).toEqual({ allowed: true, code: "allowed" });
    expect(validateExactApprovalV1({
      approval: { ...approval, actionHash: "c".repeat(64) },
      command,
      presentation,
      currentPermission: null,
      policyVersion: "a1.3-r1",
      now: "2026-12-01T12:00:00Z",
    }).code).toBe("approval_mismatch");
    expect(validateExactApprovalV1({
      approval: { ...approval, ownerId: "another-owner" },
      command,
      presentation,
      currentPermission: null,
      policyVersion: "a1.3-r1",
      now: "2026-12-01T12:00:00Z",
    }).code).toBe("approval_mismatch");
    expect(validateExactApprovalV1({
      approval: { ...approval, expectedRevisions: [] },
      command,
      presentation,
      currentPermission: null,
      policyVersion: "a1.3-r1",
      now: "2026-12-01T12:00:00Z",
    }).code).toBe("approval_mismatch");
    expect(validateExactApprovalV1({
      approval: { ...approval, fieldSet: ["note"] },
      command,
      presentation,
      currentPermission: null,
      policyVersion: "a1.3-r1",
      now: "2026-12-01T12:00:00Z",
    }).code).toBe("approval_mismatch");
    expect(validateExactApprovalV1({
      approval: { ...approval, dataCategories: ["task_titles"] },
      command,
      presentation,
      currentPermission: null,
      policyVersion: "a1.3-r1",
      now: "2026-12-01T12:00:00Z",
    }).code).toBe("approval_mismatch");
    expect(validateExactApprovalV1({
      approval: { ...approval, decision: "revoked" },
      command,
      presentation,
      currentPermission: null,
      policyVersion: "a1.3-r1",
      now: "2026-12-01T10:30:00Z",
    }).code).toBe("approval_revoked");
    expect(validateExactApprovalV1({
      approval: { ...approval, expiresAt: "2026-12-01T12:00:00Z" },
      command,
      presentation,
      currentPermission: null,
      policyVersion: "a1.3-r1",
      now: "2026-12-01T12:00:00Z",
    }).code).toBe("approval_expired");
    expect(validateExactApprovalV1({ approval, command, presentation: null, currentPermission: null, policyVersion: "a1.3-r1", now: "2026-12-01T12:00:00Z" }).code)
      .toBe("approval_mismatch");
    expect(validateExactApprovalV1({ approval: { ...approval, presentedSummaryHash: "c".repeat(64) }, command, presentation, currentPermission: null, policyVersion: "a1.3-r1", now: "2026-12-01T12:00:00Z" }).code)
      .toBe("approval_mismatch");
  });

  it("rejects future, stale, revoked, expired and mismatched permission evidence", () => {
    const active = permission();
    const input = {
      enabled: true,
      managedModeEnabled: true,
      ownerId: "owner-1",
      toolId: "mutation.personal_task.create",
      permission: active,
      now: "2026-12-01T10:30:00Z",
      policyVersion: "policy-v1",
      grantVersion: 1,
    };
    expect(evaluateManagedExecutionGrantV1(input)).toEqual({ allowed: true, code: "allowed" });
    expect(evaluateManagedExecutionGrantV1({ ...input, now: "not-a-server-time" }).code).toBe("permission_time_invalid");
    expect(evaluateManagedExecutionGrantV1({ ...input, permission: permission({ grantedAt: "2026-12-01T11:00:00Z" }) }).code).toBe("permission_not_yet_valid");
    expect(evaluateManagedExecutionGrantV1({ ...input, permission: permission({ expiresAt: "2026-12-01T10:30:00Z" }) }).code).toBe("permission_expired");
    expect(evaluateManagedExecutionGrantV1({ ...input, permission: permission({ status: "revoked", revokedAt: "2026-12-01T10:20:00Z" }) }).code).toBe("permission_revoked");
    expect(evaluateManagedExecutionGrantV1({ ...input, permission: permission({ ownerId: "owner-2" }) }).code).toBe("permission_scope_mismatch");
    expect(evaluateManagedExecutionGrantV1({ ...input, permission: permission({ purpose: "provider_context" }) }).code).toBe("permission_scope_mismatch");
    expect(evaluateManagedExecutionGrantV1({ ...input, permission: permission({ providerScope: "remote" }) }).code).toBe("permission_scope_mismatch");
    expect(evaluateManagedExecutionGrantV1({ ...input, permission: permission({ policyVersion: "policy-old" }) }).code).toBe("stale_policy");
    expect(evaluateManagedExecutionGrantV1({ ...input, grantVersion: 2 }).code).toBe("stale_grant");
    expect(validateCurrentPermissionV1({ authorized: active, current: permission({ grantVersion: 2 }), expectedPolicyVersion: "policy-v1", now: input.now }).code).toBe("stale_grant");
    expect(validateCurrentPermissionV1({ authorized: active, current: permission({ status: "revoked", revokedAt: "2026-12-01T10:20:00Z" }), expectedPolicyVersion: "policy-v1", now: input.now }).code).toBe("permission_revoked");
  });

  it("fails closed when exact managed approval evidence has a stale, foreign, or wrongly scoped grant", () => {
    const ownerId = "owner-1";
    const actionId = "managed-action-1";
    const toolId = "mutation.personal_task.create" as const;
    const actionInput = { title: "Review the next chapter" } satisfies CanonicalJson;
    const identity = createActionIdentityV1({ actionId, ownerId, toolId, input: actionInput, targetRefs: [], expectedRevisions: [] });
    const command = validatedExecutionCommandV1Schema.parse({
      schemaVersion: 1, actionId, ownerId, ...identity, toolId, input: actionInput, targetRefs: [], expectedRevisions: [],
      authorization: {
        decisionId: "decision-managed", permissionRef: { entityType: "agent_permission", id: "permission-1" }, approvalRef: null,
        decisionSource: "managed_grant", policyVersion: "policy-v1", permissionGrantVersion: 1,
        decidedAt: "2026-12-01T10:00:00Z", expiresAt: "2026-12-01T12:00:00Z",
      },
      issuedAt: "2026-12-01T10:01:00Z",
    });
    const presentation = createAuthoritativePresentationV1({
      presentationId: "presentation-managed", command, summary: "Create the requested study task.",
      presentedAt: "2026-12-01T10:00:00Z", expiresAt: "2026-12-01T12:00:00Z",
    });
    const approval = agentApprovalV1Schema.parse({
      schemaVersion: 1, id: "approval-managed", ownerId, actionId, actionHash: command.actionHash, toolId,
      targetRefs: [], expectedRevisions: [], decision: "approved", source: "managed_grant",
      permissionRef: command.authorization.permissionRef, permissionGrantVersion: 1, risk: "R1",
      fieldSet: Object.keys(command.input).sort(), dataCategories: actionDataCategoriesV1(command), policyVersion: "policy-v1",
      presentationId: presentation.presentationId, presentedSummaryHash: presentation.summaryHash,
      decidedAt: "2026-12-01T10:00:00Z", expiresAt: "2026-12-01T12:00:00Z",
    });
    const base = { approval, command, presentation, policyVersion: "policy-v1", now: "2026-12-01T10:30:00Z" };
    expect(validateExactApprovalV1({ ...base, currentPermission: permission() })).toEqual({ allowed: true, code: "allowed" });
    expect(validateExactApprovalV1({ ...base, currentPermission: permission({ ownerId: "owner-2" }) }).code).toBe("permission_scope_mismatch");
    expect(validateExactApprovalV1({ ...base, currentPermission: permission({ scope: "mutation.tests.log" }) }).code).toBe("permission_scope_mismatch");
    expect(validateExactApprovalV1({ ...base, currentPermission: permission({ grantVersion: 2 }) }).code).toBe("stale_grant");
    expect(validateExactApprovalV1({ ...base, currentPermission: permission({ grantedAt: "2026-12-01T11:00:00Z" }) }).code).toBe("permission_not_yet_valid");
  });

  it("enforces 1 to 1,000 question arithmetic in server commands", () => {
    const source = corpus.find((testCase) => testCase.id === "en-test-explicit-breakdown-managed")!
      .evaluation.gold.executionExample!.validatedCommand;
    const command = validatedExecutionCommandV1Schema.parse(source);
    expect(validatedExecutionCommandV1Schema.safeParse({ ...command, input: { ...command.input, correct: 0, wrong: 0, blank: 0 } }).success).toBe(false);
    expect(validatedExecutionCommandV1Schema.safeParse({ ...command, input: { ...command.input, correct: 1000, wrong: 1, blank: 0 } }).success).toBe(false);
    expect(validatedExecutionCommandV1Schema.safeParse({ ...command, input: { ...command.input, correct: 999, wrong: 1, blank: 0 } }).success).toBe(true);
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

