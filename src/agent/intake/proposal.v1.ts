import { z } from "zod";
import {
  agentActionProposalV1Schema, agentPlanV1Schema, resolvedEntityRefV1Schema,
  type AgentActionProposalV1, type AgentPlanV1, type ResolvedEntityRefV1,
} from "@/agent/contracts/v1";
import { canonicalJsonV1 } from "@/agent/identity";
import { addDaysIso } from "@/i18n/jalali";
import {
  evidenceOccursInMessageV1, extractExplicitClockTimesV1, gameDayForResolvedStartV1,
  normalizeForMatchingV1, parseExplicitDurationMinutesV1, resolveDateMentionV1, resolveLocalWallTimeV1,
  resolveGameDayMentionV1,
  type IntakeDateEnvironmentV1,
} from "@/agent/intake/normalization.v1";
import { agentReadResolutionV1Schema, type AgentReadResolutionV1 } from "@/agent/intake/reads.v1";

export const intakeIntentV1Schema = z.enum(["focus.log", "test.log", "personal_task.create", "read_only", "unsupported"]);
export type IntakeIntentV1 = z.infer<typeof intakeIntentV1Schema>;

export const clarificationCodeV1Schema = z.enum([
  "duration_minutes", "local_start_time_or_interval", "local_date", "game_day_or_calendar_date",
  "wrong_blank_breakdown", "test_choices", "test_count_arithmetic", "entity_selection", "entity_not_found",
  "overlap_check_unavailable", "overlap_check_incomplete", "overlapping_focus_session", "possible_duplicate_test",
  "possible_duplicate_task", "task_due_date_unsupported", "dst_ambiguous_time", "dst_nonexistent_time",
  "timezone_invalid", "conflicting_fact", "unsupported_detail",
]);

export const intakeClarificationV1Schema = z.object({
  code: clarificationCodeV1Schema,
  fieldPath: z.string().min(1).max(80),
  promptKey: z.string().min(1).max(100),
  choices: z.array(z.object({ id: z.string().min(1).max(80), label: z.string().min(1).max(200) }).strict()).max(10),
}).strict();

export const resolvedIntakeFactV1Schema = z.object({
  field: z.string().min(1).max(80),
  value: z.union([z.string().max(500), z.number().finite(), z.boolean(), z.null()]),
  provenance: z.enum(["user_explicit", "deterministically_derived", "domain_verified", "model_suggestion"]),
  sourceRef: z.object({ kind: z.enum(["user_message_quote", "domain_record", "server_clock"]), id: z.string().min(1).max(160) }).strict(),
  evidenceQuote: z.string().max(160).nullable(),
  observedAt: z.string().max(40),
  dataCategory: z.enum(["agent_conversation", "aggregates", "study_aggregates", "course_refs", "task_titles"]),
  uncertainty: z.enum(["none", "ambiguous", "unverified", "conflicting"]).default("none"),
}).strict();

export const dryRunProposalV1Schema = z.object({
  proposalIndex: z.number().int().min(0).max(3),
  proposal: agentActionProposalV1Schema,
  status: z.enum(["ready_for_review", "clarification_required", "rejected"]),
  facts: z.array(resolvedIntakeFactV1Schema).max(48),
  resolvedEntities: z.array(resolvedEntityRefV1Schema).max(8),
  clarifications: z.array(intakeClarificationV1Schema).max(12),
}).strict();

export const validatedIntakePlanV1Schema = z.object({
  schemaVersion: z.literal(1),
  intents: z.array(intakeIntentV1Schema).min(1).max(8),
  proposals: z.array(dryRunProposalV1Schema).max(4),
  facts: z.array(resolvedIntakeFactV1Schema).max(32),
  receipts: z.tuple([]),
  domainWrites: z.tuple([]),
}).strict();

export type DryRunProposalV1 = z.infer<typeof dryRunProposalV1Schema>;
export type ValidatedIntakePlanV1 = z.infer<typeof validatedIntakePlanV1Schema>;

const allowedFactFields = new Set([
  "gameDay", "localDate", "localStart", "localEnd", "localEndDate", "minutes", "kind", "subjectName", "chapterName",
  "sourceName", "correct", "wrong", "blank", "reportedTotal", "choices", "seconds", "interleaved", "title",
  "taskTitle", "requestedDueDate",
]);
const numericFactFields = new Set(["minutes", "correct", "wrong", "blank", "reportedTotal", "choices", "seconds"]);
type ResolvedFactCategoryV1 = z.infer<typeof resolvedIntakeFactV1Schema>["dataCategory"];
const factCategory: Record<string, ResolvedFactCategoryV1> = Object.fromEntries([...allowedFactFields].map((field) => [field, "agent_conversation"])) as Record<string, ResolvedFactCategoryV1>;

