import { addDaysIso } from "@/i18n/jalali";
import { gameDay } from "@/lib/time";
import { and, asc, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import {
  chapterState, chapters, courses, focusSessions, kv, lessons, personalTasks,
  subjects, testLogs, testSources, users,
} from "@/db/schema";
import { SAMPLE_WINDOWS, type DayException, type TimeWindow } from "@/domain/capacity";
import { agentReadRequestV1Schema, gameDayV1Schema, type AgentReadRequestV1 } from "@/agent/contracts/v1";
import { canonicalJsonV1 } from "@/agent/identity";
import { normalizeForMatchingV1 } from "@/agent/intake/normalization.v1";
import { failAgentIntakeV1 } from "@/agent/intake/diagnostics.v1";

const entityRefSchema = z.object({
  entityType: z.enum(["subject", "chapter", "course", "lesson", "test_source", "test_log", "focus_session", "personal_task", "game_day"]),
  id: z.string().min(1).max(80),
  revision: z.string().max(100).nullable(),
}).strict();

const catalogCandidateSchema = z.object({
  entityType: z.enum(["subject", "chapter", "course", "lesson", "test_source"]),
  id: z.string().min(1).max(80),
  name: z.string().min(1).max(200),
  aliases: z.array(z.string().max(200)).max(4),
  subjectId: z.string().min(1).max(80).nullable(),
  choices: z.number().int().min(2).max(10).nullable(),
  revision: z.string().max(100).nullable(),
}).strict();

const focusRecordSchema = z.object({
  sourceRef: entityRefSchema,
  gameDay: gameDayV1Schema,
  startedAt: z.string().max(40),
  endedAt: z.string().max(40).nullable(),
  minutes: z.number().int().min(0).max(600).nullable(),
  status: z.enum(["running", "paused", "ended"]),
  kind: z.enum(["video", "tests", "review", "analysis", "forge", "other"]),
}).strict();

const testRecordSchema = z.object({
  sourceRef: entityRefSchema,
  gameDay: gameDayV1Schema,
  correct: z.number().int().min(0).max(1000),
  wrong: z.number().int().min(0).max(1000),
  blank: z.number().int().min(0).max(1000),
  choices: z.number().int().min(2).max(10),
  subjectId: z.string().min(1).max(80).nullable(),
  chapterId: z.string().min(1).max(80).nullable(),
  sourceId: z.string().min(1).max(80).nullable(),
  revision: z.string().max(100),
}).strict();

const personalTaskRecordSchema = z.object({
  sourceRef: entityRefSchema,
  title: z.string().min(1).max(200),
  status: z.enum(["open", "done"]),
}).strict();

const focusSummarySchema = z.object({
  sourceRef: entityRefSchema,
  gameDay: gameDayV1Schema,
  recordedFocusMinutes: z.number().int().min(0).max(100_000),
  dueReviewCount: z.number().int().min(0).max(100_000),
  openTaskCount: z.number().int().min(0).max(100_000),
  timezone: z.string().min(1).max(80),
  rolloverHour: z.number().int().min(0).max(23),
}).strict();

const timeWindowSchema = z.object({
  weekday: z.number().int().min(0).max(6),
  start: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u),
  end: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u),
}).strict();

const capacityExceptionSchema = z.object({ date: gameDayV1Schema, minutes: z.number().int().min(0).max(1440) }).strict();

const observedReadBase = {
  schemaVersion: z.literal(1),
  observedAt: z.string().max(40),
  complete: z.boolean(),
  request: agentReadRequestV1Schema.optional(),
};

