import { z } from "zod";
import {
  agentPlanV1Schema,
  agentApprovalV1Schema,
  agentPermissionV1Schema,
  actionToolIdV1Schema,
  type AgentApprovalV1,
  type AgentPermissionV1,
  type AgentPlanV1,
  type AgentDataCategoryV1,
  type ValidatedExecutionCommandV1,
} from "@/agent/contracts/v1";
import { canonicalJsonV1, hasCanonicalCommandIdentityV1 } from "@/agent/identity";

export const agentFeatureDefaultsV1 = {
  enabled: false,
  providerCallsEnabled: false,
  managedModeEnabled: false,
  mutationExecutionEnabled: false,
} as const;

export const agentKillSwitchDefaultsV1 = {
  disableAll: false,
  disableMutations: false,
} as const;

export type AgentPermissionPurposeV1 = "provider_context" | "execute_action";

export type StaticActionRiskV1 = {
  toolId: z.infer<typeof actionToolIdV1Schema>;
  risk: "R1";
  requiredGrantScope: string;
};

/** Evidence quotes remain untrusted until the server confirms exact source substrings. */
export function verifyPlanEvidenceV1(plan: AgentPlanV1, currentMessage: string): {
  valid: boolean;
  invalidQuoteCount: number;
} {
  const parsed = agentPlanV1Schema.safeParse(plan);
  if (!parsed.success) return { valid: false, invalidQuoteCount: 1 };
  const quotes = [
    ...parsed.data.facts.map((fact) => fact.evidenceQuote),
    ...parsed.data.actionProposals.flatMap((action) => action.evidence.map((evidence) => evidence.quote)),
  ];
  const invalidQuoteCount = quotes.filter((quote) => !currentMessage.includes(quote)).length;
  return { valid: invalidQuoteCount === 0, invalidQuoteCount };
}

const staticActionRiskByTool: Record<z.infer<typeof actionToolIdV1Schema>, StaticActionRiskV1> = {
  "mutation.focus.manual_log": {
    toolId: "mutation.focus.manual_log",
    risk: "R1",
    requiredGrantScope: "mutation.focus.manual_log",
  },
  "mutation.tests.log": {
    toolId: "mutation.tests.log",
    risk: "R1",
    requiredGrantScope: "mutation.tests.log",
  },
  "mutation.personal_task.create": {
    toolId: "mutation.personal_task.create",
    risk: "R1",
    requiredGrantScope: "mutation.personal_task.create",
  },
};

export function staticActionRiskV1(toolId: string): StaticActionRiskV1 | null {
  const parsed = actionToolIdV1Schema.safeParse(toolId);
  return parsed.success ? staticActionRiskByTool[parsed.data] : null;
}

/** Categories are derived by the server from the action type and validated fields. */
export function actionDataCategoriesV1(command: ValidatedExecutionCommandV1): AgentDataCategoryV1[] {
  const categories: AgentDataCategoryV1[] = command.toolId === "mutation.personal_task.create"
    ? ["task_titles"]
    : ["aggregates"];
  if ("note" in command.input && command.input.note?.trim()) categories.push("private_study_notes");
  return categories.sort();
}

export type PolicyDecisionCodeV1 =
  | "allowed"
  | "agent_disabled"
  | "global_kill_switch"
  | "provider_disabled"
  | "mutation_disabled"
  | "mutation_kill_switch"
  | "current_message_consent_required"
  | "account_data_consent_required"
  | "permission_missing"
  | "permission_revoked"
  | "permission_expired"
  | "permission_scope_mismatch"
  | "advisor_only"
  | "unsupported_action"
  | "action_not_available_in_a1_1"
  | "approval_missing"
  | "approval_mismatch"
  | "approval_expired"
  | "approval_revoked";

export interface PolicyDecisionV1 {
  allowed: boolean;
  code: PolicyDecisionCodeV1;
}

function permissionDecision(
  permission: AgentPermissionV1 | null | undefined,
  expected: {
    ownerId: string;
    kind: "execution" | "data_sharing";
    scope: string;
    purpose: string;
    providerScope: string;
    now: string;
  },
): PolicyDecisionV1 {
  if (!permission) return { allowed: false, code: "permission_missing" };
  const parsed = agentPermissionV1Schema.safeParse(permission);
  if (!parsed.success) return { allowed: false, code: "permission_missing" };
  if (parsed.data.ownerId !== expected.ownerId) return { allowed: false, code: "permission_scope_mismatch" };
  if (parsed.data.status !== "granted" || parsed.data.revokedAt !== null) {
    return { allowed: false, code: "permission_revoked" };
  }
  if (parsed.data.expiresAt !== null && Date.parse(parsed.data.expiresAt) <= Date.parse(expected.now)) {
    return { allowed: false, code: "permission_expired" };
  }
  if (
    parsed.data.permissionKind !== expected.kind ||
    parsed.data.scope !== expected.scope ||
    parsed.data.purpose !== expected.purpose ||
    parsed.data.providerScope !== expected.providerScope
  ) {
    return { allowed: false, code: "permission_scope_mismatch" };
  }
  return { allowed: true, code: "allowed" };
}