export interface ProposalValidationEnvironmentV1 extends IntakeDateEnvironmentV1 {
  observedAt: string;
}

function normalizedEqual(left: string, right: string): boolean {
  return normalizeForMatchingV1(left).toLocaleLowerCase() === normalizeForMatchingV1(right).toLocaleLowerCase();
}

function numericValueMatches(field: string, value: unknown, quote: string): boolean {
  if (!numericFactFields.has(field)) return true;
  if (typeof value !== "number" || !Number.isInteger(value)) return false;
  const numbers = [...normalizeForMatchingV1(quote).matchAll(/\d+/gu)].map((match) => Number(match[0]));
  if (!numbers.length) return false;
  return field === "reportedTotal" ? numbers.at(-1) === value : numbers[0] === value;
}

function explicitKindMatches(value: unknown, quote: string): boolean {
  if (typeof value !== "string") return false;
  const terms: Record<string, string[]> = {
    video: ["video", "lecture", "ویدیو", "ویدئو", "فیلم"],
    tests: ["test", "tests", "question", "questions", "آزمون", "تست", "سوال"],
    review: ["review", "revision", "مرور"],
    analysis: ["analysis", "analyze", "تحلیل"],
    forge: ["forge", "synthesis", "ترکیب", "ساخت"],
    other: ["other", "متفرقه", "سایر"],
  };
  const normalizedQuote = normalizeForMatchingV1(quote).toLocaleLowerCase();
  return (terms[value] ?? []).some((term) => normalizedQuote.includes(normalizeForMatchingV1(term).toLocaleLowerCase()));
}

function explicitInterleavedMatches(value: unknown, quote: string): boolean {
  if (typeof value !== "boolean") return false;
  const normalizedQuote = normalizeForMatchingV1(quote).toLocaleLowerCase();
  const positive = ["interleaved", "mixed practice", "ترکیبی", "درهم آمیخته", "درهم‌آمیخته"]
    .some((term) => normalizedQuote.includes(normalizeForMatchingV1(term).toLocaleLowerCase()));
  const negative = ["not interleaved", "separate practice", "جداگانه", "غیر ترکیبی", "غیرترکیبی"]
    .some((term) => normalizedQuote.includes(normalizeForMatchingV1(term).toLocaleLowerCase()));
  return value ? positive && !negative : negative;
}

function verifiedFacts(plan: AgentPlanV1, message: string, environment: ProposalValidationEnvironmentV1): {
  facts: z.infer<typeof resolvedIntakeFactV1Schema>[];
  conflict: boolean;
} {
  const facts: z.infer<typeof resolvedIntakeFactV1Schema>[] = [];
  const seen = new Map<string, string>();
  let conflict = false;
  for (const fact of plan.facts) {
    if (!allowedFactFields.has(fact.field) || !evidenceOccursInMessageV1(message, fact.evidenceQuote) || !numericValueMatches(fact.field, fact.value, fact.evidenceQuote)) {
      throw new Error("fact_evidence_invalid");
    }
    if (fact.field === "localStart" || fact.field === "localEnd") {
      const time = typeof fact.value === "string" ? fact.value : "";
      if (!extractExplicitClockTimesV1(fact.evidenceQuote).includes(time)) throw new Error("fact_time_invalid");
    }
    if (fact.field === "localDate" || fact.field === "gameDay" || fact.field === "localEndDate" || fact.field === "requestedDueDate") {
      const mention = resolveDateMentionV1(fact.evidenceQuote, environment);
      if (!mention || fact.value !== mention.calendarDate) throw new Error("fact_date_invalid");
    }
    if (["subjectName", "chapterName", "sourceName", "title", "taskTitle"].includes(fact.field) &&
      (typeof fact.value !== "string" || !normalizeForMatchingV1(fact.evidenceQuote).toLocaleLowerCase().includes(normalizeForMatchingV1(fact.value).toLocaleLowerCase()))) {
      throw new Error("fact_text_evidence_invalid");
    }
    if (fact.field === "kind" && !explicitKindMatches(fact.value, fact.evidenceQuote)) throw new Error("fact_kind_evidence_invalid");
    if (fact.field === "interleaved" && !explicitInterleavedMatches(fact.value, fact.evidenceQuote)) throw new Error("fact_interleaved_evidence_invalid");
    const key = fact.field;
    const fingerprint = canonicalJsonV1(fact.value);
    const prior = seen.get(key);
    if (prior && prior !== fingerprint) conflict = true;
    if (!prior) {
      seen.set(key, fingerprint);
      facts.push({
        field: fact.field, value: fact.value, provenance: "user_explicit", sourceRef: { kind: "user_message_quote", id: `quote-${facts.length + 1}` },
        evidenceQuote: fact.evidenceQuote, observedAt: environment.observedAt, dataCategory: factCategory[fact.field] ?? "agent_conversation",
        uncertainty: "none",
      });
    }
  }
  return { facts, conflict };
}

