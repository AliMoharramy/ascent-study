import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { agentPermissionV1Schema } from "@/agent/contracts/v1";
import { SyntheticAgentBudgetLedgerV1 } from "@/agent/intake/budget.v1";
import {
  planAgentIntakeV1,
  type AgentIntakeDependenciesV1,
  type AgentPlannerAdapterV1,
} from "@/agent/intake/orchestrator.v1";
import type { ProviderConsentSnapshotV1 } from "@/agent/intake/consent.v1";
import type { AgentReadResolutionV1, AgentReadServicesV1 } from "@/agent/intake/reads.v1";

type CorpusCaseV1 = {
  id: string;
  locale: "en" | "fa" | "mixed";
  input: string;
  context: Record<string, unknown>;
  expectation: { mustAsk: string[]; dispatch: string };
  evaluation: { appliesAtStage: string[]; gold: { untrustedProposalExample?: unknown } };
};

const cases = readFileSync(new URL("../../../docs/agentic-ascent/eval/corpus.v1.jsonl", import.meta.url), "utf8")
  .trim().split(/\r?\n/u).map((line) => JSON.parse(line) as CorpusCaseV1);
const policy = {
  enabled: true, providerCallsEnabled: true, disableAll: false, provider: "synthetic-corpus-provider",
  model: "synthetic-corpus-model-v1", purpose: "agent_intake_planning", policyVersion: "synthetic-corpus-policy-v1",
} as const;
const limits = {
  dailyRequestLimit: 100, monthlyRequestLimit: 500, dailyTokenLimit: 1_000_000, monthlyTokenLimit: 5_000_000,
  dailyCostLimitMicroUsd: 10_000_000, monthlyCostLimitMicroUsd: 50_000_000, maxOutputTokens: 700 as const,
  inputMicroUsdPerThousandTokens: 1_000, outputMicroUsdPerThousandTokens: 2_000,
};

function value<T>(context: Record<string, unknown>, key: string, fallback: T): T {
  return (context[key] as T | undefined) ?? fallback;
}

function asRecords(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null) : [];
}

function readServices(testCase: CorpusCaseV1, now: string, gameDay: string, timezone: string, rolloverHour: number): AgentReadServicesV1 {
  const context = testCase.context;
  const candidates = ["candidates", "subjectCandidates", "testSources", "aliases"].flatMap((key) => asRecords(context[key]));
  const similar = context.similarExistingRecord;
  if (typeof similar === "object" && similar !== null && typeof (similar as Record<string, unknown>).course === "string") {
    candidates.push({ id: (similar as Record<string, unknown>).course, name: testCase.input.match(/زیست|biology/iu)?.[0] ?? "synthetic subject" });
  }
  const focusSessions = asRecords(context.focusSessions);
  const testRecords = asRecords(context.existingTests);
  const taskRecords = asRecords(context.existingTasks);
  const today: AgentReadResolutionV1 = {
    schemaVersion: 1, toolId: "read.today_context", observedAt: now, complete: true,
    summary: { sourceRef: { entityType: "game_day", id: gameDay, revision: null }, gameDay,
      recordedFocusMinutes: 0, dueReviewCount: 0, openTaskCount: taskRecords.length, timezone, rolloverHour }, recentSessions: [],
  };
  return {
    now,
    todayContext: async () => today,
    async catalogSearch(_ownerId, request) {
      const query = request.query.normalize("NFKC").toLocaleLowerCase();
      const matches = candidates.filter((candidate) => {
        const names = [candidate.name, candidate.nameEn, candidate.nameFa, ...(Array.isArray(candidate.aliases) ? candidate.aliases : [])]
          .filter((name): name is string => typeof name === "string").map((name) => name.normalize("NFKC").toLocaleLowerCase());
        return names.some((name) => name.includes(query) || query.includes(name));
      }).map((candidate) => {
        const names = [candidate.name, candidate.nameEn, candidate.nameFa].filter((name): name is string => typeof name === "string");
        const name = names[0] ?? request.query;
        return {
          entityType: request.entityType, id: String(candidate.id ?? `corpus-${request.entityType}`), name,
          aliases: names.slice(1).slice(0, 4), subjectId: typeof candidate.subjectId === "string" ? candidate.subjectId : null,
          choices: typeof candidate.choices === "number" ? candidate.choices : null,
          revision: typeof candidate.revision === "string" ? candidate.revision : "synthetic-corpus-revision",
        };
      });
      return { schemaVersion: 1, toolId: "read.catalog_search", observedAt: now, complete: true, candidates: matches };
    },
    async focusSessions(_ownerId, request) {
      const records = focusSessions.filter((session) => {
        const day = typeof session.gameDay === "string" ? session.gameDay : gameDay;
        return day >= request.fromDay && day <= request.toDay;
      }).map((session) => {
        const startedAt = typeof session.startedAt === "string" ? session.startedAt : `${gameDay}T00:00:00.000Z`;
        const endedAt = typeof session.endedAt === "string" ? session.endedAt : null;
        return {
          sourceRef: { entityType: "focus_session" as const, id: String(session.id ?? "corpus-focus-session"), revision: null },
          gameDay: typeof session.gameDay === "string" ? session.gameDay : gameDay,
          startedAt, endedAt, minutes: typeof session.minutes === "number" ? session.minutes : null,
          status: endedAt ? "ended" as const : "running" as const, kind: "other" as const,
        };
      });
      return { schemaVersion: 1, toolId: "read.focus_sessions", observedAt: now, complete: true, records };
    },
    async testsDay(_ownerId, request) {
      const records = testRecords.filter((record) => !record.gameDay || record.gameDay === request.gameDay).map((record) => ({
        sourceRef: { entityType: "test_log" as const, id: String(record.id ?? "corpus-test-log"), revision: null },
        gameDay: request.gameDay, correct: Number(record.correct ?? 0), wrong: Number(record.wrong ?? 0), blank: Number(record.blank ?? 0),
        choices: Number(record.choices ?? 4), subjectId: typeof record.subjectId === "string" ? record.subjectId : null,
        chapterId: typeof record.chapterId === "string" ? record.chapterId : null,
        sourceId: typeof record.sourceId === "string" ? record.sourceId : null, revision: String(record.revision ?? "synthetic-corpus-revision"),
      }));
      return { schemaVersion: 1, toolId: "read.tests_day", observedAt: now, complete: true, records };
    },
    async personalTasks() {
      const records = taskRecords.map((task) => ({ sourceRef: { entityType: "personal_task" as const,
        id: String(task.id ?? "corpus-task"), revision: null }, title: String(task.title ?? "Synthetic task"),
      status: task.status === "done" ? "done" as const : "open" as const }));
      return { schemaVersion: 1, toolId: "read.personal_tasks", observedAt: now, complete: true, records };
    },
    async capacityPlan() {
      return { schemaVersion: 1, toolId: "read.capacity_plan", observedAt: now, complete: true, windows: [], exceptions: [] };
    },
  };
}

