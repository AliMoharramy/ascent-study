import { z } from "zod";

const boundedId = z.string().min(1).max(80);
const digest = z.string().regex(/^[0-9a-f]{64}$/);

function isCalendarDate(value: string): boolean {
  const parsed = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export const gameDayV1Schema = z
  .string()
  .regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
  .refine(isCalendarDate, "Expected a real calendar date");

export const localDateV1Schema = gameDayV1Schema;

export const localTimeV1Schema = z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/);

export const utcDateTimeV1Schema = z
  .string()
  .regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,9})?Z$/)
  .refine((value) => isCalendarDate(value.slice(0, 10)), "Expected a real UTC calendar date");

export const actionToolIdV1Schema = z.enum([
  "mutation.focus.manual_log",
  "mutation.tests.log",
  "mutation.personal_task.create",
]);

export const agentDataCategoryV1Schema = z.enum([
  "agent_conversation",
  "previous_conversation",
  "private_study_notes",
  "course_refs",
  "task_titles",
  "reflection_wellbeing",
  "study_aggregates",
  "aggregates",
]);

const entityTypes = [
  "subject",
  "chapter",
  "course",
  "lesson",
  "test_source",
  "test_log",
  "personal_task",
  "focus_session",
  "study_log",
  "study_review",
  "forge_card",
  "habit",
  "plan_item",
  "agent_question",
  "agent_action",
  "agent_permission",
  "agent_approval",
] as const;

export const entityTypeV1Schema = z.enum(entityTypes);
export type EntityTypeV1 = z.infer<typeof entityTypeV1Schema>;

function simpleRef<T extends EntityTypeV1>(entityType: T) {
  return z.object({ entityType: z.literal(entityType), id: boundedId }).strict();
}

function resolvedRef<T extends EntityTypeV1>(entityType: T) {
  return z
    .object({
      entityType: z.literal(entityType),
      id: boundedId,
      revision: z.string().max(100).nullable(),
    })
    .strict();
}

export const subjectRefV1Schema = simpleRef("subject");
export const chapterRefV1Schema = simpleRef("chapter");
export const testSourceRefV1Schema = simpleRef("test_source");
export const agentPermissionRefV1Schema = simpleRef("agent_permission");
export const agentApprovalRefV1Schema = simpleRef("agent_approval");

export const resolvedEntityRefV1Schema = z.discriminatedUnion("entityType", [
  resolvedRef("subject"),
  resolvedRef("chapter"),
  resolvedRef("course"),
  resolvedRef("lesson"),
  resolvedRef("test_source"),
  resolvedRef("test_log"),
  resolvedRef("personal_task"),
  resolvedRef("focus_session"),
  resolvedRef("study_log"),
  resolvedRef("study_review"),
  resolvedRef("forge_card"),
  resolvedRef("habit"),
  resolvedRef("plan_item"),
  resolvedRef("agent_question"),
  resolvedRef("agent_action"),
  resolvedRef("agent_permission"),
  resolvedRef("agent_approval"),
]);

export const proposalEvidenceV1Schema = z
  .object({
    field: z.string().min(1).max(80),
    quote: z.string().min(1).max(160),
  })
  .strict();

export const proposedFactV1Schema = z
  .object({
    field: z.string().min(1).max(80),
    value: z.union([z.string(), z.number().finite(), z.boolean(), z.null()]),
    evidenceQuote: z.string().min(1).max(160),
  })
  .strict();

const todayContextInputV1Schema = z
  .object({
    include: z
      .array(
        z.enum([
          "recommendation",
          "focus_state",
          "due_reviews",
          "core_progress",
          "reflection_status",
          "open_task_counts",
        ]),
      )
      .max(6)
      .optional(),
  })
  .strict();

const catalogSearchInputV1Schema = z
  .object({
    entityType: z.enum(["subject", "chapter", "course", "lesson", "test_source"]),
    query: z.string().min(1).max(120),
    subjectRef: subjectRefV1Schema.optional(),
    limit: z.number().int().min(1).max(10).optional(),
  })
  .strict();

const focusReadInputV1Schema = z
  .object({
    fromDay: gameDayV1Schema,
    toDay: gameDayV1Schema,
    includeActive: z.boolean().optional(),
  })
  .strict();

const gameDayReadInputV1Schema = z.object({ gameDay: gameDayV1Schema }).strict();