function allReadCandidates(reads: readonly AgentReadResolutionV1[], entityType: string) {
  return reads.flatMap((read) => read.toolId === "read.catalog_search" ? read.candidates.filter((candidate) => candidate.entityType === entityType) : []);
}

function matchingCandidates(input: {
  reads: readonly AgentReadResolutionV1[];
  entityType: string;
  mention: string | null;
  message: string;
}): ReturnType<typeof allReadCandidates> {
  const groundedReads = input.reads.filter((read) => read.toolId === "read.catalog_search" &&
    read.request?.toolId === "read.catalog_search" && evidenceOccursInMessageV1(input.message, read.request.input.query));
  const candidates = allReadCandidates(groundedReads, input.entityType);
  const needle = normalizeForMatchingV1(input.mention ?? "").toLocaleLowerCase();
  return candidates.filter((candidate) => {
    const names = [candidate.name, ...candidate.aliases].map((value) => normalizeForMatchingV1(value).toLocaleLowerCase());
    if (needle) return names.some((name) => name === needle || name.includes(needle) || needle.includes(name));
    return names.some((name) => normalizeForMatchingV1(input.message).toLocaleLowerCase().includes(name));
  });
}

function findFactValue(facts: readonly z.infer<typeof resolvedIntakeFactV1Schema>[], field: string): unknown {
  return facts.find((fact) => fact.field === field)?.value;
}

function addClarification(
  target: z.infer<typeof intakeClarificationV1Schema>[],
  code: z.infer<typeof clarificationCodeV1Schema>,
  fieldPath: string,
  promptKey = `clarify.${code}`,
  choices: Array<{ id: string; label: string }> = [],
): void {
  if (target.some((item) => item.code === code && item.fieldPath === fieldPath)) return;
  target.push(intakeClarificationV1Schema.parse({ code, fieldPath, promptKey, choices }));
}

function addDerivedFact(facts: z.infer<typeof resolvedIntakeFactV1Schema>[], field: string, value: string | number | boolean, environment: ProposalValidationEnvironmentV1, ref: string): void {
  facts.push(resolvedIntakeFactV1Schema.parse({ field, value, provenance: "deterministically_derived", sourceRef: { kind: "server_clock", id: ref },
    evidenceQuote: null, observedAt: environment.observedAt, dataCategory: field === "gameDay" || field === "localDate" ? "aggregates" : "agent_conversation", uncertainty: "none" }));
}

function factQuote(plan: AgentPlanV1, field: string, aliases: readonly string[] = []): string | null {
  const names = new Set([field, ...aliases]);
  return plan.facts.find((fact) => names.has(fact.field))?.evidenceQuote ?? null;
}

function messageDateForAction(action: AgentActionProposalV1, plan: AgentPlanV1, message: string, environment: ProposalValidationEnvironmentV1) {
  const quote = factQuote(plan, "localDate") ?? action.evidence.find((evidence) => ["localDate", "date"].includes(evidence.field))?.quote;
  const dateText = quote ?? message;
  const normalized = normalizeForMatchingV1(dateText).toLocaleLowerCase();
  if (/\bgame\s*day\b|روز\s*بازی/u.test(normalized) &&
      !/\blocal\s+date\b|\bcalendar\s+date\b|تاریخ\s+(?:محلی|تقویمی)/u.test(normalized)) return null;
  return resolveDateMentionV1(dateText, environment);
}