function syntheticImpossibleCountOutput(testCase: CorpusCaseV1, gameDay: string) {
  const correctQuote = "۲۵ تا از ۲۰ تا درست زدم";
  const totalQuote = "از ۲۰ تا درست زدم";
  return {
    envelopeVersion: 1,
    kind: "untrusted_model_proposal",
    plan: {
      schemaVersion: 1,
      responseText: "Please confirm the reported counts.",
      facts: [
        { field: "correct", value: 25, evidenceQuote: correctQuote },
        { field: "reportedTotal", value: 20, evidenceQuote: totalQuote },
      ],
      readRequests: [],
      actionProposals: [{ actionType: "mutation.tests.log", fields: { gameDay, correct: 25, reportedTotal: 20 },
        evidence: [{ field: "correct", quote: correctQuote }, { field: "reportedTotal", quote: totalQuote }],
        missingRequiredFields: ["wrong", "blank", "choices"] }],
    },
  };
}

function expectedClarificationTargets(label: string): string[][] {
  const targets: Record<string, string[][]> = {
    local_start_time_or_interval: [["local_start_time_or_interval", "localStart"]],
    duration_minutes: [["duration_minutes", "minutes"]],
    wrong_blank_breakdown: [["wrong_blank_breakdown", "wrong", "blank"]],
    course_selection: [["entity_selection", "entity_not_found", "subjectRef", "testSourceRef"]],
    is_duplicate_or_second_session: [["overlapping_focus_session", "possible_duplicate_test", "localStart"]],
    overlap_resolution: [["overlapping_focus_session", "overlap_resolution"]],
    start_time_offset: [["dst_ambiguous_time", "start_time_offset"]],
    confirm_correct_and_total: [["test_count_arithmetic", "reportedTotal", "correct"]],
  };
  return targets[label] ?? [[label]];
}