const taskReadInputV1Schema = z
  .object({
    status: z.enum(["open", "done", "all"]).optional(),
    limit: z.number().int().min(1).max(20).optional(),
  })
  .strict();

const capacityReadInputV1Schema = z
  .object({
    fromDay: gameDayV1Schema,
    toDay: gameDayV1Schema,
    includePlan: z.boolean().optional(),
  })
  .strict();

export const agentReadRequestV1Schema = z.discriminatedUnion("toolId", [
  z.object({ toolId: z.literal("read.today_context"), input: todayContextInputV1Schema }).strict(),
  z.object({ toolId: z.literal("read.catalog_search"), input: catalogSearchInputV1Schema }).strict(),
  z.object({ toolId: z.literal("read.focus_sessions"), input: focusReadInputV1Schema }).strict(),
  z.object({ toolId: z.literal("read.tests_day"), input: gameDayReadInputV1Schema }).strict(),
  z.object({ toolId: z.literal("read.personal_tasks"), input: taskReadInputV1Schema }).strict(),
  z.object({ toolId: z.literal("read.capacity_plan"), input: capacityReadInputV1Schema }).strict(),
]);

const focusLogProposalFieldsV1Schema = z
  .object({
    gameDay: gameDayV1Schema.optional(),
    localDate: localDateV1Schema.optional(),
    localStart: localTimeV1Schema.optional(),
    localEnd: localTimeV1Schema.optional(),
    localEndDate: localDateV1Schema.optional(),
    minutes: z.number().int().min(1).max(600).optional(),
    kind: z.enum(["video", "tests", "review", "analysis", "forge", "other"]).optional(),
    subjectRef: subjectRefV1Schema.optional(),
    chapterRef: chapterRefV1Schema.optional(),
    note: z.string().max(500).optional(),
  })
  .strict();

const testLogProposalFieldsV1Schema = z
  .object({
    gameDay: gameDayV1Schema.optional(),
    reportedTotal: z.number().int().min(1).max(1000).optional(),
    correct: z.number().int().min(0).max(1000).optional(),
    wrong: z.number().int().min(0).max(1000).optional(),
    blank: z.number().int().min(0).max(1000).optional(),
    choices: z.number().int().min(2).max(10).optional(),
    subjectRef: subjectRefV1Schema.optional(),
    chapterRef: chapterRefV1Schema.optional(),
    sourceRef: testSourceRefV1Schema.optional(),
    seconds: z.number().int().min(0).max(86400).optional(),
    interleaved: z.boolean().optional(),
    note: z.string().max(500).optional(),
  })
  .strict();

const personalTaskCreateProposalFieldsV1Schema = z
  .object({ title: z.string().min(1).max(200).optional() })
  .strict();

const actionProposalBase = {
  evidence: z.array(proposalEvidenceV1Schema).max(12),
  missingRequiredFields: z.array(z.string().min(1).max(80)).max(12),
};

export const agentActionProposalV1Schema = z.discriminatedUnion("actionType", [
  z
    .object({
      actionType: z.literal("mutation.focus.manual_log"),
      fields: focusLogProposalFieldsV1Schema,
      ...actionProposalBase,
    })
    .strict(),
  z
    .object({
      actionType: z.literal("mutation.tests.log"),
      fields: testLogProposalFieldsV1Schema,
      ...actionProposalBase,
    })
    .strict(),
  z
    .object({
      actionType: z.literal("mutation.personal_task.create"),
      fields: personalTaskCreateProposalFieldsV1Schema,
      evidence: z.array(proposalEvidenceV1Schema).max(4),
      missingRequiredFields: z.array(z.string().min(1).max(80)).max(4),
    })
    .strict(),
]);

export const agentPlanV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    responseText: z.string().max(800),
    facts: z.array(proposedFactV1Schema).max(32),
    readRequests: z.array(agentReadRequestV1Schema).max(8),
    actionProposals: z.array(agentActionProposalV1Schema).max(4),
  })
  .strict();

export const untrustedModelProposalV1Schema = z
  .object({
    envelopeVersion: z.literal(1),
    kind: z.literal("untrusted_model_proposal"),
    plan: agentPlanV1Schema,
  })
  .strict();