function resolveEntityForAction(input: {
  proposal: AgentActionProposalV1;
  entityType: "subject" | "chapter" | "test_source";
  reference: { entityType: "subject" | "chapter" | "test_source"; id: string } | undefined;
  mention: string | null;
  message: string;
  reads: readonly AgentReadResolutionV1[];
  facts: z.infer<typeof resolvedIntakeFactV1Schema>[];
  clarifications: z.infer<typeof intakeClarificationV1Schema>[];
  resolved: ResolvedEntityRefV1[];
}): "resolved" | "missing" | "ambiguous" | "hallucinated" | "incompatible" {
  const relevantReads = input.reads.filter((read) => read.toolId === "read.catalog_search" &&
    read.request?.toolId === "read.catalog_search" && evidenceOccursInMessageV1(input.message, read.request.input.query));
  const request = input.proposal;
  const candidates = matchingCandidates({ reads: relevantReads, entityType: input.entityType, mention: input.mention, message: input.message });
  const mention = input.mention;
  const matchingReads = relevantReads.filter((read) => read.toolId === "read.catalog_search" &&
    read.request?.toolId === "read.catalog_search" && read.request.input.entityType === input.entityType &&
    (!mention || normalizedEqual(read.request.input.query, mention)));
  if (!matchingReads.length || matchingReads.some((read) => !read.complete)) {
    addClarification(input.clarifications, "entity_selection", `${input.entityType}Ref`);
    return "missing";
  }
  if (input.reference && !candidates.some((candidate) => candidate.id === input.reference!.id)) return "hallucinated";
  if (candidates.length === 0) {
    addClarification(input.clarifications, "entity_not_found", `${input.entityType}Ref`);
    return "missing";
  }
  if (candidates.length > 1) {
    addClarification(input.clarifications, "entity_selection", `${input.entityType}Ref`, "clarify.entity_selection", candidates.slice(0, 10).map((candidate) => ({ id: candidate.id, label: candidate.name })));
    return "ambiguous";
  }
  const candidate = candidates[0]!;
  if (input.reference && candidate.id !== input.reference.id) return "hallucinated";
  if (input.entityType === "chapter") {
    const subjectRef = request.actionType === "mutation.focus.manual_log" || request.actionType === "mutation.tests.log" ? request.fields.subjectRef : undefined;
    const verifiedSubject = input.resolved.find((entity) => entity.entityType === "subject");
    if ((subjectRef && candidate.subjectId !== subjectRef.id) ||
        (verifiedSubject && candidate.subjectId !== verifiedSubject.id)) return "incompatible";
  }
  const resolvedEntity = resolvedEntityRefV1Schema.parse({ entityType: input.entityType, id: candidate.id, revision: candidate.revision });
  input.resolved.push(resolvedEntity);
  const value = input.entityType === "subject" ? input.mention ?? candidate.name : input.mention ?? candidate.name;
  input.facts.push(resolvedIntakeFactV1Schema.parse({ field: `${input.entityType}Ref`, value, provenance: "domain_verified",
    sourceRef: { kind: "domain_record", id: `${input.entityType}:${candidate.id}` }, evidenceQuote: null,
    observedAt: input.reads.find((read) => read.toolId === "read.catalog_search")?.observedAt ?? "1970-01-01T00:00:00.000Z",
    dataCategory: "course_refs", uncertainty: "none" }));
  return "resolved";
}

function numericFieldFromEvidence(action: AgentActionProposalV1, plan: AgentPlanV1, field: string, value: number | undefined): boolean {
  if (value === undefined) return true;
  const quote = action.evidence.find((item) => item.field === field)?.quote ?? factQuote(plan, field);
  return quote !== null && numericValueMatches(field, value, quote);
}

