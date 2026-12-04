import { describe, expect, it } from "vitest";
import { validateUntrustedAgentPlanV1 } from "@/agent/intake/proposal.v1";
import type { AgentReadResolutionV1 } from "@/agent/intake/reads.v1";

const environment = { now: "2026-12-04T10:00:00.000Z", timeZone: "Asia/Tehran", rolloverHour: 4, observedAt: "2026-12-04T10:00:00.000Z" };
const sourceRef = (entityType: "focus_session", id: string, revision: string | null = null) => ({ entityType, id, revision });

function focusRead(records: Extract<AgentReadResolutionV1, { toolId: "read.focus_sessions" }>["records"] = [], fromDay = "2026-12-02", toDay = "2026-12-04"): AgentReadResolutionV1 {
  return {
    schemaVersion: 1, toolId: "read.focus_sessions", observedAt: environment.now, complete: true,
    request: { toolId: "read.focus_sessions", input: { fromDay, toDay, includeActive: true } }, records,
  };
}

function subjectRead(id = "subject-physics"): AgentReadResolutionV1 {
  return {
    schemaVersion: 1, toolId: "read.catalog_search", observedAt: environment.now, complete: true,
    request: { toolId: "read.catalog_search", input: { entityType: "subject", query: "physics", limit: 10 } },
    candidates: [{ entityType: "subject", id, name: "Physics", aliases: ["physics"], subjectId: id, choices: null, revision: "revision-1" }],
  };
}

function envelope(message: string, plan: Record<string, unknown>) {
  return { envelopeVersion: 1, kind: "untrusted_model_proposal", plan: { schemaVersion: 1, responseText: "untrusted display prose", facts: [], readRequests: [], ...plan } };
}