const focusLogInputV1Schema = z
  .object({
    gameDay: gameDayV1Schema,
    localDate: localDateV1Schema,
    localStart: localTimeV1Schema,
    minutes: z.number().int().min(1).max(600),
    kind: z.enum(["video", "tests", "review", "analysis", "forge", "other"]).optional(),
    subjectRef: subjectRefV1Schema.optional(),
    chapterRef: chapterRefV1Schema.optional(),
    note: z.string().max(500).optional(),
  })
  .strict();

const testLogInputV1Schema = z
  .object({
    gameDay: gameDayV1Schema,
    subjectRef: subjectRefV1Schema.optional(),
    chapterRef: chapterRefV1Schema.optional(),
    sourceRef: testSourceRefV1Schema.optional(),
    correct: z.number().int().min(0).max(1000),
    wrong: z.number().int().min(0).max(1000),
    blank: z.number().int().min(0).max(1000),
    choices: z.number().int().min(2).max(10),
    seconds: z.number().int().min(0).max(86400).optional(),
    interleaved: z.boolean().optional(),
    note: z.string().max(500).optional(),
  })
  .strict()
  .superRefine((input, context) => {
    const total = input.correct + input.wrong + input.blank;
    if (total < 1 || total > 1000) {
      context.addIssue({ code: "custom", path: ["correct"], message: "Test log must contain between 1 and 1,000 questions" });
    }
  });

const taskCreateInputV1Schema = z
  .object({ title: z.string().min(1).max(200) })
  .strict();

export const revisionBindingV1Schema = z
  .object({
    target: resolvedEntityRefV1Schema,
    revision: z.string().min(1).max(100),
  })
  .strict();

const focusTimeResolutionV1Schema = z
  .object({
    gameDay: gameDayV1Schema,
    timeZone: z.string().regex(/^[A-Za-z_+-]+(?:\/[A-Za-z0-9._+-]+)*$/).max(80),
    rolloverHour: z.number().int().min(0).max(23),
    localStartDate: localDateV1Schema,
    localStart: localTimeV1Schema,
    startOffsetMinutes: z.number().int().min(-840).max(840),
    localEndDate: localDateV1Schema,
    localEnd: localTimeV1Schema,
    endOffsetMinutes: z.number().int().min(-840).max(840),
    startAt: utcDateTimeV1Schema,
    endAt: utcDateTimeV1Schema,
  })
  .strict();

function parseLocalDateTime(date: string, time: string): number {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  return Date.UTC(year!, month! - 1, day!, hour!, minute!);
}

function getLocalParts(instant: number, timeZone: string): { date: string; time: string; offsetMinutes: number } | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(instant));
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    const date = values.year + "-" + values.month + "-" + values.day;
    const time = values.hour + ":" + values.minute;
    const localAsUtc = parseLocalDateTime(date, time);
    return { date, time, offsetMinutes: (localAsUtc - instant) / 60_000 };
  } catch {
    return null;
  }
}

function previousCalendarDay(day: string): string {
  return new Date(Date.parse(day + "T00:00:00.000Z") - 86_400_000).toISOString().slice(0, 10);
}

const managedGrantAuthorizationV1Schema = z
  .object({
    decisionId: boundedId,
    permissionRef: agentPermissionRefV1Schema,
    approvalRef: z.null(),
    decisionSource: z.literal("managed_grant"),
    policyVersion: z.string().min(1).max(40),
    permissionGrantVersion: z.number().int().positive(),
    decidedAt: utcDateTimeV1Schema,
    expiresAt: utcDateTimeV1Schema,
  })
  .strict();

const userConfirmationAuthorizationV1Schema = z
  .object({
    decisionId: boundedId,
    permissionRef: agentPermissionRefV1Schema.nullable(),
    approvalRef: agentApprovalRefV1Schema,
    decisionSource: z.literal("user_confirmation"),
    policyVersion: z.string().min(1).max(40),
    permissionGrantVersion: z.number().int().positive().nullable(),
    decidedAt: utcDateTimeV1Schema,
    expiresAt: utcDateTimeV1Schema,
  })
  .strict();

export const serverAuthorizationEvidenceV1Schema = z.discriminatedUnion("decisionSource", [
  managedGrantAuthorizationV1Schema,
  userConfirmationAuthorizationV1Schema,
]);