export const agentReadResolutionV1Schema = z.discriminatedUnion("toolId", [
  z.object({
    ...observedReadBase,
    toolId: z.literal("read.today_context"),
    summary: focusSummarySchema,
    recentSessions: z.array(focusRecordSchema).max(10),
  }).strict(),
  z.object({
    ...observedReadBase,
    toolId: z.literal("read.catalog_search"),
    candidates: z.array(catalogCandidateSchema).max(20),
  }).strict(),
  z.object({
    ...observedReadBase,
    toolId: z.literal("read.focus_sessions"),
    records: z.array(focusRecordSchema).max(20),
  }).strict(),
  z.object({
    ...observedReadBase,
    toolId: z.literal("read.tests_day"),
    records: z.array(testRecordSchema).max(20),
  }).strict(),
  z.object({
    ...observedReadBase,
    toolId: z.literal("read.personal_tasks"),
    records: z.array(personalTaskRecordSchema).max(20),
  }).strict(),
  z.object({
    ...observedReadBase,
    toolId: z.literal("read.capacity_plan"),
    windows: z.array(timeWindowSchema).max(7),
    exceptions: z.array(capacityExceptionSchema).max(13),
  }).strict(),
]);

export type AgentReadResolutionV1 = z.infer<typeof agentReadResolutionV1Schema>;
export type AgentReadServicesV1 = {
  now: string;
  todayContext(ownerId: string, input: Extract<AgentReadRequestV1, { toolId: "read.today_context" }>['input'], signal: AbortSignal): Promise<AgentReadResolutionV1>;
  catalogSearch(ownerId: string, input: Extract<AgentReadRequestV1, { toolId: "read.catalog_search" }>['input'], signal: AbortSignal): Promise<AgentReadResolutionV1>;
  focusSessions(ownerId: string, input: Extract<AgentReadRequestV1, { toolId: "read.focus_sessions" }>['input'], signal: AbortSignal): Promise<AgentReadResolutionV1>;
  testsDay(ownerId: string, input: Extract<AgentReadRequestV1, { toolId: "read.tests_day" }>['input'], signal: AbortSignal): Promise<AgentReadResolutionV1>;
  personalTasks(ownerId: string, input: Extract<AgentReadRequestV1, { toolId: "read.personal_tasks" }>['input'], signal: AbortSignal): Promise<AgentReadResolutionV1>;
  capacityPlan(ownerId: string, input: Extract<AgentReadRequestV1, { toolId: "read.capacity_plan" }>['input'], signal: AbortSignal): Promise<AgentReadResolutionV1>;
};

function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException("Intake cancelled", "AbortError");
}