function validateAction(input: {
  proposalIndex: number;
  action: AgentActionProposalV1;
  plan: AgentPlanV1;
  message: string;
  reads: readonly AgentReadResolutionV1[];
  environment: ProposalValidationEnvironmentV1;
  planFacts: readonly z.infer<typeof resolvedIntakeFactV1Schema>[];
  factConflict: boolean;
}): DryRunProposalV1 {
  const { action, plan, message, reads, environment } = input;
  const clarifications: z.infer<typeof intakeClarificationV1Schema>[] = [];
  const facts = [...input.planFacts];
  const resolved: ResolvedEntityRefV1[] = [];
  let proposal = action;
  let rejected = false;
  const failAsRejected = () => { rejected = true; };

  for (const evidence of action.evidence) {
    if (!evidenceOccursInMessageV1(message, evidence.quote)) throw new Error("action_evidence_invalid");
  }
  if (input.factConflict) addClarification(clarifications, "conflicting_fact", "facts");

  if (action.actionType === "mutation.focus.manual_log") {
    const fields = { ...action.fields };
    if (fields.note) {
      const noteEvidence = action.evidence.find((evidence) => evidence.field === "note")?.quote;
      if (noteEvidence !== fields.note || !evidenceOccursInMessageV1(message, fields.note)) delete fields.note;
    }
    if (fields.kind !== undefined) {
      const kindQuote = factQuote(plan, "kind") ?? action.evidence.find((evidence) => evidence.field === "kind")?.quote ?? "";
      if (!explicitKindMatches(fields.kind, kindQuote)) delete fields.kind;
    }
    const localEndDateFact = findFactValue(input.planFacts, "localEndDate");
    if (fields.localEndDate === undefined && typeof localEndDateFact === "string") fields.localEndDate = localEndDateFact;
    const minuteFact = findFactValue(input.planFacts, "minutes");
    if (fields.minutes === undefined && typeof minuteFact === "number") fields.minutes = minuteFact;
    if (fields.minutes === undefined) {
      const duration = parseExplicitDurationMinutesV1(factQuote(plan, "minutes") ?? message);
      if (duration !== null && duration >= 1 && duration <= 600) {
        fields.minutes = duration;
        addDerivedFact(facts, "minutes", duration, environment, `explicit-duration:${duration}`);
      }
    }
    if (!numericFieldFromEvidence(action, plan, "minutes", fields.minutes)) throw new Error("action_numeric_evidence_invalid");
    if (fields.minutes === undefined) addClarification(clarifications, "duration_minutes", "minutes");

    const dateMention = messageDateForAction(action, plan, message, environment);
    const localDate = fields.localDate ?? (dateMention?.calendarDate ?? undefined);
    if (!localDate) addClarification(clarifications, "local_date", "localDate");
    if (fields.localDate !== undefined && !dateMention) addClarification(clarifications, "local_date", "localDate");
    if (fields.localDate !== undefined && dateMention && fields.localDate !== dateMention.calendarDate) {
      addClarification(clarifications, "conflicting_fact", "localDate");
    }
    if (localDate && fields.localDate === undefined) {
      fields.localDate = localDate;
      addDerivedFact(facts, "localDate", localDate, environment, `local-calendar-date:${localDate}`);
    }

    const timeEvidence = factQuote(plan, "localStart") ?? action.evidence.find((item) => item.field === "localStart")?.quote ?? "";
    let localStart = fields.localStart;
    const explicitTimes = extractExplicitClockTimesV1(timeEvidence || message);
    if (localStart && !explicitTimes.includes(localStart)) throw new Error("action_time_evidence_invalid");
    if (!localStart) {
      if (explicitTimes.length === 1) localStart = explicitTimes[0];
      else if (explicitTimes.length > 1) addClarification(clarifications, "local_start_time_or_interval", "localStart");
    }
    if (!localStart) addClarification(clarifications, "local_start_time_or_interval", "localStart");
    if (localStart && fields.localStart === undefined) fields.localStart = localStart;
    if (fields.localEnd) {
      const endEvidence = factQuote(plan, "localEnd") ?? action.evidence.find((item) => item.field === "localEnd")?.quote ?? message;
      if (!extractExplicitClockTimesV1(endEvidence).includes(fields.localEnd)) throw new Error("action_time_evidence_invalid");
    }
    if (fields.localEndDate) {
      const endDateEvidence = factQuote(plan, "localEndDate") ?? action.evidence.find((item) => item.field === "localEndDate")?.quote ?? "";
      const endDateMention = resolveDateMentionV1(endDateEvidence, environment);
      if (!endDateMention || fields.localEndDate !== endDateMention.calendarDate) addClarification(clarifications, "local_start_time_or_interval", "localEndDate");
    }

    if (localDate && localStart) {
      const start = resolveLocalWallTimeV1({ localDate, localTime: localStart, timeZone: environment.timeZone });
      if (start.kind === "ambiguous") addClarification(clarifications, "dst_ambiguous_time", "localStart");
      else if (start.kind === "nonexistent") addClarification(clarifications, "dst_nonexistent_time", "localStart");
      else if (start.kind === "invalid_timezone") addClarification(clarifications, "timezone_invalid", "timezone");
      else if (start.kind !== "resolved") addClarification(clarifications, "local_start_time_or_interval", "localStart");
      else {
        const computedGameDay = gameDayForResolvedStartV1({ startAt: start.instant, timeZone: environment.timeZone, rolloverHour: environment.rolloverHour });
        if (fields.gameDay !== undefined && fields.gameDay !== computedGameDay) addClarification(clarifications, "game_day_or_calendar_date", "gameDay");
        if (fields.gameDay === undefined) {
          fields.gameDay = computedGameDay;
          addDerivedFact(facts, "gameDay", computedGameDay, environment, `game-day:${computedGameDay}`);
        }
        if (fields.localEnd) {
          const endDate = fields.localEndDate ?? localDate;
          if (!fields.localEndDate && fields.localEnd <= localStart) {
            addClarification(clarifications, "local_start_time_or_interval", "localEndDate");
          } else {
            const end = resolveLocalWallTimeV1({ localDate: endDate, localTime: fields.localEnd, timeZone: environment.timeZone });
            if (end.kind === "ambiguous") addClarification(clarifications, "dst_ambiguous_time", "localEnd");
            else if (end.kind === "nonexistent") addClarification(clarifications, "dst_nonexistent_time", "localEnd");
            else if (end.kind === "invalid_timezone") addClarification(clarifications, "timezone_invalid", "timezone");
            else if (end.kind === "resolved") {
              const intervalMinutes = (Date.parse(end.instant) - Date.parse(start.instant)) / 60_000;
              if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 600) addClarification(clarifications, "unsupported_detail", "minutes");
              else if (fields.minutes !== undefined && fields.minutes !== intervalMinutes) addClarification(clarifications, "conflicting_fact", "minutes");
              else if (fields.minutes === undefined) {
                fields.minutes = intervalMinutes;
                addDerivedFact(facts, "minutes", intervalMinutes, environment, `time-interval:${start.instant}:${end.instant}`);
              }
            }
          }
        } else if (fields.minutes !== undefined) {
          const endAt = new Date(Date.parse(start.instant) + fields.minutes * 60_000);
          if (endAt.getTime() <= Date.parse(start.instant) || fields.minutes > 600) addClarification(clarifications, "unsupported_detail", "minutes");
        }
        const dayRead = reads.find((read) => read.toolId === "read.focus_sessions" && read.request?.toolId === "read.focus_sessions" &&
          read.request.input.includeActive === true && read.request.input.fromDay <= addDaysIso(computedGameDay, -1) && read.request.input.toDay >= addDaysIso(computedGameDay, 1));
        if (!dayRead || dayRead.toolId !== "read.focus_sessions") {
          addClarification(clarifications, "overlap_check_unavailable", "localStart");
        } else if (!dayRead.complete) {
          addClarification(clarifications, "overlap_check_incomplete", "localStart");
        } else {
          const endAt = new Date(Date.parse(start.instant) + (fields.minutes ?? 0) * 60_000);
          const hasOverlap = dayRead.records.some((record) => Date.parse(start.instant) < (record.endedAt === null ? Number.POSITIVE_INFINITY : Date.parse(record.endedAt)) && Date.parse(record.startedAt) < endAt.getTime());
          if (hasOverlap) addClarification(clarifications, "overlapping_focus_session", "localStart");
        }
      }
    } else if (fields.gameDay !== undefined) {
      addClarification(clarifications, "game_day_or_calendar_date", "gameDay");
    }

    const subjectName = typeof findFactValue(input.planFacts, "subjectName") === "string" ? String(findFactValue(input.planFacts, "subjectName")) : null;
    const chapterName = typeof findFactValue(input.planFacts, "chapterName") === "string" ? String(findFactValue(input.planFacts, "chapterName")) : null;
    if (fields.subjectRef || subjectName) {
      const entityStatus = resolveEntityForAction({ proposal: action, entityType: "subject", reference: fields.subjectRef, mention: subjectName, message, reads, facts, clarifications, resolved });
      if (entityStatus === "hallucinated" || entityStatus === "incompatible") failAsRejected();
      if (!fields.subjectRef && entityStatus === "resolved") {
        const verifiedSubject = [...resolved].reverse().find((entity) => entity.entityType === "subject");
        if (verifiedSubject) fields.subjectRef = { entityType: "subject", id: verifiedSubject.id };
      }
    }
    if (fields.chapterRef || chapterName) {
      const resolvedChapter = resolveEntityForAction({ proposal: { ...action, fields }, entityType: "chapter", reference: fields.chapterRef, mention: chapterName, message, reads, facts, clarifications, resolved });
      if (resolvedChapter === "hallucinated" || resolvedChapter === "incompatible") failAsRejected();
      if (!fields.chapterRef && resolvedChapter === "resolved") {
        const verifiedChapter = [...resolved].reverse().find((entity) => entity.entityType === "chapter");
        if (verifiedChapter) fields.chapterRef = { entityType: "chapter", id: verifiedChapter.id };
      }
    }
    const schema = agentActionProposalV1Schema.safeParse({ ...action, fields });
    if (!schema.success) throw new Error("proposal_fields_invalid");
    proposal = schema.data;
  } else if (action.actionType === "mutation.tests.log") {
    const fields = { ...action.fields };
    const dayQuote = factQuote(plan, "gameDay") ?? action.evidence.find((evidence) => evidence.field === "gameDay" || evidence.field === "date")?.quote ?? message;
    const resolvedGameDay = resolveGameDayMentionV1(dayQuote, environment);
    const gameDay = fields.gameDay ?? resolvedGameDay ?? undefined;
    if (!gameDay) addClarification(clarifications, "game_day_or_calendar_date", "gameDay");
    if (fields.gameDay !== undefined && !resolvedGameDay) addClarification(clarifications, "game_day_or_calendar_date", "gameDay");
    if (fields.gameDay && resolvedGameDay && fields.gameDay !== resolvedGameDay) addClarification(clarifications, "game_day_or_calendar_date", "gameDay");
    if (gameDay && !fields.gameDay) {
      fields.gameDay = gameDay;
      addDerivedFact(facts, "gameDay", gameDay, environment, `reported-game-day:${gameDay}`);
    }

    const numericFields = ["correct", "wrong", "blank", "reportedTotal", "choices", "seconds"] as const;
    if (fields.note) {
      const noteEvidence = action.evidence.find((evidence) => evidence.field === "note")?.quote;
      if (noteEvidence !== fields.note || !evidenceOccursInMessageV1(message, fields.note)) delete fields.note;
    }
    if (fields.interleaved !== undefined) {
      const interleavedQuote = factQuote(plan, "interleaved") ?? action.evidence.find((evidence) => evidence.field === "interleaved")?.quote ?? "";
      if (!explicitInterleavedMatches(fields.interleaved, interleavedQuote)) delete fields.interleaved;
    }
    for (const field of numericFields) {
      const value = fields[field];
      if (value !== undefined && !numericFieldFromEvidence(action, plan, field, value)) throw new Error("action_numeric_evidence_invalid");
      const factValue = findFactValue(input.planFacts, field);
      if (value === undefined && typeof factValue === "number") fields[field] = factValue;
    }
    const counts = { correct: fields.correct, wrong: fields.wrong, blank: fields.blank };
    const missingCountKeys = (["correct", "wrong", "blank"] as const).filter((field) => counts[field] === undefined);
    if (missingCountKeys.length === 1 && fields.reportedTotal !== undefined) {
      const missing = missingCountKeys[0]!;
      const sum = (counts.correct ?? 0) + (counts.wrong ?? 0) + (counts.blank ?? 0);
      const derived = fields.reportedTotal - sum;
      if (derived >= 0 && derived <= 1000) {
        fields[missing] = derived;
        addDerivedFact(facts, missing, derived, environment, `test-count-arithmetic:${fields.reportedTotal}`);
      }
    }
    const stillMissingCounts = (["correct", "wrong", "blank"] as const).filter((field) => fields[field] === undefined);
    if (stillMissingCounts.length > 0) addClarification(clarifications, "wrong_blank_breakdown", stillMissingCounts.join(","));
    if (fields.choices === undefined) addClarification(clarifications, "test_choices", "choices");
    if (fields.correct !== undefined && fields.wrong !== undefined && fields.blank !== undefined) {
      const count = fields.correct + fields.wrong + fields.blank;
      if (count < 1 || count > 1000 || (fields.reportedTotal !== undefined && count !== fields.reportedTotal)) {
        addClarification(clarifications, "test_count_arithmetic", "correct,wrong,blank");
      }
    }
    if (fields.gameDay) {
      const testRead = reads.find((read) => read.toolId === "read.tests_day" && read.request?.toolId === "read.tests_day" && read.request.input.gameDay === fields.gameDay);
      if (!testRead || testRead.toolId !== "read.tests_day") {
        addClarification(clarifications, "possible_duplicate_test", "gameDay");
      } else if (!testRead.complete) addClarification(clarifications, "overlap_check_incomplete", "gameDay");
      else if (fields.sourceRef && fields.correct !== undefined && fields.wrong !== undefined && fields.blank !== undefined &&
        testRead.records.some((record) => record.sourceId === fields.sourceRef!.id && record.correct === fields.correct && record.wrong === fields.wrong && record.blank === fields.blank)) {
        addClarification(clarifications, "possible_duplicate_test", "sourceRef");
      }
    }

    const sourceName = typeof findFactValue(input.planFacts, "sourceName") === "string" ? String(findFactValue(input.planFacts, "sourceName")) : null;
    if (fields.sourceRef || sourceName) {
      const resolvedSource = resolveEntityForAction({ proposal: action, entityType: "test_source", reference: fields.sourceRef, mention: sourceName, message, reads, facts, clarifications, resolved });
      if (resolvedSource === "hallucinated" || resolvedSource === "incompatible") failAsRejected();
      if (!fields.sourceRef && resolvedSource === "resolved") {
        const verifiedSource = [...resolved].reverse().find((entity) => entity.entityType === "test_source");
        if (verifiedSource) fields.sourceRef = { entityType: "test_source", id: verifiedSource.id };
      }
    }
    const subjectName = typeof findFactValue(input.planFacts, "subjectName") === "string" ? String(findFactValue(input.planFacts, "subjectName")) : null;
    if (fields.subjectRef || subjectName) {
      const resolvedSubject = resolveEntityForAction({ proposal: { ...action, fields }, entityType: "subject", reference: fields.subjectRef, mention: subjectName, message, reads, facts, clarifications, resolved });
      if (resolvedSubject === "hallucinated" || resolvedSubject === "incompatible") failAsRejected();
      if (!fields.subjectRef && resolvedSubject === "resolved") {
        const verifiedSubject = [...resolved].reverse().find((entity) => entity.entityType === "subject");
        if (verifiedSubject) fields.subjectRef = { entityType: "subject", id: verifiedSubject.id };
      }
    }
    const chapterName = typeof findFactValue(input.planFacts, "chapterName") === "string" ? String(findFactValue(input.planFacts, "chapterName")) : null;
    if (fields.chapterRef || chapterName) {
      const resolvedChapter = resolveEntityForAction({ proposal: { ...action, fields }, entityType: "chapter", reference: fields.chapterRef, mention: chapterName, message, reads, facts, clarifications, resolved });
      if (resolvedChapter === "hallucinated" || resolvedChapter === "incompatible") failAsRejected();
      if (!fields.chapterRef && resolvedChapter === "resolved") {
        const verifiedChapter = [...resolved].reverse().find((entity) => entity.entityType === "chapter");
        if (verifiedChapter) fields.chapterRef = { entityType: "chapter", id: verifiedChapter.id };
      }
    }
    const schema = agentActionProposalV1Schema.safeParse({ ...action, fields });
    if (!schema.success) throw new Error("proposal_fields_invalid");
    proposal = schema.data;
  } else {
    const titleFact = findFactValue(input.planFacts, "title") ?? findFactValue(input.planFacts, "taskTitle");
    const title = action.fields.title ?? (typeof titleFact === "string" ? titleFact : undefined);
    if (title && !evidenceOccursInMessageV1(message, title)) throw new Error("action_title_evidence_invalid");
    if (!title && typeof titleFact !== "string") addClarification(clarifications, "unsupported_detail", "title");
    const requestedDueDate = findFactValue(input.planFacts, "requestedDueDate");
    if (requestedDueDate !== undefined) addClarification(clarifications, "task_due_date_unsupported", "user_accepts_title_only");
    const tasks = reads.find((read) => read.toolId === "read.personal_tasks" && read.request?.toolId === "read.personal_tasks" && (read.request.input.status ?? "open") === "open");
    if (!tasks || tasks.toolId !== "read.personal_tasks") addClarification(clarifications, "possible_duplicate_task", "title");
    else if (!tasks.complete) addClarification(clarifications, "overlap_check_incomplete", "title");
    else if (title && tasks.records.some((record) => normalizedEqual(record.title, title))) addClarification(clarifications, "possible_duplicate_task", "title");
    if (title && typeof titleFact === "string" && !normalizedEqual(title, titleFact)) addClarification(clarifications, "conflicting_fact", "title");
    const schema = agentActionProposalV1Schema.safeParse({ ...action, fields: { title } });
    if (!schema.success) throw new Error("proposal_fields_invalid");
    proposal = schema.data;
  }

  const status: DryRunProposalV1["status"] = rejected ? "rejected" : clarifications.length > 0 ? "clarification_required" : "ready_for_review";
  if (status === "rejected") clarifications.splice(0, clarifications.length);
  const parsedProposal = agentActionProposalV1Schema.safeParse(proposal);
  if (!parsedProposal.success) throw new Error("proposal_output_invalid");
  return dryRunProposalV1Schema.parse({ proposalIndex: input.proposalIndex, proposal: parsedProposal.data, status, facts, resolvedEntities: resolved, clarifications });
}