const commandEnvelope = {
  schemaVersion: z.literal(1),
  // The domain event clientRequestId limit is 80; the `agent:v1:` prefix needs nine bytes.
  actionId: z.string().min(1).max(71),
  ownerId: boundedId,
  operationKey: z.string().min(1).max(120),
  actionHash: digest,
  targetRefs: z.array(resolvedEntityRefV1Schema).max(8),
  expectedRevisions: z.array(revisionBindingV1Schema).max(8),
  authorization: serverAuthorizationEvidenceV1Schema,
  issuedAt: utcDateTimeV1Schema,
};

export const validatedExecutionCommandV1Schema = z.discriminatedUnion("toolId", [
  z
    .object({
      ...commandEnvelope,
      toolId: z.literal("mutation.focus.manual_log"),
      input: focusLogInputV1Schema,
      targetRefs: z
        .array(z.union([resolvedRef("subject"), resolvedRef("chapter")]))
        .max(2),
      timeResolution: focusTimeResolutionV1Schema,
    })
    .strict(),
  z
    .object({
      ...commandEnvelope,
      toolId: z.literal("mutation.tests.log"),
      input: testLogInputV1Schema,
      targetRefs: z
        .array(z.union([resolvedRef("test_source"), resolvedRef("subject"), resolvedRef("chapter")]))
        .max(3),
    })
    .strict(),
  z
    .object({
      ...commandEnvelope,
      toolId: z.literal("mutation.personal_task.create"),
      input: taskCreateInputV1Schema,
      targetRefs: z.array(z.never()).max(0),
      expectedRevisions: z.array(z.never()).max(0),
    })
    .strict(),
]).superRefine((command, context) => {
  const issuedAt = Date.parse(command.issuedAt);
  const decidedAt = Date.parse(command.authorization.decidedAt);
  const expiresAt = Date.parse(command.authorization.expiresAt);
  if (decidedAt > issuedAt || issuedAt >= expiresAt) {
    context.addIssue({ code: "custom", path: ["authorization"], message: "Authorization must be current when the command is issued" });
  }
  if (
    command.authorization.decisionSource === "user_confirmation" &&
    ((command.authorization.permissionRef === null) !== (command.authorization.permissionGrantVersion === null))
  ) {
    context.addIssue({ code: "custom", path: ["authorization"], message: "Permission reference and grant version must be present together" });
  }

  const refKey = (ref: { entityType: string; id: string }) => ref.entityType + ":" + ref.id;
  const targetKeys = command.targetRefs.map(refKey);
  if (new Set(targetKeys).size !== targetKeys.length) {
    context.addIssue({ code: "custom", path: ["targetRefs"], message: "Target references must be unique" });
  }
  const inputRefs = command.toolId === "mutation.personal_task.create"
    ? []
    : [command.input.subjectRef, command.input.chapterRef, ...(command.toolId === "mutation.tests.log" ? [command.input.sourceRef] : [])]
        .filter((ref): ref is NonNullable<typeof ref> => ref !== undefined)
        .map(refKey);
  if (canonicalReferenceSet(inputRefs) !== canonicalReferenceSet(targetKeys)) {
    context.addIssue({ code: "custom", path: ["targetRefs"], message: "Targets must match the validated input references" });
  }

  const expectedKeys = command.expectedRevisions.map((binding) => refKey(binding.target));
  if (new Set(expectedKeys).size !== expectedKeys.length) {
    context.addIssue({ code: "custom", path: ["expectedRevisions"], message: "Expected revision targets must be unique" });
  }
  for (const binding of command.expectedRevisions) {
    const target = command.targetRefs.find((ref) => refKey(ref) === refKey(binding.target));
    if (!target || (target.revision !== null && target.revision !== binding.revision)) {
      context.addIssue({ code: "custom", path: ["expectedRevisions"], message: "Expected revision must bind to a matching target" });
    }
  }
  for (const target of command.targetRefs) {
    if (target.revision !== null && !expectedKeys.includes(refKey(target))) {
      context.addIssue({ code: "custom", path: ["expectedRevisions"], message: "Every versioned target requires a matching expected revision" });
    }
  }

  if (command.toolId === "mutation.focus.manual_log") {
    const resolution = command.timeResolution;
    if (
      resolution.gameDay !== command.input.gameDay ||
      resolution.localStartDate !== command.input.localDate ||
      resolution.localStart !== command.input.localStart
    ) {
      context.addIssue({ code: "custom", path: ["timeResolution"], message: "Resolved focus time must match the validated input" });
    }
    const expectedGameDay = command.input.localStart < String(resolution.rolloverHour).padStart(2, "0") + ":00"
      ? previousCalendarDay(resolution.localStartDate)
      : resolution.localStartDate;
    if (expectedGameDay !== resolution.gameDay) {
      context.addIssue({ code: "custom", path: ["timeResolution", "gameDay"], message: "Game Day must follow the configured local rollover" });
    }

    const start = Date.parse(resolution.startAt);
    const end = Date.parse(resolution.endAt);
    const localStart = getLocalParts(start, resolution.timeZone);
    const localEnd = getLocalParts(end, resolution.timeZone);
    const expectedStart = parseLocalDateTime(resolution.localStartDate, resolution.localStart) - resolution.startOffsetMinutes * 60_000;
    const expectedEnd = parseLocalDateTime(resolution.localEndDate, resolution.localEnd) - resolution.endOffsetMinutes * 60_000;
    if (
      start !== expectedStart ||
      end !== expectedEnd ||
      end - start !== command.input.minutes * 60_000 ||
      !localStart ||
      !localEnd ||
      localStart.date !== resolution.localStartDate ||
      localStart.time !== resolution.localStart ||
      localStart.offsetMinutes !== resolution.startOffsetMinutes ||
      localEnd.date !== resolution.localEndDate ||
      localEnd.time !== resolution.localEnd ||
      localEnd.offsetMinutes !== resolution.endOffsetMinutes
    ) {
      context.addIssue({ code: "custom", path: ["timeResolution"], message: "Resolved focus timestamps, offsets, zone and duration must agree" });
    }
  }
});