describe("strict A1.2 proposal grounding", () => {
  it("resolves a bilingual focus log and a current entity from owner-scoped reads", () => {
    const message = "I studied physics on 2026-12-03 from 10:00 to 10:45, 45 minutes.";
    const output = envelope(message, {
      facts: [
        { field: "localDate", value: "2026-12-03", evidenceQuote: "2026-12-03" },
        { field: "localStart", value: "10:00", evidenceQuote: "from 10:00 to 10:45" },
        { field: "localEnd", value: "10:45", evidenceQuote: "from 10:00 to 10:45" },
        { field: "minutes", value: 45, evidenceQuote: "45 minutes" },
        { field: "subjectName", value: "physics", evidenceQuote: "physics" },
      ],
      actionProposals: [{ actionType: "mutation.focus.manual_log", fields: {
        localDate: "2026-12-03", localStart: "10:00", localEnd: "10:45", minutes: 45,
        subjectRef: { entityType: "subject", id: "subject-physics" },
      }, evidence: [
        { field: "localDate", quote: "2026-12-03" },
        { field: "localStart", quote: "from 10:00 to 10:45" },
        { field: "minutes", quote: "45 minutes" },
      ], missingRequiredFields: [] }],
    });
    const result = validateUntrustedAgentPlanV1({ output, message, reads: [focusRead(), subjectRead()], environment });
    expect(result.intents).toEqual(["focus.log"]);
    expect(result.proposals[0]?.status).toBe("ready_for_review");
    expect(result.proposals[0]?.resolvedEntities).toContainEqual({ entityType: "subject", id: "subject-physics", revision: "revision-1" });
    expect(result.receipts).toEqual([]);
    expect(result.domainWrites).toEqual([]);
  });

  it("preserves Persian digits and resolves mixed-script entity names without changing the user message", () => {
    const message = "امروز فیزیک ۴۵ دقیقه از ساعت ۱۰:۰۰ تا ۱۰:۴۵";
    const output = envelope(message, {
      facts: [
        { field: "localDate", value: "2026-12-04", evidenceQuote: "امروز" },
        { field: "localStart", value: "10:00", evidenceQuote: "ساعت ۱۰:۰۰ تا ۱۰:۴۵" },
        { field: "localEnd", value: "10:45", evidenceQuote: "۱۰:۰۰ تا ۱۰:۴۵" },
        { field: "minutes", value: 45, evidenceQuote: "۴۵ دقیقه" },
        { field: "subjectName", value: "فیزیک", evidenceQuote: "فیزیک" },
      ],
      actionProposals: [{ actionType: "mutation.focus.manual_log", fields: {
        localDate: "2026-12-04", localStart: "10:00", localEnd: "10:45", minutes: 45,
      }, evidence: [
        { field: "localDate", quote: "امروز" },
        { field: "localStart", quote: "ساعت ۱۰:۰۰ تا ۱۰:۴۵" },
        { field: "minutes", quote: "۴۵ دقیقه" },
      ], missingRequiredFields: [] }],
    });
    const catalog: AgentReadResolutionV1 = { schemaVersion: 1, toolId: "read.catalog_search", observedAt: environment.now, complete: true,
      request: { toolId: "read.catalog_search", input: { entityType: "subject", query: "فیزیک", limit: 10 } },
      candidates: [{ entityType: "subject", id: "subject-physics", name: "فیزیک", aliases: ["Physics"], subjectId: "subject-physics", choices: null, revision: "revision-2" }] };
    const result = validateUntrustedAgentPlanV1({ output, message, reads: [focusRead([], "2026-12-03", "2026-12-05"), catalog], environment });
    expect(result.proposals[0]?.status).toBe("ready_for_review");
    expect(result.proposals[0]?.proposal.actionType).toBe("mutation.focus.manual_log");
    if (result.proposals[0]?.proposal.actionType === "mutation.focus.manual_log") expect(result.proposals[0].proposal.fields.subjectRef?.id).toBe("subject-physics");
    expect(message).toBe("امروز فیزیک ۴۵ دقیقه از ساعت ۱۰:۰۰ تا ۱۰:۴۵");
  });

  it("grounds two intents from one Persian and English message without adding writes", () => {
    const message = "امروز فیزیک ۴۵ دقیقه از ساعت ۱۰:۰۰ تا ۱۰:۴۵. I also logged 10 biology questions today: 6 correct, 3 wrong, 1 blank; 4 choices.";
    const output = envelope(message, {
      facts: [
        { field: "localDate", value: "2026-12-04", evidenceQuote: "امروز" },
        { field: "localStart", value: "10:00", evidenceQuote: "از ساعت ۱۰:۰۰ تا ۱۰:۴۵" },
        { field: "localEnd", value: "10:45", evidenceQuote: "۱۰:۰۰ تا ۱۰:۴۵" },
        { field: "minutes", value: 45, evidenceQuote: "۴۵ دقیقه" },
        { field: "gameDay", value: "2026-12-04", evidenceQuote: "today" },
        { field: "subjectName", value: "فیزیک", evidenceQuote: "فیزیک" },
      ],
      actionProposals: [
        { actionType: "mutation.focus.manual_log", fields: {
          localDate: "2026-12-04", localStart: "10:00", localEnd: "10:45", minutes: 45,
          subjectRef: { entityType: "subject", id: "subject-physics" },
        }, evidence: [
          { field: "localDate", quote: "امروز" }, { field: "localStart", quote: "از ساعت ۱۰:۰۰ تا ۱۰:۴۵" },
          { field: "minutes", quote: "۴۵ دقیقه" }, { field: "subjectName", quote: "فیزیک" },
        ], missingRequiredFields: [] },
        { actionType: "mutation.tests.log", fields: {
          gameDay: "2026-12-04", reportedTotal: 10, correct: 6, wrong: 3, blank: 1, choices: 4,
        }, evidence: [
          { field: "gameDay", quote: "today" }, { field: "reportedTotal", quote: "10 biology questions" }, { field: "correct", quote: "6 correct" },
          { field: "wrong", quote: "3 wrong" }, { field: "blank", quote: "1 blank" }, { field: "choices", quote: "4 choices" },
        ], missingRequiredFields: [] },
      ],
    });
    const catalog: AgentReadResolutionV1 = { schemaVersion: 1, toolId: "read.catalog_search", observedAt: environment.now, complete: true,
      request: { toolId: "read.catalog_search", input: { entityType: "subject", query: "فیزیک", limit: 10 } },
      candidates: [{ entityType: "subject", id: "subject-physics", name: "فیزیک", aliases: ["Physics"],
        subjectId: "subject-physics", choices: null, revision: "revision-2" }] };
    const tests: AgentReadResolutionV1 = { schemaVersion: 1, toolId: "read.tests_day", observedAt: environment.now, complete: true,
      request: { toolId: "read.tests_day", input: { gameDay: "2026-12-04" } }, records: [] };
    const result = validateUntrustedAgentPlanV1({ output, message,
      reads: [focusRead([], "2026-12-03", "2026-12-05"), catalog, tests], environment });
    expect(result.intents).toEqual(["focus.log", "test.log"]);
    expect(result.proposals.map((proposal) => proposal.status)).toEqual(["ready_for_review", "ready_for_review"]);
    expect(result.receipts).toEqual([]);
    expect(result.domainWrites).toEqual([]);
  });

  it("asks before using a model-selected entity ID that is not in the local candidate set", () => {
    const message = "I studied physics on 2026-12-03 from 10:00 to 10:45, 45 minutes.";
    const output = envelope(message, {
      facts: [
        { field: "localDate", value: "2026-12-03", evidenceQuote: "2026-12-03" },
        { field: "localStart", value: "10:00", evidenceQuote: "10:00" },
        { field: "minutes", value: 45, evidenceQuote: "45 minutes" },
        { field: "subjectName", value: "physics", evidenceQuote: "physics" },
      ],
      actionProposals: [{ actionType: "mutation.focus.manual_log", fields: {
        localDate: "2026-12-03", localStart: "10:00", minutes: 45,
        subjectRef: { entityType: "subject", id: "foreign-subject" },
      }, evidence: [
        { field: "localDate", quote: "2026-12-03" },
        { field: "localStart", quote: "10:00" },
        { field: "minutes", quote: "45 minutes" },
      ], missingRequiredFields: [] }],
    });
    const result = validateUntrustedAgentPlanV1({ output, message, reads: [focusRead(), subjectRead()], environment });
    expect(result.proposals[0]?.status).toBe("rejected");
    expect(result.proposals[0]?.resolvedEntities).toEqual([]);
  });

  it("uses arithmetic only when exactly one test count is missing and asks on explicit calendar/Game Day ambiguity", () => {
    const message = "Today I solved 10 questions from biology: 6 correct, 3 wrong; 4 choices.";
    const gameDay = "2026-12-04";
    const output = envelope(message, { actionProposals: [{ actionType: "mutation.tests.log", fields: {
      reportedTotal: 10, correct: 6, wrong: 3, choices: 4,
    }, evidence: [
      { field: "reportedTotal", quote: "10 questions" },
      { field: "correct", quote: "6 correct" },
      { field: "wrong", quote: "3 wrong" },
      { field: "choices", quote: "4 choices" },
    ], missingRequiredFields: ["blank"] }] });
    const read: AgentReadResolutionV1 = { schemaVersion: 1, toolId: "read.tests_day", observedAt: environment.now, complete: true,
      request: { toolId: "read.tests_day", input: { gameDay } }, records: [] };
    const result = validateUntrustedAgentPlanV1({ output, message, reads: [read], environment });
    expect(result.proposals[0]?.status).toBe("ready_for_review");
    expect(result.proposals[0]?.proposal.actionType).toBe("mutation.tests.log");
    if (result.proposals[0]?.proposal.actionType === "mutation.tests.log") expect(result.proposals[0].proposal.fields.blank).toBe(1);

    const ambiguousMessage = "I solved 10 questions on 2026-12-03: 8 correct, 2 wrong, 0 blank; 4 choices.";
    const ambiguous = envelope(ambiguousMessage, { actionProposals: [{ actionType: "mutation.tests.log", fields: {
      reportedTotal: 10, correct: 8, wrong: 2, blank: 0, choices: 4,
    }, evidence: [{ field: "reportedTotal", quote: "10 questions" }, { field: "correct", quote: "8 correct" }, { field: "wrong", quote: "2 wrong" }, { field: "blank", quote: "0 blank" }, { field: "choices", quote: "4 choices" }], missingRequiredFields: [] }] });
    const ambiguousResult = validateUntrustedAgentPlanV1({ output: ambiguous, message: ambiguousMessage, reads: [], environment });
    expect(ambiguousResult.proposals[0]?.status).toBe("clarification_required");
    expect(ambiguousResult.proposals[0]?.clarifications.some((item) => item.code === "game_day_or_calendar_date")).toBe(true);
  });

  it("asks about overlapping focus sessions, DST ambiguity, and missing duration", () => {
    const message = "I studied physics on 2026-12-03 from 10:00 for 45 minutes.";
    const output = envelope(message, { facts: [
      { field: "localDate", value: "2026-12-03", evidenceQuote: "2026-12-03" },
      { field: "localStart", value: "10:00", evidenceQuote: "10:00" },
      { field: "minutes", value: 45, evidenceQuote: "45 minutes" },
    ], actionProposals: [{ actionType: "mutation.focus.manual_log", fields: { localDate: "2026-12-03", localStart: "10:00", minutes: 45 },
      evidence: [{ field: "localDate", quote: "2026-12-03" }, { field: "localStart", quote: "10:00" }, { field: "minutes", quote: "45 minutes" }], missingRequiredFields: [] }] });
    const start = "2026-12-03T06:45:00.000Z";
    const runningRead = focusRead([{ sourceRef: sourceRef("focus_session", "session-1", "revision-1"), gameDay: "2026-12-03",
      startedAt: start, endedAt: null, minutes: null, status: "running", kind: "analysis" }]);
    const overlap = validateUntrustedAgentPlanV1({ output, message, reads: [runningRead], environment });
    expect(overlap.proposals[0]?.clarifications.some((item) => item.code === "overlapping_focus_session")).toBe(true);

    const missingRead = validateUntrustedAgentPlanV1({ output: envelope("I studied on 2026-12-03 at 10:00", { actionProposals: [{
      actionType: "mutation.focus.manual_log", fields: { localDate: "2026-12-03", localStart: "10:00" }, evidence: [
        { field: "localDate", quote: "2026-12-03" }, { field: "localStart", quote: "10:00" },
      ], missingRequiredFields: ["minutes"],
    }] }), message: "I studied on 2026-12-03 at 10:00", reads: [], environment });
    expect(missingRead.proposals[0]?.clarifications.some((item) => item.code === "duration_minutes")).toBe(true);
    expect(missingRead.proposals[0]?.clarifications.some((item) => item.code === "overlap_check_unavailable")).toBe(true);
  });

  it("asks for a start time and a complete test breakdown instead of inferring either", () => {
    const focusMessage = "I studied physics on 2026-12-03 for 45 minutes.";
    const focusOutput = envelope(focusMessage, { facts: [
      { field: "localDate", value: "2026-12-03", evidenceQuote: "2026-12-03" },
      { field: "minutes", value: 45, evidenceQuote: "45 minutes" },
    ], actionProposals: [{ actionType: "mutation.focus.manual_log", fields: { localDate: "2026-12-03", minutes: 45 }, evidence: [
      { field: "localDate", quote: "2026-12-03" }, { field: "minutes", quote: "45 minutes" },
    ], missingRequiredFields: ["localStart"] }] });
    const focus = validateUntrustedAgentPlanV1({ output: focusOutput, message: focusMessage,
      reads: [focusRead([], "2026-12-03", "2026-12-04")], environment });
    expect(focus.proposals[0]?.status).toBe("clarification_required");
    expect(focus.proposals[0]?.proposal.actionType === "mutation.focus.manual_log" && focus.proposals[0].proposal.fields.localStart).toBeUndefined();
    expect(focus.proposals[0]?.clarifications.some((item) => item.code === "local_start_time_or_interval")).toBe(true);

    const testMessage = "Today I solved 10 questions: 6 correct; 4 choices.";
    const testOutput = envelope(testMessage, { actionProposals: [{ actionType: "mutation.tests.log", fields: {
      reportedTotal: 10, correct: 6, choices: 4,
    }, evidence: [
      { field: "reportedTotal", quote: "10 questions" }, { field: "correct", quote: "6 correct" }, { field: "choices", quote: "4 choices" },
    ], missingRequiredFields: ["wrong", "blank"] }] });
    const test = validateUntrustedAgentPlanV1({ output: testOutput, message: testMessage, reads: [{
      schemaVersion: 1, toolId: "read.tests_day", observedAt: environment.now, complete: true,
      request: { toolId: "read.tests_day", input: { gameDay: "2026-12-04" } }, records: [],
    }], environment });
    expect(test.proposals[0]?.status).toBe("clarification_required");
    expect(test.proposals[0]?.proposal.actionType === "mutation.tests.log" && test.proposals[0].proposal.fields.wrong).toBeUndefined();
    expect(test.proposals[0]?.proposal.actionType === "mutation.tests.log" && test.proposals[0].proposal.fields.blank).toBeUndefined();
    expect(test.proposals[0]?.clarifications.some((item) => item.code === "wrong_blank_breakdown")).toBe(true);
  });

  it("asks when explicit facts conflict or multiple catalog entities match", () => {
    const message = "I studied biology on 2026-12-03 from 10:00 for 45 minutes, or 60 minutes.";
    const conflicting = envelope(message, { facts: [
      { field: "localDate", value: "2026-12-03", evidenceQuote: "2026-12-03" },
      { field: "localStart", value: "10:00", evidenceQuote: "10:00" },
      { field: "minutes", value: 45, evidenceQuote: "45 minutes" },
      { field: "minutes", value: 60, evidenceQuote: "60 minutes" },
    ], actionProposals: [{ actionType: "mutation.focus.manual_log", fields: {
      localDate: "2026-12-03", localStart: "10:00", minutes: 45,
    }, evidence: [
      { field: "localDate", quote: "2026-12-03" }, { field: "localStart", quote: "10:00" }, { field: "minutes", quote: "45 minutes" },
    ], missingRequiredFields: [] }] });
    const conflict = validateUntrustedAgentPlanV1({ output: conflicting, message,
      reads: [focusRead([], "2026-12-03", "2026-12-04")], environment });
    expect(conflict.proposals[0]?.clarifications.some((item) => item.code === "conflicting_fact")).toBe(true);

    const ambiguousMessage = "I studied biology on 2026-12-03 from 10:00 for 45 minutes.";
    const ambiguousOutput = envelope(ambiguousMessage, { facts: [
      { field: "localDate", value: "2026-12-03", evidenceQuote: "2026-12-03" },
      { field: "localStart", value: "10:00", evidenceQuote: "10:00" },
      { field: "minutes", value: 45, evidenceQuote: "45 minutes" },
      { field: "subjectName", value: "biology", evidenceQuote: "biology" },
    ], actionProposals: [{ actionType: "mutation.focus.manual_log", fields: {
      localDate: "2026-12-03", localStart: "10:00", minutes: 45,
    }, evidence: [
      { field: "localDate", quote: "2026-12-03" }, { field: "localStart", quote: "10:00" }, { field: "minutes", quote: "45 minutes" },
    ], missingRequiredFields: [] }] });
    const ambiguousCatalog: AgentReadResolutionV1 = { schemaVersion: 1, toolId: "read.catalog_search", observedAt: environment.now,
      complete: true, request: { toolId: "read.catalog_search", input: { entityType: "subject", query: "biology", limit: 10 } },
      candidates: [
        { entityType: "subject", id: "biology-a", name: "Biology A", aliases: ["biology"], subjectId: "biology-a", choices: null, revision: "revision-a" },
        { entityType: "subject", id: "biology-b", name: "Biology B", aliases: ["biology"], subjectId: "biology-b", choices: null, revision: "revision-b" },
      ] };
    const ambiguous = validateUntrustedAgentPlanV1({ output: ambiguousOutput, message: ambiguousMessage,
      reads: [focusRead([], "2026-12-03", "2026-12-04"), ambiguousCatalog], environment });
    expect(ambiguous.proposals[0]?.status).toBe("clarification_required");
    expect(ambiguous.proposals[0]?.resolvedEntities).toEqual([]);
    expect(ambiguous.proposals[0]?.clarifications.find((item) => item.code === "entity_selection")?.choices).toHaveLength(2);
  });

  it("grounds count roles and explicit duration units in English, Persian, and mixed-language evidence", () => {
    const message = "I studied on 2026-12-03 at 10:00 for 2 hours.";
    const hourPlan = envelope(message, { facts: [
      { field: "localDate", value: "2026-12-03", evidenceQuote: "2026-12-03" },
      { field: "localStart", value: "10:00", evidenceQuote: "10:00" },
      { field: "minutes", value: 120, evidenceQuote: "2 hours" },
    ], actionProposals: [{ actionType: "mutation.focus.manual_log", fields: { localDate: "2026-12-03", localStart: "10:00", minutes: 120 },
      evidence: [{ field: "localDate", quote: "2026-12-03" }, { field: "localStart", quote: "10:00" }, { field: "minutes", quote: "2 hours" }], missingRequiredFields: [] }] });
    const focus = validateUntrustedAgentPlanV1({ output: hourPlan, message, reads: [focusRead()], environment });
    expect(focus.proposals[0]?.status).toBe("ready_for_review");
    expect(focus.proposals[0]?.facts.find((fact) => fact.field === "minutes")).toMatchObject({ value: 120, provenance: "user_explicit" });

    const persianMessage = "۱۰ سؤال زیست: ۶ غلط، ۳ درست، ۱ نزده؛ ۴ گزینه.";
    const persianTest = envelope(persianMessage, { actionProposals: [{ actionType: "mutation.tests.log", fields: {
      reportedTotal: 10, correct: 3, wrong: 6, blank: 1, choices: 4,
    }, evidence: [
      { field: "reportedTotal", quote: "۱۰ سؤال" }, { field: "correct", quote: "۳ درست" }, { field: "wrong", quote: "۶ غلط" },
      { field: "blank", quote: "۱ نزده" }, { field: "choices", quote: "۴ گزینه" },
    ], missingRequiredFields: [] }] });
    const tests: AgentReadResolutionV1 = { schemaVersion: 1, toolId: "read.tests_day", observedAt: environment.now, complete: true,
      request: { toolId: "read.tests_day", input: { gameDay: "2026-12-04" } }, records: [] };
    const counts = validateUntrustedAgentPlanV1({ output: persianTest, message: persianMessage, reads: [tests], environment });
    expect(counts.proposals[0]?.status).toBe("clarification_required");
    expect(counts.proposals[0]?.clarifications.some((item) => item.code === "game_day_or_calendar_date")).toBe(true);

    const mixedMessage = "امروز ۱۰ سؤال biology: 6 correct, ۳ غلط, ۱ blank; 4 options.";
    const mixedPlan = envelope(mixedMessage, { actionProposals: [{ actionType: "mutation.tests.log", fields: {
      reportedTotal: 10, correct: 6, wrong: 3, blank: 1, choices: 4,
    }, evidence: [
      { field: "reportedTotal", quote: "۱۰ سؤال" }, { field: "correct", quote: "6 correct" }, { field: "wrong", quote: "۳ غلط" },
      { field: "blank", quote: "۱ blank" }, { field: "choices", quote: "4 options" },
    ], missingRequiredFields: [] }] });
    const mixed = validateUntrustedAgentPlanV1({ output: mixedPlan, message: mixedMessage, reads: [tests], environment });
    expect(mixed.proposals[0]?.proposal.actionType === "mutation.tests.log" && mixed.proposals[0].proposal.fields.correct).toBe(6);
    expect(mixed.proposals[0]?.proposal.actionType === "mutation.tests.log" && mixed.proposals[0].proposal.fields.wrong).toBe(3);
  });

  it("rejects role-swapped, negated, hypothetical, and unit-mismatched numeric claims", () => {
    const outputFor = (message: string, correctQuote: string, correct = 6) => envelope(message, { actionProposals: [{
      actionType: "mutation.tests.log", fields: { correct }, evidence: [{ field: "correct", quote: correctQuote }], missingRequiredFields: [],
    }] });
    expect(() => validateUntrustedAgentPlanV1({
      output: outputFor("I solved 10 questions: 6 wrong and 3 correct.", "6 wrong"),
      message: "I solved 10 questions: 6 wrong and 3 correct.", reads: [], environment,
    })).toThrow();
    expect(() => validateUntrustedAgentPlanV1({
      output: outputFor("I did not get 6 correct.", "6 correct"), message: "I did not get 6 correct.", reads: [], environment,
    })).toThrow();
    expect(() => validateUntrustedAgentPlanV1({
      output: outputFor("If I got 6 correct, I would celebrate.", "6 correct"), message: "If I got 6 correct, I would celebrate.", reads: [], environment,
    })).toThrow();
    const wrongUnit = envelope("I studied on 2026-12-03 at 10:00 for 2 hours.", { facts: [
      { field: "minutes", value: 2, evidenceQuote: "2 hours" },
    ] });
    expect(() => validateUntrustedAgentPlanV1({ output: wrongUnit, message: "I studied on 2026-12-03 at 10:00 for 2 hours.", reads: [], environment })).toThrow();
  });

  it("derives only explicit clock intervals and checks impossible test counts", () => {
    const intervalMessage = "I studied biology on 2026-12-03 from 10:00 to 10:45.";
    const intervalOutput = envelope(intervalMessage, { facts: [
      { field: "localDate", value: "2026-12-03", evidenceQuote: "2026-12-03" },
      { field: "localStart", value: "10:00", evidenceQuote: "10:00" },
      { field: "localEnd", value: "10:45", evidenceQuote: "10:45" },
    ], actionProposals: [{ actionType: "mutation.focus.manual_log", fields: {
      localDate: "2026-12-03", localStart: "10:00", localEnd: "10:45", minutes: 45,
    }, evidence: [{ field: "interval", quote: "from 10:00 to 10:45" }], missingRequiredFields: [] }] });
    const interval = validateUntrustedAgentPlanV1({ output: intervalOutput, message: intervalMessage,
      reads: [focusRead([], "2026-12-02", "2026-12-04")], environment });
    expect(interval.proposals[0]?.status).toBe("ready_for_review");
    expect(interval.proposals[0]?.facts).toContainEqual(expect.objectContaining({
      field: "minutes", value: 45, provenance: "deterministically_derived", sourceRef: expect.objectContaining({ kind: "user_message_quote" }),
      evidenceQuote: expect.stringContaining("10:00 to 10:45"),
    }));

    const testMessage = "تو آزمون شیمی ۲۵ تا از ۲۰ تا درست زدم.";
    const impossible = envelope(testMessage, { facts: [
      { field: "correct", value: 25, evidenceQuote: "۲۵ تا از ۲۰ تا درست زدم" },
      { field: "reportedTotal", value: 20, evidenceQuote: "از ۲۰ تا درست زدم" },
    ], actionProposals: [{ actionType: "mutation.tests.log", fields: { correct: 25, reportedTotal: 20 }, evidence: [
      { field: "correct", quote: "۲۵ تا از ۲۰ تا درست زدم" }, { field: "reportedTotal", quote: "از ۲۰ تا درست زدم" },
    ], missingRequiredFields: ["wrong", "blank", "choices"] }] });
    const test = validateUntrustedAgentPlanV1({ output: impossible, message: testMessage, reads: [], environment });
    expect(test.proposals[0]?.status).toBe("clarification_required");
    expect(test.proposals[0]?.clarifications.some((item) => item.code === "test_count_arithmetic")).toBe(true);
  });

  it("resolves the authoritative test source before checking for an existing duplicate", () => {
    const message = "I got 6 correct, 3 wrong, and 1 blank out of 10 questions with 4 choices on today's biology test.";
    const output = envelope(message, { facts: [
      { field: "correct", value: 6, evidenceQuote: "6 correct" },
      { field: "wrong", value: 3, evidenceQuote: "3 wrong" },
      { field: "blank", value: 1, evidenceQuote: "1 blank" },
      { field: "reportedTotal", value: 10, evidenceQuote: "out of 10 questions" },
      { field: "choices", value: 4, evidenceQuote: "4 choices" },
      { field: "sourceName", value: "Biology test", evidenceQuote: "biology test" },
    ], actionProposals: [{ actionType: "mutation.tests.log", fields: {
      gameDay: "2026-12-04", correct: 6, wrong: 3, blank: 1, reportedTotal: 10, choices: 4,
    }, evidence: [
      { field: "correct", quote: "6 correct" }, { field: "wrong", quote: "3 wrong" }, { field: "blank", quote: "1 blank" },
      { field: "choices", quote: "4 choices" }, { field: "sourceName", quote: "biology test" },
    ], missingRequiredFields: [] }] });
    const catalog: AgentReadResolutionV1 = { schemaVersion: 1, toolId: "read.catalog_search", observedAt: environment.now,
      complete: true, request: { toolId: "read.catalog_search", input: { entityType: "test_source", query: "biology test", limit: 10 } },
      candidates: [{ entityType: "test_source", id: "test-source-1", name: "Biology test", aliases: [], subjectId: null,
        choices: 4, revision: "test-source-revision" }] };
    const tests: AgentReadResolutionV1 = { schemaVersion: 1, toolId: "read.tests_day", observedAt: environment.now, complete: true,
      request: { toolId: "read.tests_day", input: { gameDay: "2026-12-04" } }, records: [{
        sourceRef: { entityType: "test_log", id: "existing-test-log", revision: "test-log-r1" }, gameDay: "2026-12-04",
        correct: 6, wrong: 3, blank: 1, choices: 4, subjectId: null, chapterId: null, sourceId: "test-source-1", revision: "test-log-r1",
      }] };
    const result = validateUntrustedAgentPlanV1({ output, message, reads: [catalog, tests], environment });
    expect(result.proposals[0]?.resolvedEntities).toContainEqual(expect.objectContaining({ entityType: "test_source", id: "test-source-1" }));
    expect(result.proposals[0]?.clarifications.some((item) => item.code === "possible_duplicate_test")).toBe(true);
  });

  it("keeps independent focus facts scoped to their own action and flags future activity", () => {
    const message = "I studied physics yesterday at 10:00 for 45 minutes, and biology today at 11:00 for 20 minutes.";
    const output = envelope(message, { facts: [
      { field: "localDate", value: "2026-12-03", evidenceQuote: "yesterday" },
      { field: "localStart", value: "10:00", evidenceQuote: "10:00" },
      { field: "minutes", value: 45, evidenceQuote: "45 minutes" },
      { field: "localDate", value: "2026-12-04", evidenceQuote: "today" },
      { field: "localStart", value: "11:00", evidenceQuote: "11:00" },
      { field: "minutes", value: 20, evidenceQuote: "20 minutes" },
    ], actionProposals: [
      { actionType: "mutation.focus.manual_log", fields: { localDate: "2026-12-03", localStart: "10:00", minutes: 45 }, evidence: [
        { field: "localDate", quote: "yesterday" }, { field: "localStart", quote: "10:00" }, { field: "minutes", quote: "45 minutes" },
      ], missingRequiredFields: [] },
      { actionType: "mutation.focus.manual_log", fields: { localDate: "2026-12-04", localStart: "11:00", minutes: 20 }, evidence: [
        { field: "localDate", quote: "today" }, { field: "localStart", quote: "11:00" }, { field: "minutes", quote: "20 minutes" },
      ], missingRequiredFields: [] },
    ] });
    const result = validateUntrustedAgentPlanV1({ output, message, reads: [focusRead([], "2026-12-02", "2026-12-05")], environment });
    expect(result.proposals.map((proposal) => proposal.facts.find((fact) => fact.field === "minutes")?.value)).toEqual([45, 20]);
    expect(result.proposals.map((proposal) => proposal.status)).toEqual(["ready_for_review", "ready_for_review"]);

    const futureMessage = "I will study physics tomorrow at 10:00 for 45 minutes.";
    const futureOutput = envelope(futureMessage, { actionProposals: [{ actionType: "mutation.focus.manual_log",
      fields: { localDate: "2026-12-05", localStart: "10:00", minutes: 45 }, evidence: [
        { field: "localDate", quote: "tomorrow" }, { field: "localStart", quote: "10:00" }, { field: "minutes", quote: "45 minutes" },
      ], missingRequiredFields: [] }] });
    const future = validateUntrustedAgentPlanV1({ output: futureOutput, message: futureMessage,
      reads: [focusRead([], "2026-12-04", "2026-12-06")], environment });
    expect(future.proposals[0]?.status).toBe("clarification_required");
    expect(future.proposals[0]?.clarifications.some((item) => item.code === "activity_not_asserted")).toBe(true);
  });

  it("detects a task deadline from the message when the model omits its due-date fact", () => {
    const message = "Add a task to review chemistry by Friday.";
    const output = envelope(message, { actionProposals: [{ actionType: "mutation.personal_task.create", fields: { title: "review chemistry" },
      evidence: [{ field: "title", quote: "review chemistry" }], missingRequiredFields: [] }] });
    const result = validateUntrustedAgentPlanV1({ output, message, reads: [{
      schemaVersion: 1, toolId: "read.personal_tasks", observedAt: environment.now, complete: true,
      request: { toolId: "read.personal_tasks", input: { status: "open", limit: 20 } }, records: [],
    }], environment });
    expect(result.proposals[0]?.status).toBe("clarification_required");
    expect(result.proposals[0]?.clarifications.some((item) => item.code === "task_due_date_unsupported")).toBe(true);
  });

  it("allows a pre-rollover local start whose Game Day is the prior calendar date", () => {
    const message = "I studied today at 02:00 for 30 minutes.";
    const output = envelope(message, { actionProposals: [{ actionType: "mutation.focus.manual_log",
      fields: { localDate: "2026-12-04", localStart: "02:00", minutes: 30 }, evidence: [
        { field: "localDate", quote: "today" }, { field: "localStart", quote: "02:00" }, { field: "minutes", quote: "30 minutes" },
      ], missingRequiredFields: [] }] });
    const result = validateUntrustedAgentPlanV1({ output, message, reads: [focusRead([], "2026-12-02", "2026-12-04")], environment });
    expect(result.proposals[0]?.status).toBe("ready_for_review");
    expect(result.proposals[0]?.proposal.actionType).toBe("mutation.focus.manual_log");
    if (result.proposals[0]?.proposal.actionType === "mutation.focus.manual_log") {
      expect(result.proposals[0].proposal.fields.localDate).toBe("2026-12-04");
      expect(result.proposals[0].proposal.fields.gameDay).toBe("2026-12-03");
    }
  });

  it("keeps a personal task proposal incomplete when its title is missing", () => {
    const message = "Add a personal task today.";
    const output = envelope(message, { actionProposals: [{ actionType: "mutation.personal_task.create", fields: {},
      evidence: [{ field: "intent", quote: "Add a personal task" }], missingRequiredFields: ["title"] }] });
    const result = validateUntrustedAgentPlanV1({ output, message, reads: [{
      schemaVersion: 1, toolId: "read.personal_tasks", observedAt: environment.now, complete: true,
      request: { toolId: "read.personal_tasks", input: { status: "open", limit: 20 } }, records: [],
    }], environment });
    expect(result.proposals[0]?.status).toBe("clarification_required");
    expect(result.proposals[0]?.proposal.actionType === "mutation.personal_task.create" && result.proposals[0].proposal.fields.title).toBeUndefined();
    expect(result.proposals[0]?.clarifications.some((item) => item.fieldPath === "title")).toBe(true);
  });
});
