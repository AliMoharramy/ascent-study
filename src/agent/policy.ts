import { z } from "zod";
import {
  agentPlanV1Schema,
  agentApprovalV1Schema,
  agentPermissionV1Schema,
  authoritativeActionPresentationV1Schema,
  utcDateTimeV1Schema,
  actionToolIdV1Schema,
  type AgentApprovalV1,
  type AgentPermissionV1,
  type AuthoritativeActionPresentationV1,
  type AgentPlanV1,
  type AgentDataCategoryV1,
  type ValidatedExecutionCommandV1,
} from "@/agent/contracts/v1";
import { canonicalJsonV1, canonicalPayloadHashV1, hasCanonicalCommandIdentityV1 } from "@/agent/identity";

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
  | "permission_not_yet_valid"
  | "permission_scope_mismatch"
  | "permission_time_invalid"
  | "stale_policy"
  | "stale_grant"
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
    policyVersion: string;
    grantVersion?: number;
  },
): PolicyDecisionV1 {
  if (!permission) return { allowed: false, code: "permission_missing" };
  const parsed = agentPermissionV1Schema.safeParse(permission);
  if (!parsed.success) return { allowed: false, code: "permission_missing" };
  if (!utcDateTimeV1Schema.safeParse(expected.now).success || !Number.isFinite(Date.parse(expected.now))) {
    return { allowed: false, code: "permission_time_invalid" };
  }
  if (parsed.data.ownerId !== expected.ownerId) return { allowed: false, code: "permission_scope_mismatch" };
  const now = Date.parse(expected.now);
  if (Date.parse(parsed.data.grantedAt) > now) return { allowed: false, code: "permission_not_yet_valid" };
  if (parsed.data.status !== "granted" || parsed.data.revokedAt !== null) {
    return { allowed: false, code: "permission_revoked" };
  }
  if (parsed.data.expiresAt !== null && Date.parse(parsed.data.expiresAt) <= now) {
    return { allowed: false, code: "permission_expired" };
  }
  if (parsed.data.policyVersion !== expected.policyVersion) return { allowed: false, code: "stale_policy" };
  if (expected.grantVersion !== undefined && parsed.data.grantVersion !== expected.grantVersion) return { allowed: false, code: "stale_grant" };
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
  policyVersion: string;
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
    policyVersion: input.policyVersion,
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
      policyVersion: input.policyVersion,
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
  policyVersion: string;
  grantVersion?: number;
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
    policyVersion: input.policyVersion,
    grantVersion: input.grantVersion,
  });
}

/** Compare the evidence captured when an action was authorized with the permission row currently stored by the server. */
export function validateCurrentPermissionV1(input: {
  authorized: AgentPermissionV1;
  current: AgentPermissionV1 | null;
  expectedPolicyVersion: string;
  now: string;
}): PolicyDecisionV1 {
  const authorized = agentPermissionV1Schema.safeParse(input.authorized);
  const current = agentPermissionV1Schema.safeParse(input.current);
  if (!authorized.success || !current.success) return { allowed: false, code: "permission_missing" };
  const a = authorized.data;
  const c = current.data;
  if (!utcDateTimeV1Schema.safeParse(input.now).success || !Number.isFinite(Date.parse(input.now))) {
    return { allowed: false, code: "permission_time_invalid" };
  }
  if (a.id !== c.id || a.ownerId !== c.ownerId || a.permissionKind !== c.permissionKind || a.scope !== c.scope || a.purpose !== c.purpose || a.providerScope !== c.providerScope) {
    return { allowed: false, code: "permission_scope_mismatch" };
  }
  if (a.grantVersion !== c.grantVersion) return { allowed: false, code: "stale_grant" };
  if (a.policyVersion !== c.policyVersion || c.policyVersion !== input.expectedPolicyVersion) return { allowed: false, code: "stale_policy" };
  if (a.status !== c.status || a.grantedAt !== c.grantedAt || a.expiresAt !== c.expiresAt || a.revokedAt !== c.revokedAt) {
    return { allowed: false, code: c.status === "revoked" ? "permission_revoked" : "stale_grant" };
  }
  return permissionDecision(c, {
    ownerId: c.ownerId,
    kind: c.permissionKind,
    scope: c.scope,
    purpose: c.purpose,
    providerScope: c.providerScope,
    now: input.now,
    policyVersion: input.expectedPolicyVersion,
    grantVersion: a.grantVersion,
  });
}