function canonicalReferenceSet(refs: string[]): string {
  return JSON.stringify([...refs].sort());
}

export const committedActionReceiptV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    status: z.enum(["committed", "reconciled_committed"]),
    actionId: boundedId,
    ownerId: boundedId,
    operationKey: z.string().min(1).max(120),
    actionHash: digest,
    recordRefs: z.array(resolvedEntityRefV1Schema).max(8),
    eventRefs: z.array(boundedId).max(8),
    committedAt: utcDateTimeV1Schema,
    safeSummary: z.string().min(1).max(240),
    toolId: z.string().regex(/^mutation\.[a-z0-9._]+$/).min(10).max(100),
  })
  .strict();

export const nonCommittedActionResultV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    status: z.enum(["failed", "rejected", "outcome_unknown", "reconciled_failed", "expired"]),
    actionId: boundedId,
    operationKey: z.string().min(1).max(120),
    errorCode: z.string().max(60).nullable(),
  })
  .strict();

export const actionExecutionResultV1Schema = z.union([
  committedActionReceiptV1Schema,
  nonCommittedActionResultV1Schema,
]);

export const agentPermissionV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    id: boundedId,
    ownerId: boundedId,
    permissionKind: z.enum(["execution", "data_sharing"]),
    scope: z.string().min(1).max(100),
    purpose: z.string().min(1).max(100),
    providerScope: z.string().min(1).max(100),
    status: z.enum(["granted", "revoked"]),
    grantVersion: z.number().int().positive(),
    policyVersion: z.string().min(1).max(40),
    grantedAt: utcDateTimeV1Schema,
    expiresAt: utcDateTimeV1Schema.nullable(),
    revokedAt: utcDateTimeV1Schema.nullable(),
  })
  .strict()
  .superRefine((permission, context) => {
    if (permission.status === "granted" && permission.revokedAt !== null) {
      context.addIssue({ code: "custom", path: ["revokedAt"], message: "An active grant cannot have a revocation time" });
    }
    if (permission.status === "revoked" && permission.revokedAt === null) {
      context.addIssue({ code: "custom", path: ["revokedAt"], message: "A revoked grant requires a revocation time" });
    }
    if (permission.expiresAt !== null && Date.parse(permission.expiresAt) <= Date.parse(permission.grantedAt)) {
      context.addIssue({ code: "custom", path: ["expiresAt"], message: "Permission expiry must follow the grant" });
    }
    if (permission.revokedAt !== null && Date.parse(permission.revokedAt) < Date.parse(permission.grantedAt)) {
      context.addIssue({ code: "custom", path: ["revokedAt"], message: "Revocation cannot precede the grant" });
    }
  });

