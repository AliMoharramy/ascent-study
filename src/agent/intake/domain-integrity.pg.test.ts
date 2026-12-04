import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentPermissions, dayCloses, events, focusSessions, personalTasks, quests, rewardClaims, rewards,
  studyLogReviews, studyLogs, testLogs, users, xpLedger,
} from "@/db/schema";
import { createTestDb, type TestDb } from "@/db/testing";
import { encryptEnvelopeV1 } from "@/agent/crypto";
import { SyntheticKeyProvider } from "@/agent/crypto.testing";
import {
  admitAgentRunV1, claimAgentRunLeaseV1, createAgentConversationV1, readAgentRunResultV1,
} from "@/agent/persistence";
import { createPostgresProviderConsentReaderV1 } from "@/agent/intake/consent.v1";
import { createPostgresAgentProviderContextSourceV1 } from "@/agent/intake/context.v1";
import { createSyntheticIntakeBudgetV1, processPersistedAgentIntakeV1, type AgentPlannerAdapterV1, type IntakeTelemetryEventV1 } from "@/agent/intake/orchestrator.v1";
import { createPostgresAgentReadServicesV1 } from "@/agent/intake/reads.v1";

const ownerId = "agent-intake-domain-owner";
const now = "2026-12-04T10:00:00.000Z";
const gameDay = "2026-12-04";
const provider = "synthetic-provider";
const policyVersion = "synthetic-only-v1";
const conversationId = "agent-intake-domain-conversation";
const keys = SyntheticKeyProvider.create("intake-test-key-v1");
const domainStateTables = [
  "ai_budget_reservations", "ai_calls", "chapter_state", "contract_settlements", "daily_checkins", "day_closes",
  "events", "focus_sessions", "gold_ledger", "gems_ledger", "habit_logs", "habits", "life_events", "personal_tasks",
  "quests", "reward_claims", "rewards", "score_ledger", "sleep_logs", "study_log_reviews", "study_logs", "test_logs", "xp_ledger",
];

type DomainSnapshot = Record<string, unknown>;