/** The server creates this exact projection, persists it, and returns it for rendering; approval accepts only its ID. */
export function createAuthoritativePresentationV1(input: {
  presentationId: string;
  command: ValidatedExecutionCommandV1;
  summary: string;
  presentedAt: string;
  expiresAt: string;
}): AuthoritativeActionPresentationV1 {
  const command = input.command;
  const risk = staticActionRiskV1(command.toolId);
  if (!risk || !hasCanonicalCommandIdentityV1(command)) throw new Error("Cannot present an invalid action command");
  const fieldSet = Object.keys(command.input).sort();
  const dataCategories = actionDataCategoriesV1(command);
  const permissionRef = command.authorization.permissionRef;
  const permissionGrantVersion = command.authorization.permissionGrantVersion;
  const bound = {
    schemaVersion: 1 as const,
    presentationId: input.presentationId,
    ownerId: command.ownerId,
    actionId: command.actionId,
    actionHash: command.actionHash,
    toolId: command.toolId,
    targetRefs: command.targetRefs,
    expectedRevisions: command.expectedRevisions,
    risk: risk.risk,
    fieldSet,
    dataCategories,
    policyVersion: command.authorization.policyVersion,
    permissionRef,
    permissionGrantVersion,
    summary: input.summary,
    presentedAt: input.presentedAt,
    expiresAt: input.expiresAt,
  };
  return authoritativeActionPresentationV1Schema.parse({
    ...bound,
    summaryHash: canonicalPayloadHashV1(bound),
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
  presentation: AuthoritativeActionPresentationV1 | null;
  currentPermission: AgentPermissionV1 | null;
  policyVersion: string;
  now: string;
}): PolicyDecisionV1 {
  if (!input.approval) return { allowed: false, code: "approval_missing" };
  const parsed = agentApprovalV1Schema.safeParse(input.approval);
  if (!parsed.success) return { allowed: false, code: "approval_mismatch" };
  const approval = parsed.data;
  const presentationParsed = authoritativeActionPresentationV1Schema.safeParse(input.presentation);
  if (!presentationParsed.success) return { allowed: false, code: "approval_mismatch" };
  const presentation = presentationParsed.data;
  if (approval.decision === "revoked") return { allowed: false, code: "approval_revoked" };
  if (approval.decision !== "approved") return { allowed: false, code: "approval_mismatch" };
  if (!utcDateTimeV1Schema.safeParse(input.now).success || !Number.isFinite(Date.parse(input.now))) return { allowed: false, code: "permission_time_invalid" };
  const now = Date.parse(input.now);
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
  const currentPermission = input.currentPermission ? agentPermissionV1Schema.safeParse(input.currentPermission) : null;
  if (authorization.permissionRef === null && authorization.permissionGrantVersion !== null) return { allowed: false, code: "approval_mismatch" };
  if (authorization.decisionSource === "managed_grant" && authorization.permissionRef === null) return { allowed: false, code: "permission_missing" };
  if (authorization.permissionRef !== null) {
    if (!currentPermission?.success || currentPermission.data.id !== authorization.permissionRef.id) return { allowed: false, code: "permission_missing" };
    if (currentPermission.data.ownerId !== input.command.ownerId) return { allowed: false, code: "permission_scope_mismatch" };
    if (currentPermission.data.grantVersion !== authorization.permissionGrantVersion || currentPermission.data.grantVersion !== approval.permissionGrantVersion) return { allowed: false, code: "stale_grant" };
    if (currentPermission.data.policyVersion !== input.policyVersion) return { allowed: false, code: "stale_policy" };
    if (
      !risk || currentPermission.data.permissionKind !== "execution" || currentPermission.data.scope !== risk.requiredGrantScope ||
      currentPermission.data.purpose !== "execute_action" || currentPermission.data.providerScope !== "local"
    ) return { allowed: false, code: "permission_scope_mismatch" };
    const permissionDecisionResult = validateCurrentPermissionV1({
      authorized: currentPermission.data,
      current: currentPermission.data,
      expectedPolicyVersion: input.policyVersion,
      now: input.now,
    });
    if (!permissionDecisionResult.allowed) return permissionDecisionResult;
    if (authorization.permissionGrantVersion !== currentPermission.data.grantVersion) return { allowed: false, code: "stale_grant" };
  }

  const presentationExact =
    presentation.presentationId === approval.presentationId &&
    presentation.ownerId === input.command.ownerId &&
    presentation.actionId === input.command.actionId &&
    presentation.actionHash === input.command.actionHash &&
    presentation.toolId === input.command.toolId &&
    presentation.summaryHash === approval.presentedSummaryHash &&
    presentation.policyVersion === input.policyVersion &&
    presentation.expiresAt === approval.expiresAt &&
    canonicalJsonV1(presentation.targetRefs) === canonicalJsonV1(input.command.targetRefs) &&
    canonicalJsonV1(presentation.expectedRevisions) === canonicalJsonV1(input.command.expectedRevisions) &&
    canonicalJsonV1(presentation.fieldSet) === canonicalJsonV1(fields) &&
    canonicalJsonV1(presentation.dataCategories) === canonicalJsonV1(categories) &&
    presentation.permissionRef?.id === authorization.permissionRef?.id &&
    presentation.permissionGrantVersion === authorization.permissionGrantVersion;

  const exactMatch = presentationExact &&
    approval.ownerId === input.command.ownerId &&
    approval.actionId === input.command.actionId &&
    approval.actionHash === input.command.actionHash &&
    approval.presentationId === presentation.presentationId &&
    approval.presentedSummaryHash === presentation.summaryHash &&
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
    approval.permissionGrantVersion === input.command.authorization.permissionGrantVersion &&
    canonicalJsonV1(approval.targetRefs) === canonicalJsonV1(input.command.targetRefs) &&
    canonicalJsonV1(approval.expectedRevisions) === canonicalJsonV1(input.command.expectedRevisions);
  return exactMatch ? { allowed: true, code: "allowed" } : { allowed: false, code: "approval_mismatch" };
}