function validateRange(fromDay: string, toDay: string): void {
  const days = (Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86_400_000;
  if (!Number.isInteger(days) || days < 0 || days > 30) throw new RangeError("Read range exceeds the local resolution window");
}

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function validateResolvedReadV1(value: unknown, expectedToolId: AgentReadRequestV1["toolId"]): AgentReadResolutionV1 {
  const parsed = agentReadResolutionV1Schema.safeParse(value);
  if (!parsed.success || parsed.data.toolId !== expectedToolId) failAgentIntakeV1("read_output_invalid");
  if (parsed.data.request && parsed.data.request.toolId !== expectedToolId) failAgentIntakeV1("read_request_mismatch");
  const read = parsed.data;
  if (read.request) {
    const request = read.request;
    if (read.toolId === "read.catalog_search" && request.toolId === "read.catalog_search" &&
        read.candidates.some((candidate) => candidate.entityType !== request.input.entityType)) failAgentIntakeV1("read_result_mismatch");
    if (read.toolId === "read.focus_sessions" && request.toolId === "read.focus_sessions" && read.records.some((record) =>
      record.gameDay < request.input.fromDay || record.gameDay > request.input.toDay ||
      (!request.input.includeActive && record.status !== "ended"))) failAgentIntakeV1("read_result_mismatch");
    if (read.toolId === "read.tests_day" && request.toolId === "read.tests_day" && read.records.some((record) => record.gameDay !== request.input.gameDay)) {
      failAgentIntakeV1("read_result_mismatch");
    }
    if (read.toolId === "read.personal_tasks" && request.toolId === "read.personal_tasks" && read.records.some((record) =>
      (request.input.status === "open" && record.status !== "open") || (request.input.status === "done" && record.status !== "done"))) {
      failAgentIntakeV1("read_result_mismatch");
    }
    if (read.toolId === "read.capacity_plan" && request.toolId === "read.capacity_plan" && read.exceptions.some((exception) =>
        exception.date < request.input.fromDay || exception.date > request.input.toDay)) failAgentIntakeV1("read_result_mismatch");
  }
  const recordCount = read.toolId === "read.today_context"
    ? 1 + read.recentSessions.length
    : read.toolId === "read.catalog_search"
      ? read.candidates.length
      : read.toolId === "read.capacity_plan"
        ? read.windows.length + read.exceptions.length
        : read.records.length;
  if (recordCount > 20 || serializedBytes(read) > 8 * 1024) failAgentIntakeV1("read_output_too_large");
  return read;
}

/** Fixed dispatch table: model text cannot register or select arbitrary local functions. */
export async function resolveAgentReadRequestsV1(input: {
  ownerId: string;
  requests: readonly AgentReadRequestV1[];
  services: AgentReadServicesV1;
  signal: AbortSignal;
}): Promise<AgentReadResolutionV1[]> {
  const parsedRequests = z.array(agentReadRequestV1Schema).max(8).safeParse(input.requests);
  if (!parsedRequests.success) failAgentIntakeV1("read_descriptor_invalid");
  const unique = new Map<string, AgentReadRequestV1>();
  for (const request of parsedRequests.data) unique.set(canonicalJsonV1(request), request);
  if (unique.size > 8) failAgentIntakeV1("read_limit_exceeded");

  const results: AgentReadResolutionV1[] = [];
  for (const request of unique.values()) {
    assertNotAborted(input.signal);
    let result: AgentReadResolutionV1;
    switch (request.toolId) {
      case "read.today_context": result = await input.services.todayContext(input.ownerId, request.input, input.signal); break;
      case "read.catalog_search": result = await input.services.catalogSearch(input.ownerId, request.input, input.signal); break;
      case "read.focus_sessions":
        validateRange(request.input.fromDay, request.input.toDay);
        result = await input.services.focusSessions(input.ownerId, request.input, input.signal);
        break;
      case "read.tests_day": result = await input.services.testsDay(input.ownerId, request.input, input.signal); break;
      case "read.personal_tasks": result = await input.services.personalTasks(input.ownerId, request.input, input.signal); break;
      case "read.capacity_plan":
        validateRange(request.input.fromDay, request.input.toDay);
        result = await input.services.capacityPlan(input.ownerId, request.input, input.signal);
        break;
      default: failAgentIntakeV1("read_tool_unavailable");
    }
    assertNotAborted(input.signal);
    results.push(validateResolvedReadV1({ ...result, request }, request.toolId));
  }
  return results;
}

function candidateMatches(query: string, name: string, aliases: readonly string[]): boolean {
  const needle = normalizeCatalogText(query);
  return [name, ...aliases].some((value) => {
    const candidate = normalizeCatalogText(value);
    return candidate === needle || candidate.includes(needle) || needle.includes(candidate);
  });
}

function normalizeCatalogText(value: string): string {
  return normalizeForMatchingV1(value).replace(/[\s\u200c]+/gu, " ").trim().toLocaleLowerCase();
}

async function userTimeSettings(db: Db, ownerId: string) {
  const row = (await db.select({ timezone: users.timezone, rolloverHour: users.rolloverHour }).from(users)
    .where(eq(users.id, ownerId)).limit(1))[0];
  return row ?? { timezone: "Asia/Tehran", rolloverHour: 4 };
}

function sourceRef(entityType: z.infer<typeof entityRefSchema>["entityType"], id: string, revision: string | null) {
  return { entityType, id, revision };
}

/** Read-only projections built from owner-filtered SELECTs; intentionally avoids page handlers with rollover/initialization writes. */
export function createPostgresAgentReadServicesV1(input: { db: Db; now: string }): AgentReadServicesV1 {
  const { db, now } = input;
  return {
    now,
    async todayContext(ownerId, request, signal) {
      assertNotAborted(signal);
      const prefs = await userTimeSettings(db, ownerId);
      const today = gameDay(new Date(now), prefs.timezone, prefs.rolloverHour);
      const weekStart = addDaysIso(today, -6);
      const [focus, review, openTasks, recent] = await Promise.all([
        db.select({ minutes: sql<number>`coalesce(sum(${focusSessions.minutes}), 0)::int` }).from(focusSessions)
          .where(and(eq(focusSessions.userId, ownerId), eq(focusSessions.gameDay, today), eq(focusSessions.status, "ended"))),
        db.select({ count: sql<number>`count(*)::int` }).from(chapterState)
          .where(and(eq(chapterState.userId, ownerId), lte(chapterState.dueReviewAt, today), sql`${chapterState.dueReviewAt} IS NOT NULL`)),
        db.select({ count: sql<number>`count(*)::int` }).from(personalTasks)
          .where(and(eq(personalTasks.userId, ownerId), eq(personalTasks.status, "open"))),
        db.select({ id: focusSessions.id, gameDay: focusSessions.gameDay, startedAt: focusSessions.startedAt,
          endedAt: focusSessions.endedAt, minutes: focusSessions.minutes, status: focusSessions.status,
          kind: focusSessions.kind, updatedAt: focusSessions.updatedAt }).from(focusSessions)
          .where(and(eq(focusSessions.userId, ownerId), gte(focusSessions.gameDay, weekStart), lte(focusSessions.gameDay, today), eq(focusSessions.status, "ended")))
          .orderBy(desc(focusSessions.startedAt)).limit(11),
      ]);
      assertNotAborted(signal);
      const includeRecent = request.include?.includes("focus_state") ?? false;
      const recentRows = includeRecent ? recent.slice(0, 10) : [];
      const result = {
        schemaVersion: 1 as const, toolId: "read.today_context" as const, observedAt: now,
        complete: !includeRecent || recent.length <= 10,
        summary: {
          sourceRef: sourceRef("game_day", today, null), gameDay: today,
          recordedFocusMinutes: focus[0]?.minutes ?? 0, dueReviewCount: review[0]?.count ?? 0,
          openTaskCount: openTasks[0]?.count ?? 0, timezone: prefs.timezone, rolloverHour: prefs.rolloverHour,
        },
        recentSessions: recentRows.map((row) => ({
          sourceRef: sourceRef("focus_session", row.id, row.updatedAt), gameDay: row.gameDay,
          startedAt: row.startedAt, endedAt: row.endedAt, minutes: row.minutes, status: row.status, kind: row.kind,
        })),
      };
      return validateResolvedReadV1(result, "read.today_context");
    },

    async catalogSearch(ownerId, request, signal) {
      assertNotAborted(signal);
      const candidates: z.infer<typeof catalogCandidateSchema>[] = [];
      const query = request.query;
      if (request.entityType === "subject") {
        const rows = await db.select({ id: subjects.id, nameFa: subjects.nameFa, nameEn: subjects.nameEn, updatedAt: subjects.updatedAt })
          .from(subjects).where(eq(subjects.status, "active")).orderBy(asc(subjects.sort)).limit(100);
        for (const row of rows) if (candidateMatches(query, row.nameFa, [row.nameEn])) candidates.push({
          entityType: "subject", id: row.id, name: row.nameFa, aliases: [row.nameEn], subjectId: row.id, choices: null, revision: row.updatedAt,
        });
      } else if (request.entityType === "chapter") {
        const rows = await db.select({ id: chapters.id, subjectId: chapters.subjectId, title: chapters.title, no: chapters.no, updatedAt: chapters.updatedAt })
          .from(chapters).where(request.subjectRef ? eq(chapters.subjectId, request.subjectRef.id) : undefined).orderBy(asc(chapters.no)).limit(100);
        for (const row of rows) if (candidateMatches(query, row.title, [`chapter ${row.no}`, `فصل ${row.no}`])) candidates.push({
          entityType: "chapter", id: row.id, name: row.title, aliases: [`chapter ${row.no}`, `فصل ${row.no}`], subjectId: row.subjectId, choices: null, revision: row.updatedAt,
        });
      } else if (request.entityType === "course") {
        const rows = await db.select({ id: courses.id, subjectId: courses.subjectId, title: courses.title, updatedAt: courses.updatedAt })
          .from(courses).where(and(or(isNull(courses.userId), eq(courses.userId, ownerId)), request.subjectRef ? eq(courses.subjectId, request.subjectRef.id) : undefined))
          .orderBy(asc(courses.subjectId), asc(courses.kind)).limit(100);
        for (const row of rows) if (candidateMatches(query, row.title, [])) candidates.push({
          entityType: "course", id: row.id, name: row.title, aliases: [], subjectId: row.subjectId, choices: null, revision: row.updatedAt,
        });
      } else if (request.entityType === "lesson") {
        const rows = await db.select({ id: lessons.id, title: lessons.title, courseId: lessons.courseId, updatedAt: lessons.updatedAt, subjectId: courses.subjectId })
          .from(lessons).innerJoin(courses, eq(lessons.courseId, courses.id))
          .where(and(or(isNull(courses.userId), eq(courses.userId, ownerId)), request.subjectRef ? eq(courses.subjectId, request.subjectRef.id) : undefined))
          .orderBy(asc(lessons.no)).limit(100);
        for (const row of rows) if (candidateMatches(query, row.title, [])) candidates.push({
          entityType: "lesson", id: row.id, name: row.title, aliases: [], subjectId: row.subjectId, choices: null, revision: row.updatedAt,
        });
      } else {
        const rows = await db.select({ id: testSources.id, title: testSources.title, subjectId: testSources.subjectId, updatedAt: testSources.updatedAt })
          .from(testSources).where(and(or(isNull(testSources.userId), eq(testSources.userId, ownerId)), request.subjectRef ? eq(testSources.subjectId, request.subjectRef.id) : undefined))
          .orderBy(asc(testSources.title)).limit(100);
        for (const row of rows) if (candidateMatches(query, row.title, [])) candidates.push({
          entityType: "test_source", id: row.id, name: row.title, aliases: [], subjectId: row.subjectId, choices: null, revision: row.updatedAt,
        });
      }
      assertNotAborted(signal);
      const limit = request.limit ?? 10;
      return validateResolvedReadV1({ schemaVersion: 1, toolId: "read.catalog_search", observedAt: now,
        complete: candidates.length <= limit, candidates: candidates.slice(0, limit) }, "read.catalog_search");
    },

    async focusSessions(ownerId, request, signal) {
      assertNotAborted(signal);
      const rows = await db.select({ id: focusSessions.id, gameDay: focusSessions.gameDay, startedAt: focusSessions.startedAt,
        endedAt: focusSessions.endedAt, minutes: focusSessions.minutes, status: focusSessions.status,
        kind: focusSessions.kind, updatedAt: focusSessions.updatedAt }).from(focusSessions)
        .where(and(eq(focusSessions.userId, ownerId), gte(focusSessions.gameDay, request.fromDay), lte(focusSessions.gameDay, request.toDay),
          request.includeActive ? undefined : eq(focusSessions.status, "ended")))
        .orderBy(desc(focusSessions.startedAt)).limit(21);
      assertNotAborted(signal);
      return validateResolvedReadV1({ schemaVersion: 1, toolId: "read.focus_sessions", observedAt: now, complete: rows.length <= 20,
        records: rows.slice(0, 20).map((row) => ({ sourceRef: sourceRef("focus_session", row.id, row.updatedAt), gameDay: row.gameDay,
          startedAt: row.startedAt, endedAt: row.endedAt, minutes: row.minutes, status: row.status, kind: row.kind })) }, "read.focus_sessions");
    },

    async testsDay(ownerId, request, signal) {
      assertNotAborted(signal);
      const rows = await db.select({ id: testLogs.id, gameDay: testLogs.gameDay, correct: testLogs.correct, wrong: testLogs.wrong,
        blank: testLogs.blank, choices: testLogs.choices, subjectId: testLogs.subjectId, chapterId: testLogs.chapterId,
        sourceId: testLogs.sourceId, updatedAt: testLogs.updatedAt }).from(testLogs)
        .where(and(eq(testLogs.userId, ownerId), eq(testLogs.gameDay, request.gameDay))).orderBy(desc(testLogs.loggedAt)).limit(21);
      assertNotAborted(signal);
      return validateResolvedReadV1({ schemaVersion: 1, toolId: "read.tests_day", observedAt: now, complete: rows.length <= 20,
        records: rows.slice(0, 20).map((row) => ({ sourceRef: sourceRef("test_log", row.id, row.updatedAt), gameDay: row.gameDay,
          correct: row.correct, wrong: row.wrong, blank: row.blank, choices: row.choices, subjectId: row.subjectId,
          chapterId: row.chapterId, sourceId: row.sourceId, revision: row.updatedAt })) }, "read.tests_day");
    },

    async personalTasks(ownerId, request, signal) {
      assertNotAborted(signal);
      const status = request.status ?? "open";
      const rows = await db.select({ id: personalTasks.id, title: personalTasks.title, status: personalTasks.status, updatedAt: personalTasks.updatedAt })
        .from(personalTasks).where(and(eq(personalTasks.userId, ownerId), status === "all" ? undefined : eq(personalTasks.status, status)))
        .orderBy(desc(personalTasks.createdAt)).limit((request.limit ?? 20) + 1);
      assertNotAborted(signal);
      const limit = request.limit ?? 20;
      return validateResolvedReadV1({ schemaVersion: 1, toolId: "read.personal_tasks", observedAt: now, complete: rows.length <= limit,
        records: rows.slice(0, limit).map((row) => ({ sourceRef: sourceRef("personal_task", row.id, row.updatedAt), title: row.title, status: row.status })) }, "read.personal_tasks");
    },

    async capacityPlan(ownerId, request, signal) {
      assertNotAborted(signal);
      const rows = await db.select({ key: kv.key, json: kv.json }).from(kv)
        .where(and(eq(kv.userId, ownerId), inArray(kv.key, ["capacity.windows", "capacity.exceptions"])));
      assertNotAborted(signal);
      let windows: TimeWindow[] = SAMPLE_WINDOWS;
      let exceptions: DayException[] = [];
      for (const row of rows) {
        try {
          const parsed: unknown = JSON.parse(row.json);
          if (row.key === "capacity.windows") windows = z.array(timeWindowSchema).max(50).parse(parsed);
          if (row.key === "capacity.exceptions") exceptions = z.array(z.object({ date: gameDayV1Schema, minutes: z.number().int().min(0).max(1440), reason: z.string().max(120).optional() }).strict()).max(400).parse(parsed);
        } catch { failAgentIntakeV1("capacity_context_invalid"); }
      }
      const from = request.fromDay;
      const to = request.toDay;
      const matchingExceptions = exceptions.filter((entry) => entry.date >= from && entry.date <= to);
      assertNotAborted(signal);
      return validateResolvedReadV1({ schemaVersion: 1, toolId: "read.capacity_plan", observedAt: now,
        complete: windows.length <= 7 && matchingExceptions.length <= 13,
        windows: windows.slice(0, 7), exceptions: matchingExceptions.slice(0, 13).map(({ date, minutes }) => ({ date, minutes })) }, "read.capacity_plan");
    },
  };
}