export function evaluateProviderSharingV1(input: {
  enabled: boolean;
  providerCallsEnabled: boolean;
  disableAll: boolean;
  ownerId: string;
  provider: string;
  purpose: string;
  currentMessagePermission: AgentPermissionV1 | null;
  categoryPermissions: Partial<Record<AgentDataCategoryV1, AgentPermissionV1>>;
  requiredCategories: readonly AgentDataCategoryV1[];
  now: string;
}): PolicyDecisionV1 {
  if (input.disableAll) return { allowed: false, code: "global_kill_switch" };
  if (!input.enabled) return { allowed: false, code: "agent_disabled" };
  if (!input.providerCallsEnabled) return { allowed: false, code: "provider_disabled" };

  const messageDecision = permissionDecision(input.currentMessagePermission, {
    ownerId: input.ownerId,
    kind: "data_sharing",
    scope: "agent_conversation",
    purpose: input.purpose,
    providerScope: input.provider,
    now: input.now,
  });
  if (!messageDecision.allowed) {
    return { allowed: false, code: messageDecision.code === "permission_missing" ? "current_message_consent_required" : messageDecision.code };
  }

  for (const category of input.requiredCategories) {
    if (category === "agent_conversation") continue;
    const decision = permissionDecision(input.categoryPermissions[category], {
      ownerId: input.ownerId,
      kind: "data_sharing",
      scope: category,
      purpose: input.purpose,
      providerScope: input.provider,
      now: input.now,
    });
    if (!decision.allowed) {
      return {
        allowed: false,
        code: decision.code === "permission_missing" ? "account_data_consent_required" : decision.code,
      };
    }
  }
  return { allowed: true, code: "allowed" };
}

export function evaluateManagedExecutionGrantV1(input: {
  enabled: boolean;
  managedModeEnabled: boolean;
  ownerId: string;
  toolId: string;
  permission: AgentPermissionV1 | null;
  now: string;
}): PolicyDecisionV1 {
  const risk = staticActionRiskV1(input.toolId);
  if (!risk) return { allowed: false, code: "unsupported_action" };
  if (!input.enabled) return { allowed: false, code: "agent_disabled" };
  if (!input.managedModeEnabled) return { allowed: false, code: "advisor_only" };
  return permissionDecision(input.permission, {
    ownerId: input.ownerId,
    kind: "execution",
    scope: risk.requiredGrantScope,
    purpose: "execute_action",
    providerScope: "local",
    now: input.now,
  });
}

export function evaluateA1_1DispatchV1(input: {
  enabled: boolean;
  mutationExecutionEnabled: boolean;
  disableAll: boolean;
  disableMutations: boolean;
  command: ValidatedExecutionCommandV1;
}): PolicyDecisionV1 {
  if (input.disableAll) return { allowed: false, code: "global_kill_switch" };
  if (!input.enabled) return { allowed: false, code: "agent_disabled" };
  if (input.disableMutations) return { allowed: false, code: "mutation_kill_switch" };
  if (!input.mutationExecutionEnabled) return { allowed: false, code: "mutation_disabled" };
  if (!staticActionRiskV1(input.command.toolId)) return { allowed: false, code: "unsupported_action" };
  return { allowed: false, code: "action_not_available_in_a1_1" };
}

export function validateExactApprovalV1(input: {
  approval: AgentApprovalV1 | null;
  command: ValidatedExecutionCommandV1;
  policyVersion: string;
  now: string;
}): PolicyDecisionV1 {
  if (!input.approval) return { allowed: false, code: "approval_missing" };
  const parsed = agentApprovalV1Schema.safeParse(input.approval);
  if (!parsed.success) return { allowed: false, code: "approval_mismatch" };
  const approval = parsed.data;
  if (approval.decision === "revoked") return { allowed: false, code: "approval_revoked" };
  if (approval.decision !== "approved") return { allowed: false, code: "approval_mismatch" };
  const now = Date.parse(input.now);
  if (!Number.isFinite(now)) return { allowed: false, code: "approval_mismatch" };
  if (Date.parse(approval.expiresAt) <= now || Date.parse(input.command.authorization.expiresAt) <= now) {
    return { allowed: false, code: "approval_expired" };
  }
  if (Date.parse(approval.decidedAt) > now || Date.parse(input.command.authorization.decidedAt) > now) {
    return { allowed: false, code: "approval_mismatch" };
  }
  if (!hasCanonicalCommandIdentityV1(input.command)) return { allowed: false, code: "approval_mismatch" };

  const authorization = input.command.authorization;
  const sourceMatches = approval.source === authorization.decisionSource;
  const referenceMatches = authorization.decisionSource === "user_confirmation"
    ? authorization.approvalRef.id === approval.id
    : authorization.approvalRef === null;
  const fields = Object.keys(input.command.input).sort();
  const categories = actionDataCategoriesV1(input.command);
  const risk = staticActionRiskV1(input.command.toolId);

  const exactMatch =
    approval.ownerId === input.command.ownerId &&
    approval.actionId === input.command.actionId &&
    approval.actionHash === input.command.actionHash &&
    approval.toolId === input.command.toolId &&
    approval.risk === risk?.risk &&
    canonicalJsonV1(approval.fieldSet) === canonicalJsonV1(fields) &&
    canonicalJsonV1(approval.dataCategories) === canonicalJsonV1(categories) &&
    sourceMatches &&
    referenceMatches &&
    canonicalJsonV1(approval.permissionRef) === canonicalJsonV1(authorization.permissionRef) &&
    approval.decidedAt === authorization.decidedAt &&
    approval.expiresAt === authorization.expiresAt &&
    approval.policyVersion === input.policyVersion &&
    approval.policyVersion === input.command.authorization.policyVersion &&
    canonicalJsonV1(approval.targetRefs) === canonicalJsonV1(input.command.targetRefs) &&
    canonicalJsonV1(approval.expectedRevisions) === canonicalJsonV1(input.command.expectedRevisions);
  return exactMatch ? { allowed: true, code: "allowed" } : { allowed: false, code: "approval_mismatch" };
}