describe("A1.2 intake PostgreSQL domain integrity (disposable database only)", () => {
  let testDb: TestDb;

  beforeAll(async () => {
    testDb = await createTestDb({ label: "intake-domain" });
    await testDb.db.insert(users).values({
      id: ownerId, username: "intake-domain-test", name: "Synthetic Intake Test", passwordHash: "synthetic-hash",
      timezone: "Asia/Tehran", rolloverHour: 4, createdAt: now, updatedAt: now,
    });
    await testDb.db.insert(agentPermissions).values([
      permission("permission-message", "agent_conversation"),
      permission("permission-aggregates", "aggregates"),
      permission("permission-study-aggregates", "study_aggregates"),
    ]);
    await seedAuthoritativeDomainState();
    await createAgentConversationV1({ db: testDb.db, ownerId, conversationId, createdAt: now });
  });

  afterAll(async () => {
    await testDb?.close();
  });

  it("keeps all owner domain rows unchanged through reads, planning, refusal, cancellation, and replay", async () => {
    const before = await snapshotDomainState();
    expect(before.focus_sessions).toHaveLength(2); // ended study plus a live timer
    expect(before.personal_tasks).toHaveLength(1);
    expect(before.test_logs).toHaveLength(1);
    expect(before.study_logs).toHaveLength(1);
    expect(before.study_log_reviews).toHaveLength(1);
    expect(before.events).toHaveLength(1);
    expect(before.quests).toHaveLength(1);
    expect(before.day_closes).toHaveLength(1);
    expect(before.xp_ledger).toHaveLength(1);
    expect(before.rewards).toHaveLength(1);
    expect(before.reward_claims).toHaveLength(1);

    let providerCalls = 0;
    let plannedContextFields: string[] = [];
    const planner: AgentPlannerAdapterV1 = {
      providerId: provider,
      modelId: "synthetic-model-v1",
      async plan(request) {
        providerCalls += 1;
        plannedContextFields = request.context.facts.map((fact) => fact.field);
        return { kind: "output", usage: { inputTokens: 100, outputTokens: 30 }, output: taskProposalPlan };
      },
    };
    let planningTelemetry: IntakeTelemetryEventV1 | null = null;
    const processed = await processRun({ runId: "run-intake-read-plan", requestId: "request-intake-read-plan", planner,
      onTelemetry: (event) => { planningTelemetry = event; } });
    expect(processed, JSON.stringify({ providerCalls, plannedContextFields, planningTelemetry })).toMatchObject({ kind: "planned", code: "planned" });
    expect(processed.reads.map((read) => read.toolId)).toEqual(["read.today_context", "read.personal_tasks"]);
    expect(processed.reads[0]).toMatchObject({ summary: { recordedFocusMinutes: 45, openTaskCount: 1 } });
    expect(processed.reads[1]).toMatchObject({ records: [{ title: "Synthetic open task", status: "open" }] });
    expect(plannedContextFields).toContain("recorded_focus_minutes");
    expect(processed.plan?.receipts).toEqual([]);
    expect(processed.plan?.domainWrites).toEqual([]);
    expect(processed.plan?.proposals[0]?.status).toBe("ready_for_review");
    expect(await snapshotDomainState()).toEqual(before);

    const refusalPlanner: AgentPlannerAdapterV1 = {
      providerId: provider, modelId: "synthetic-model-v1",
      async plan() { providerCalls += 1; return { kind: "refused", usage: { inputTokens: 80, outputTokens: 0 } }; },
    };
    expect(await processRun({ runId: "run-intake-refusal", requestId: "request-intake-refusal", planner: refusalPlanner }))
      .toMatchObject({ kind: "blocked", code: "provider_refused" });
    expect(await snapshotDomainState()).toEqual(before);

    const cancelled = new AbortController();
    cancelled.abort();
    const cancelledPlanner: AgentPlannerAdapterV1 = {
      providerId: provider, modelId: "synthetic-model-v1",
      async plan() { providerCalls += 1; throw new Error("must not be called after cancellation"); },
    };
    expect(await processRun({ runId: "run-intake-cancelled", requestId: "request-intake-cancelled", planner: cancelledPlanner, signal: cancelled.signal }))
      .toMatchObject({ kind: "blocked", code: "deadline_or_cancelled" });
    expect(await snapshotDomainState()).toEqual(before);

    const replayAdmission = await admitAgentRunV1({
      db: testDb.db, ownerId, runId: "run-intake-replay-attempt", conversationId,
      clientRequestId: "request-intake-read-plan", requestFingerprintEnvelope: await requestEnvelope("run-intake-replay-attempt", "request-intake-read-plan"),
      intentVersion: "intake-v1", catalogVersion: "agent-tools-v1", now, keys,
    });
    expect(replayAdmission).toMatchObject({ kind: "replay", runId: "run-intake-read-plan", status: "awaiting_user" });
    const replay = await readAgentRunResultV1({ db: testDb.db, ownerId, runId: "run-intake-read-plan", now, keys });
    expect(replay).toMatchObject({ kind: "result", runId: "run-intake-read-plan", status: "awaiting_user" });
    expect(providerCalls).toBe(2); // successful plan plus refusal; cancellation and replay make no provider request
    expect(await snapshotDomainState()).toEqual(before);
  });

  function permission(id: string, scope: string) {
    return {
      id, userId: ownerId, permissionKind: "data_sharing", scope, purpose: "agent_intake_planning", providerScope: provider,
      status: "granted", grantVersion: 1, grantedAt: now, revokedAt: null, expiresAt: null, source: "user_confirmation",
      policyVersion, createdAt: now, updatedAt: now,
    };
  }

  async function seedAuthoritativeDomainState() {
    await testDb.db.insert(events).values({
      id: "domain-integrity-event", userId: ownerId, type: "study_log.created", payloadJson: "{}",
      occurredAt: now, clientRequestId: "domain-integrity-request", source: "app", createdAt: now, gameDay,
    });
    await testDb.db.insert(focusSessions).values([
      { id: "domain-integrity-focus", userId: ownerId, kind: "video", status: "ended", startedAt: "2026-12-04T06:30:00.000Z",
        endedAt: "2026-12-04T07:15:00.000Z", minutes: 45, gameDay, createdAt: now, updatedAt: now },
      { id: "domain-integrity-timer", userId: ownerId, kind: "tests", status: "running", startedAt: "2026-12-04T08:00:00.000Z",
        endedAt: null, minutes: null, gameDay, createdAt: now, updatedAt: now },
    ]);
    await testDb.db.insert(personalTasks).values({
      id: "domain-integrity-task", userId: ownerId, title: "Synthetic open task", status: "open", createdAt: now, updatedAt: now,
    });
    await testDb.db.insert(testLogs).values({
      id: "domain-integrity-test-log", userId: ownerId, correct: 6, wrong: 3, blank: 1, choices: 4, netPct: 60,
      gameDay, loggedAt: now, createdAt: now, updatedAt: now,
    });
    await testDb.db.insert(studyLogs).values({
      id: "domain-integrity-study-log", userId: ownerId, clientRequestId: "domain-integrity-study-request", topic: "Synthetic topic",
      studiedOn: gameDay, sourceText: "Synthetic private notes", status: "scheduled", decision: "schedule", reason: "Synthetic fixture",
      createdAt: now, updatedAt: now,
    });
    await testDb.db.insert(studyLogReviews).values({
      id: "domain-integrity-study-review", userId: ownerId, studyLogId: "domain-integrity-study-log", checkpoint: 1, offsetDays: 3,
      front: "Synthetic front", back: "Synthetic back", scheduledOn: "2026-12-07", dueOn: "2026-12-07", status: "pending", createdAt: now, updatedAt: now,
    });
    await testDb.db.insert(quests).values({
      id: "domain-integrity-quest", userId: ownerId, date: gameDay, kind: "core", title: "Synthetic quest", tiersJson: "{}",
      targetJson: "{}", xp: 10, createdAt: now, updatedAt: now,
    });
    await testDb.db.insert(dayCloses).values({ id: "domain-integrity-day-close", userId: ownerId, date: gameDay, createdAt: now });
    await testDb.db.insert(xpLedger).values({
      id: "domain-integrity-xp", userId: ownerId, eventId: "domain-integrity-event", amount: 10, reason: "Synthetic fixture",
      ruleKey: "fixture", weekId: "2026-W49", gameDay, occurredAt: now,
    });
    await testDb.db.insert(rewards).values({
      id: "domain-integrity-reward", userId: ownerId, title: "Synthetic reward", goldCost: 10, createdAt: now,
    });
    await testDb.db.insert(rewardClaims).values({
      id: "domain-integrity-reward-claim", userId: ownerId, rewardId: "domain-integrity-reward", title: "Synthetic reward",
      gold: 10, monthKey: "2026-12", claimedAt: now,
    });
  }

  async function snapshotDomainState(): Promise<DomainSnapshot> {
    const tables = domainStateTables.filter((table) => !table.startsWith("agent_"));
    const snapshot: DomainSnapshot = {};
    for (const table of tables) {
      const state = await testDb.query<{ rows: unknown }>(
        `SELECT COALESCE(jsonb_agg(to_jsonb(row_data) ORDER BY to_jsonb(row_data)::text), '[]'::jsonb) AS rows FROM "${table}" AS row_data WHERE user_id=$1`,
        [ownerId],
      );
      snapshot[table] = state.rows[0]?.rows ?? [];
    }
    return snapshot;
  }

  async function requestEnvelope(runId: string, value: string) {
    return encryptEnvelopeV1(value, {
      ownerId, table: "agent_runs", column: "request_fingerprint_envelope", recordId: runId,
      contentKind: "run_request_fingerprint", schemaVersion: 1,
    }, keys);
  }

  async function processRun(input: {
    runId: string;
    requestId: string;
    planner: AgentPlannerAdapterV1;
    signal?: AbortSignal;
    onTelemetry?: (event: IntakeTelemetryEventV1) => void;
  }) {
    const admission = await admitAgentRunV1({
      db: testDb.db, ownerId, runId: input.runId, conversationId, clientRequestId: input.requestId,
      requestFingerprintEnvelope: await requestEnvelope(input.runId, input.requestId), intentVersion: "intake-v1",
      catalogVersion: "agent-tools-v1", now, keys,
      initialUserMessage: { messageId: `message-${input.runId}`, content: "What did I record today?" },
    });
    expect(admission).toEqual({ kind: "created", runId: input.runId });
    const lease = await claimAgentRunLeaseV1({ db: testDb.db, ownerId, runId: input.runId, now });
    expect(lease).not.toBeNull();
    return processPersistedAgentIntakeV1({
      db: testDb.db, keys, lease: lease!, assistantMessageId: `assistant-${input.runId}`, now: () => now,
      requestId: input.requestId,
      message: "Add a personal task called 'Review synthetic notes' and tell me what I recorded today.",
      dateEnvironment: { now, timeZone: "Asia/Tehran", rolloverHour: 4 },
      providerPolicy: { enabled: true, providerCallsEnabled: true, disableAll: false, provider, purpose: "agent_intake_planning", policyVersion },
      consentReader: createPostgresProviderConsentReaderV1(testDb.db),
      contextSource: createPostgresAgentProviderContextSourceV1({ db: testDb.db }),
      readServices: createPostgresAgentReadServicesV1({ db: testDb.db, now }),
      budget: createSyntheticIntakeBudgetV1({
        dailyRequestLimit: 10, monthlyRequestLimit: 40, dailyTokenLimit: 100_000, monthlyTokenLimit: 500_000,
        dailyCostLimitMicroUsd: 1_000_000, monthlyCostLimitMicroUsd: 5_000_000, maxOutputTokens: 700,
        inputMicroUsdPerThousandTokens: 1_000, outputMicroUsdPerThousandTokens: 2_000,
      }),
      planner: input.planner, signal: input.signal, onTelemetry: input.onTelemetry,
    });
  }
});

const taskProposalPlan = {
  envelopeVersion: 1,
  kind: "untrusted_model_proposal",
  plan: {
    schemaVersion: 1,
    responseText: "A task proposal for explicit user review.",
    facts: [{ field: "title", value: "Review synthetic notes", evidenceQuote: "Review synthetic notes" }],
    readRequests: [
      { toolId: "read.today_context", input: { include: ["focus_state"] } },
      { toolId: "read.personal_tasks", input: { status: "open", limit: 20 } },
    ],
    actionProposals: [{
      actionType: "mutation.personal_task.create",
      fields: { title: "Review synthetic notes" },
      evidence: [
        { field: "intent", quote: "Add a personal task" },
        { field: "title", quote: "Review synthetic notes" },
      ],
      missingRequiredFields: [],
    }],
  },
};
