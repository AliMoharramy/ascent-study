import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { agentPermissions } from "@/db/schema";
import { agentDataCategoryV1Schema, agentPermissionV1Schema, type AgentDataCategoryV1, type AgentPermissionV1 } from "@/agent/contracts/v1";
import { evaluateProviderSharingV1, type PolicyDecisionV1 } from "@/agent/policy";

export const agentIntakePurposeV1 = "agent_intake_planning" as const;
export const providerContextCategoriesV1 = ["aggregates", "study_aggregates", "course_refs", "task_titles"] as const satisfies readonly AgentDataCategoryV1[];

export interface ProviderConsentSnapshotV1 {
  currentMessagePermission: AgentPermissionV1 | null;
  categoryPermissions: Partial<Record<AgentDataCategoryV1, AgentPermissionV1>>;
}

export interface ProviderConsentReaderV1 {
  read(input: { ownerId: string; provider: string; purpose: string; now: string; categories: readonly AgentDataCategoryV1[] }): Promise<ProviderConsentSnapshotV1>;
}

export interface ProviderCallPolicyV1 {
  enabled: boolean;
  providerCallsEnabled: boolean;
  disableAll: boolean;
  provider: string;
  model: string;
  purpose: string;
  policyVersion: string;
}

/** Supplies the current server-owned provider policy for each admission boundary read. */
export interface ProviderCallPolicyReaderV1 {
  read(): Promise<ProviderCallPolicyV1>;
}

function parsePermission(row: typeof agentPermissions.$inferSelect, ownerId: string): AgentPermissionV1 | null {
  return agentPermissionV1Schema.nullable().parse({
    schemaVersion: 1,
    id: row.id,
    ownerId,
    permissionKind: row.permissionKind,
    scope: row.scope,
    purpose: row.purpose,
    providerScope: row.providerScope,
    status: row.status,
    grantVersion: row.grantVersion,
    policyVersion: row.policyVersion,
    grantedAt: row.grantedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
  });
}

/** Reads only Agent sharing grants for this owner/provider/purpose; it never loads domain context. */
export function createPostgresProviderConsentReaderV1(db: Db): ProviderConsentReaderV1 {
  return {
    async read(input) {
      const categories = [...new Set(input.categories.map((value) => agentDataCategoryV1Schema.parse(value)))];
      const scopes = ["agent_conversation", ...categories];
      const rows = await db.select().from(agentPermissions).where(and(
        eq(agentPermissions.userId, input.ownerId),
        eq(agentPermissions.permissionKind, "data_sharing"),
        eq(agentPermissions.purpose, input.purpose),
        eq(agentPermissions.providerScope, input.provider),
        inArray(agentPermissions.scope, scopes),
        eq(agentPermissions.status, "granted"),
      ));
      let currentMessagePermission: AgentPermissionV1 | null = null;
      const categoryPermissions: Partial<Record<AgentDataCategoryV1, AgentPermissionV1>> = {};
      for (const row of rows) {
        if (row.revokedAt !== null || (row.expiresAt !== null && Date.parse(row.expiresAt) <= Date.parse(input.now))) continue;
        const permission = parsePermission(row, input.ownerId);
        if (!permission) continue;
        if (row.scope === "agent_conversation") currentMessagePermission = permission;
        else {
          const category = agentDataCategoryV1Schema.safeParse(row.scope);
          if (category.success && categories.includes(category.data)) categoryPermissions[category.data] = permission;
        }
      }
      return { currentMessagePermission, categoryPermissions };
    },
  };
}

export function evaluateIntakeProviderConsentV1(input: {
  ownerId: string;
  now: string;
  snapshot: ProviderConsentSnapshotV1;
  providerPolicy: ProviderCallPolicyV1;
  requiredCategories: readonly AgentDataCategoryV1[];
}): PolicyDecisionV1 {
  return evaluateProviderSharingV1({
    enabled: input.providerPolicy.enabled,
    providerCallsEnabled: input.providerPolicy.providerCallsEnabled,
    disableAll: input.providerPolicy.disableAll,
    ownerId: input.ownerId,
    provider: input.providerPolicy.provider,
    purpose: input.providerPolicy.purpose,
    currentMessagePermission: input.snapshot.currentMessagePermission,
    categoryPermissions: input.snapshot.categoryPermissions,
    requiredCategories: input.requiredCategories,
    now: input.now,
    policyVersion: input.providerPolicy.policyVersion,
  });
}

export function permittedContextCategoriesV1(input: {
  ownerId: string;
  now: string;
  snapshot: ProviderConsentSnapshotV1;
  providerPolicy: ProviderCallPolicyV1;
}): AgentDataCategoryV1[] {
  return providerContextCategoriesV1.filter((category) => evaluateIntakeProviderConsentV1({
    ...input,
    requiredCategories: [category],
  }).allowed);
}

export const permittedProviderContextCategorySchemaV1 = z.array(agentDataCategoryV1Schema).max(4);