export function validateUntrustedAgentPlanV1(input: {
  output: unknown;
  message: string;
  reads: readonly AgentReadResolutionV1[];
  environment: ProposalValidationEnvironmentV1;
}): ValidatedIntakePlanV1 {
  const output = z.object({ envelopeVersion: z.literal(1), kind: z.literal("untrusted_model_proposal"), plan: agentPlanV1Schema }).strict().safeParse(input.output);
  if (!output.success) throw new Error("proposal_schema_invalid");
  const plan = output.data.plan;
  const parsedReads = z.array(agentReadResolutionV1Schema).max(8).parse(input.reads);
  const verified = verifiedFacts(plan, input.message, input.environment);
  const uniqueActions = new Map<string, AgentActionProposalV1>();
  for (const action of plan.actionProposals) uniqueActions.set(canonicalJsonV1(action), action);
  const actions = [...uniqueActions.values()].slice(0, 4);
  const proposals = actions.map((action, index) => validateAction({
    proposalIndex: index, action, plan, message: input.message, reads: parsedReads, environment: input.environment,
    planFacts: verified.facts, factConflict: verified.conflict,
  }));
  const intents = proposals.length
    ? [...new Set(proposals.map((proposal) => proposal.proposal.actionType === "mutation.focus.manual_log" ? "focus.log" : proposal.proposal.actionType === "mutation.tests.log" ? "test.log" : "personal_task.create"))]
    : [parsedReads.length ? "read_only" : "unsupported"];
  return validatedIntakePlanV1Schema.parse({ schemaVersion: 1, intents, proposals, facts: verified.facts, receipts: [], domainWrites: [] });
}

export function parsePlannerOutputV1(output: unknown): AgentPlanV1 {
  const envelope = z.object({ envelopeVersion: z.literal(1), kind: z.literal("untrusted_model_proposal"), plan: agentPlanV1Schema }).strict().parse(output);
  return envelope.plan;
}