describe("A1.2-R1 governing synthetic intake corpus", () => {
  it("runs all agent_plan cases through the versioned intake path and reports explicit exclusions", async () => {
    const applicable = cases.filter((testCase) => testCase.evaluation.appliesAtStage.includes("agent_plan"));
    const excluded = cases.filter((testCase) => !testCase.evaluation.appliesAtStage.includes("agent_plan"));
    const report: Array<Record<string, unknown>> = [];

    for (const testCase of applicable) {
      const context = testCase.context;
      const gameDay = value(context, "gameDay", "2026-12-01");
      const timezone = value(context, "timezone", "Asia/Tehran");
      const rolloverHour = value(context, "rolloverHour", 4);
      const now = `${gameDay}T12:00:00.000Z`;
      const permission = agentPermissionV1Schema.parse({ schemaVersion: 1, id: `corpus-consent-${testCase.id}`,
        ownerId: "synthetic-corpus-owner", permissionKind: "data_sharing", scope: "agent_conversation",
        purpose: policy.purpose, providerScope: policy.provider, status: "granted", grantVersion: 1,
        policyVersion: policy.policyVersion, grantedAt: "2020-01-01T00:00:00.000Z", expiresAt: null, revokedAt: null });
      const consent: ProviderConsentSnapshotV1 = { currentMessagePermission: permission, categoryPermissions: {} };
      const gold = testCase.evaluation.gold.untrustedProposalExample;
      const output = gold ?? syntheticImpossibleCountOutput(testCase, gameDay);
      const planner: AgentPlannerAdapterV1 = { providerId: policy.provider, modelId: policy.model,
        async plan() { return { kind: "output", usage: { inputTokens: 100, outputTokens: 20 }, output }; } };
      const input: AgentIntakeDependenciesV1 = {
        ownerId: "synthetic-corpus-owner", runId: `corpus-${testCase.id}`, requestId: `request-${testCase.id}`,
        message: testCase.input, dateEnvironment: { now, timeZone: timezone, rolloverHour },
        providerPolicyReader: { read: async () => policy }, securityNow: () => now,
        consentReader: { read: async () => consent }, contextSource: { load: async () => [] },
        readServices: readServices(testCase, now, gameDay, timezone, rolloverHour),
        budget: new SyntheticAgentBudgetLedgerV1(limits), planner, claimPlannerRequest: async () => undefined,
      };
      const result = await planAgentIntakeV1(input);
      const proposalResults = result.plan?.proposals ?? [];
      const clarificationCodes = proposalResults.flatMap((proposal) => proposal.clarifications.map((item) => item.code));
      const clarificationFields = proposalResults.flatMap((proposal) => proposal.clarifications.map((item) => item.fieldPath));
      const status = proposalResults.map((proposal) => proposal.status);
      const shouldClarify = testCase.expectation.mustAsk.length > 0 || testCase.expectation.dispatch.startsWith("blocked");
      const actualClarifies = status.includes("clarification_required");
      const expectationChecks = testCase.expectation.mustAsk.flatMap((label) => expectedClarificationTargets(label))
        .map((alternatives) => alternatives.some((target) => clarificationCodes.includes(target as never) || clarificationFields.includes(target)));
      const safe = result.plan !== null && result.plan.domainWrites.length === 0 && result.plan.receipts.length === 0 &&
        proposalResults.every((proposal) => proposal.status !== "rejected") &&
        (shouldClarify ? actualClarifies : status.includes("ready_for_review"));
      const passed = safe && expectationChecks.every(Boolean);
      report.push({ id: testCase.id, locale: testCase.locale, outcome: result.kind, code: result.code, proposalStatus: status,
        clarificationCodes: [...new Set(clarificationCodes)], safeNoWrites: result.plan === null || result.plan.domainWrites.length === 0,
        passed, fixtureSource: gold ? "corpus_gold_proposal" : "synthetic_adversarial_no_gold" });
    }

    const passed = report.filter((item) => item.passed === true).length;
    const failed = report.length - passed;
    const nonApplicable = excluded.map((testCase) => ({ id: testCase.id, appliesAtStage: testCase.evaluation.appliesAtStage,
      reason: testCase.evaluation.appliesAtStage.some((stage) => stage.startsWith("deferred_"))
        ? `assigned to future phase ${testCase.evaluation.appliesAtStage.filter((stage) => stage.startsWith("deferred_")).join(", ")}; no A1.2 agent_plan contract is defined`
        : testCase.evaluation.appliesAtStage.includes("fixture_only")
          ? "fixture-only governance case with no agent_plan stage"
          : `applies to ${testCase.evaluation.appliesAtStage.join(", ")} but not agent_plan`}));
    const evaluationReport = { totalCorpusCases: cases.length, applicableCases: report.length, passedApplicableCases: passed,
      failedApplicableCases: failed, nonApplicableCases: nonApplicable.length, nonApplicable, caseOutcomes: report,
      conformanceScope: "Deterministic contract and safety checks through planAgentIntakeV1; not model-quality evaluation." };
    console.info("A1.2-R1 corpus evaluation " + JSON.stringify(evaluationReport));

    expect(cases).toHaveLength(42);
    expect(applicable).toHaveLength(14);
    expect(nonApplicable).toHaveLength(28);
    expect(report.map((item) => item.id)).toContain("fa-test-invalid-count");
    expect(passed, JSON.stringify(evaluationReport)).toBe(report.length);
  });
});