export const agentApprovalV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    id: boundedId,
    ownerId: boundedId,
    actionId: boundedId,
    actionHash: digest,
    toolId: actionToolIdV1Schema,
    targetRefs: z.array(resolvedEntityRefV1Schema).max(8),
    expectedRevisions: z.array(revisionBindingV1Schema).max(8),
    decision: z.enum(["approved", "denied", "expired", "revoked"]),
    source: z.enum(["user_confirmation", "managed_grant"]),
    permissionRef: agentPermissionRefV1Schema.nullable(),
    risk: z.literal("R1"),
    fieldSet: z.array(z.string().min(1).max(80)).max(32),
    dataCategories: z.array(agentDataCategoryV1Schema).max(12),
    policyVersion: z.string().min(1).max(40),
    presentationId: boundedId,
    presentedSummaryHash: digest,
    permissionGrantVersion: z.number().int().positive().nullable(),
    decidedAt: utcDateTimeV1Schema,
    expiresAt: utcDateTimeV1Schema,
  })
  .strict()
  .superRefine((approval, context) => {
    if (new Set(approval.fieldSet).size !== approval.fieldSet.length) {
      context.addIssue({ code: "custom", path: ["fieldSet"], message: "Approved field names must be unique" });
    }
    if (new Set(approval.dataCategories).size !== approval.dataCategories.length) {
      context.addIssue({ code: "custom", path: ["dataCategories"], message: "Approved data categories must be unique" });
    }
    if (approval.source === "managed_grant" && approval.permissionRef === null) {
      context.addIssue({ code: "custom", path: ["permissionRef"], message: "Managed-grant approval requires its grant reference" });
    }
    if (Date.parse(approval.expiresAt) <= Date.parse(approval.decidedAt)) {
      context.addIssue({ code: "custom", path: ["expiresAt"], message: "Approval expiry must be after its decision time" });
    }
  });

export const authoritativeActionPresentationV1Schema = z.object({
  schemaVersion: z.literal(1),
  presentationId: boundedId,
  ownerId: boundedId,
  actionId: boundedId,
  actionHash: digest,
  toolId: actionToolIdV1Schema,
  targetRefs: z.array(resolvedEntityRefV1Schema).max(8),
  expectedRevisions: z.array(revisionBindingV1Schema).max(8),
  risk: z.literal("R1"),
  fieldSet: z.array(z.string().min(1).max(80)).max(32),
  dataCategories: z.array(agentDataCategoryV1Schema).max(12),
  policyVersion: z.string().min(1).max(40),
  permissionRef: agentPermissionRefV1Schema.nullable(),
  permissionGrantVersion: z.number().int().positive().nullable(),
  summary: z.string().min(1).max(1200),
  summaryHash: digest,
  presentedAt: utcDateTimeV1Schema,
  expiresAt: utcDateTimeV1Schema,
}).strict();

export type AgentPlanV1 = z.infer<typeof agentPlanV1Schema>;
export type UntrustedModelProposalV1 = z.infer<typeof untrustedModelProposalV1Schema>;
export type AgentReadRequestV1 = z.infer<typeof agentReadRequestV1Schema>;
export type AgentActionProposalV1 = z.infer<typeof agentActionProposalV1Schema>;
export type ResolvedEntityRefV1 = z.infer<typeof resolvedEntityRefV1Schema>;
export type RevisionBindingV1 = z.infer<typeof revisionBindingV1Schema>;
export type ServerAuthorizationEvidenceV1 = z.infer<typeof serverAuthorizationEvidenceV1Schema>;
export type ValidatedExecutionCommandV1 = z.infer<typeof validatedExecutionCommandV1Schema>;
export type CommittedActionReceiptV1 = z.infer<typeof committedActionReceiptV1Schema>;
export type ActionExecutionResultV1 = z.infer<typeof actionExecutionResultV1Schema>;
export type AgentPermissionV1 = z.infer<typeof agentPermissionV1Schema>;
export type AgentApprovalV1 = z.infer<typeof agentApprovalV1Schema>;
export type AuthoritativeActionPresentationV1 = z.infer<typeof authoritativeActionPresentationV1Schema>;
export type AgentDataCategoryV1 = z.infer<typeof agentDataCategoryV1Schema>;

