import { and, desc, eq, lte, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { chapterState, focusSessions, personalTasks, users } from "@/db/schema";
import { gameDay } from "@/lib/time";
import { agentDataCategoryV1Schema, utcDateTimeV1Schema, type AgentDataCategoryV1 } from "@/agent/contracts/v1";
import { permittedContextCategoriesV1, evaluateIntakeProviderConsentV1, type ProviderCallPolicyV1, type ProviderConsentSnapshotV1 } from "@/agent/intake/consent.v1";

const contextSourceRefV1Schema = z.object({
  entityType: z.enum(["game_day", "focus_session", "personal_task", "course", "subject", "test_source"]),
  id: z.string().min(1).max(80),
  revision: z.string().max(100).nullable(),
}).strict();

const contextFieldValues = [
  "game_day", "timezone", "rollover_hour", "recorded_focus_minutes", "review_queue_count", "open_task_count",
  "personal_task_title",
] as const;

export const agentProviderContextFactV1Schema = z.object({
  field: z.enum(contextFieldValues),
  value: z.union([z.string().max(200), z.number().finite(), z.boolean()]),
  sourceRef: contextSourceRefV1Schema,
  observedAt: utcDateTimeV1Schema,
  provenance: z.enum(["domain_verified", "deterministic_derivation"]),
  dataCategory: agentDataCategoryV1Schema,
  uncertainty: z.enum(["none", "truncated", "stale", "multiple_candidates"]).default("none"),
}).strict();

export type AgentProviderContextFactV1 = z.infer<typeof agentProviderContextFactV1Schema>;

const fieldCategory: Record<AgentProviderContextFactV1["field"], AgentDataCategoryV1> = {
  game_day: "aggregates",
  timezone: "aggregates",
  rollover_hour: "aggregates",
  recorded_focus_minutes: "study_aggregates",
  review_queue_count: "study_aggregates",
  open_task_count: "aggregates",
  personal_task_title: "task_titles",
};

const contextCategories = new Set<AgentDataCategoryV1>(["aggregates", "study_aggregates", "course_refs", "task_titles"]);

export const agentProviderContextV1Schema = z.object({
  schemaVersion: z.literal(1),
  purpose: z.literal("agent_intake_planning"),
  facts: z.array(agentProviderContextFactV1Schema).max(40),
}).strict();

export type AgentProviderContextV1 = z.infer<typeof agentProviderContextV1Schema>;

export interface AgentProviderContextSourceV1 {
  load(input: { ownerId: string; categories: readonly AgentDataCategoryV1[]; now: string; signal: AbortSignal }): Promise<AgentProviderContextFactV1[]>;
}

function abortIfNeeded(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException("Intake cancelled", "AbortError");
}

function sourceRef(entityType: AgentProviderContextFactV1["sourceRef"]["entityType"], id: string, revision: string | null) {
  return { entityType, id, revision };
}

function fact(input: Omit<AgentProviderContextFactV1, "uncertainty">): AgentProviderContextFactV1 {
  return agentProviderContextFactV1Schema.parse({ ...input, uncertainty: "none" });
}

/**
 * Constructs a field-allowlisted context from read-only SELECTs. It never invokes a page handler,
 * rollover, reward settlement, initialization, recommendation, raw source, reflection or sleep read.
 */
export function createPostgresAgentProviderContextSourceV1(input: { db: Db }): AgentProviderContextSourceV1 {
  return {
    async load(request) {
      const allowed = new Set(request.categories.filter((category) => contextCategories.has(category)));
      if (allowed.size === 0) return [];
      const facts: AgentProviderContextFactV1[] = [];
      abortIfNeeded(request.signal);

      if (allowed.has("aggregates") || allowed.has("study_aggregates")) {
        const owner = (await input.db.select({ timezone: users.timezone, rolloverHour: users.rolloverHour })
          .from(users).where(eq(users.id, request.ownerId)).limit(1))[0];
        if (owner) {
          const today = gameDay(new Date(request.now), owner.timezone, owner.rolloverHour);
          if (allowed.has("aggregates")) {
            const base = { sourceRef: sourceRef("game_day", today, null), observedAt: request.now, provenance: "deterministic_derivation" as const, dataCategory: "aggregates" as const };
            facts.push(fact({ ...base, field: "game_day", value: today }));
            facts.push(fact({ ...base, field: "timezone", value: owner.timezone }));
            facts.push(fact({ ...base, field: "rollover_hour", value: owner.rolloverHour }));
            const taskCount = await input.db.select({ count: sql<number>`count(*)::int` }).from(personalTasks)
              .where(and(eq(personalTasks.userId, request.ownerId), eq(personalTasks.status, "open")));
            abortIfNeeded(request.signal);
            facts.push(fact({ ...base, field: "open_task_count", value: taskCount[0]?.count ?? 0 }));
          }

          if (allowed.has("study_aggregates")) {
            const [focus, reviews] = await Promise.all([
              input.db.select({ minutes: sql<number>`coalesce(sum(${focusSessions.minutes}), 0)::int` }).from(focusSessions)
                .where(and(eq(focusSessions.userId, request.ownerId), eq(focusSessions.gameDay, today), eq(focusSessions.status, "ended"))),
              input.db.select({ count: sql<number>`count(*)::int` }).from(chapterState)
                .where(and(eq(chapterState.userId, request.ownerId), lte(chapterState.dueReviewAt, today), sql`${chapterState.dueReviewAt} IS NOT NULL`)),
            ]);
            abortIfNeeded(request.signal);
            const studyBase = { sourceRef: sourceRef("game_day", today, null), observedAt: request.now, provenance: "domain_verified" as const, dataCategory: "study_aggregates" as const };
            facts.push(fact({ ...studyBase, field: "recorded_focus_minutes", value: focus[0]?.minutes ?? 0 }));
            facts.push(fact({ ...studyBase, field: "review_queue_count", value: reviews[0]?.count ?? 0 }));
          }
        }
      }

      if (allowed.has("task_titles")) {
        const tasks = await input.db.select({ id: personalTasks.id, title: personalTasks.title, updatedAt: personalTasks.updatedAt })
          .from(personalTasks).where(and(eq(personalTasks.userId, request.ownerId), eq(personalTasks.status, "open")))
          .orderBy(desc(personalTasks.createdAt)).limit(5);
        abortIfNeeded(request.signal);
        for (const task of tasks) facts.push(fact({ field: "personal_task_title", value: task.title,
          sourceRef: sourceRef("personal_task", task.id, task.updatedAt), observedAt: request.now,
          provenance: "domain_verified", dataCategory: "task_titles" }));
      }

      return facts;
    },
  };
}

/** Enforces the same category allowlist before serialization and immediately before the provider call. */
export function buildAgentProviderContextV1(input: {
  ownerId: string;
  now: string;
  consent: ProviderConsentSnapshotV1;
  providerPolicy: ProviderCallPolicyV1;
  facts: readonly AgentProviderContextFactV1[];
}): AgentProviderContextV1 {
  const categories = permittedContextCategoriesV1({ ownerId: input.ownerId, now: input.now, snapshot: input.consent, providerPolicy: input.providerPolicy });
  const allowed = new Set(categories);
  const facts = input.facts.map((value) => agentProviderContextFactV1Schema.parse(value)).filter((value) => {
    return allowed.has(value.dataCategory) && fieldCategory[value.field] === value.dataCategory;
  });
  return agentProviderContextV1Schema.parse({ schemaVersion: 1, purpose: "agent_intake_planning", facts });
}

export function currentMessageSharingAllowedV1(input: {
  ownerId: string;
  now: string;
  snapshot: ProviderConsentSnapshotV1;
  providerPolicy: ProviderCallPolicyV1;
}): boolean {
  return evaluateIntakeProviderConsentV1({ ...input, requiredCategories: [] }).allowed;
}

export function validateContextCategoriesV1(categories: readonly AgentDataCategoryV1[]): AgentDataCategoryV1[] {
  return [...new Set(categories.map((category) => agentDataCategoryV1Schema.parse(category)))].filter((category) => contextCategories.has(category));
}

export function contextSourceRefSchemaV1() {
  return contextSourceRefV1Schema;
}
