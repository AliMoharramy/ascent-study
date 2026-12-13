import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentPermissions, dayCloses, events, focusSessions, personalTasks, quests, rewardClaims, rewards,
  studyLogReviews, studyLogs, testLogs, users, xpLedger,
} from "@/db/schema";
import { createTestDb, type TestDb } from "@/db/testing";
import { encryptEnvelopeV1 } from "@/agent/crypto";
import { SyntheticKeyProvider } from "@/agent/crypto.testing";
import {
  admitAgentRunV1, canonicalFingerprintInputV1, claimAgentIntakeProcessingV1, claimAgentPlannerRequestV1,
  claimAgentRunLeaseV1, createAgentConversationV1, readAgentRunResultV1, redactAgentConversationV1,
} from "@/agent/persistence";
import { createPostgresProviderConsentReaderV1 } from "@/agent/intake/consent.v1";
import { createPostgresAgentProviderContextSourceV1 } from "@/agent/intake/context.v1";
import { createSyntheticIntakeBudgetV1, processPersistedAgentIntakeV1, type AgentPlannerAdapterV1, type IntakeTelemetryEventV1 } from "@/agent/intake/orchestrator.v1";
import { createPostgresAgentReadServicesV1, type AgentReadServicesV1 } from "@/agent/intake/reads.v1";
import type { RunLeaseV1 } from "@/agent/state";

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
    expect(processed, JSON.stringify({ providerCalls, plannedContextFields, planningTelemetry })).toMatchObject({ kind: "processed", result: { kind: "planned", code: "planned" } });
    expect(processed.kind === "processed" && processed.result.reads.map((read) => read.toolId)).toEqual(["read.today_context", "read.personal_tasks"]);
    expect(processed.kind === "processed" && processed.result.reads[0]).toMatchObject({ summary: { recordedFocusMinutes: 45, openTaskCount: 1 } });
    expect(processed.kind === "processed" && processed.result.reads[1]).toMatchObject({ records: [{ title: "Synthetic open task", status: "open" }] });
    expect(plannedContextFields).toContain("recorded_focus_minutes");
    expect(processed.kind === "processed" && processed.result.plan?.receipts).toEqual([]);
    expect(processed.kind === "processed" && processed.result.plan?.domainWrites).toEqual([]);
    expect(processed.kind === "processed" && processed.result.plan?.proposals[0]?.status).toBe("ready_for_review");
    expect(await snapshotDomainState()).toEqual(before);

    const refusalPlanner: AgentPlannerAdapterV1 = {
      providerId: provider, modelId: "synthetic-model-v1",
      async plan() { providerCalls += 1; return { kind: "refused", usage: { inputTokens: 80, outputTokens: 0 } }; },
    };
    expect(await processRun({ runId: "run-intake-refusal", requestId: "request-intake-refusal", planner: refusalPlanner }))
      .toMatchObject({ kind: "owned_failure", result: { kind: "blocked", code: "provider_refused" } });
    expect(await snapshotDomainState()).toEqual(before);

    const cancelled = new AbortController();
    cancelled.abort();
    const cancelledPlanner: AgentPlannerAdapterV1 = {
      providerId: provider, modelId: "synthetic-model-v1",
      async plan() { providerCalls += 1; throw new Error("must not be called after cancellation"); },
    };
    expect(await processRun({ runId: "run-intake-cancelled", requestId: "request-intake-cancelled", planner: cancelledPlanner, signal: cancelled.signal }))
      .toMatchObject({ kind: "owned_failure", result: { kind: "blocked", code: "deadline_or_cancelled" } });
    expect(await snapshotDomainState()).toEqual(before);

    const replayAdmission = await admitAgentRunV1({
      db: testDb.db, ownerId, runId: "run-intake-replay-attempt", conversationId,
      clientRequestId: "request-intake-read-plan", requestFingerprintEnvelope: await requestEnvelope("run-intake-replay-attempt",
        canonicalFingerprintInputV1({ clientRequestId: "request-intake-read-plan", message: "Add a personal task called 'Review synthetic notes' and tell me what I recorded today." })),
      intentVersion: "intake-v1", catalogVersion: "agent-tools-v1", now, keys,
    });
    expect(replayAdmission).toMatchObject({ kind: "replay", runId: "run-intake-read-plan", status: "awaiting_user" });
    const replay = await readAgentRunResultV1({ db: testDb.db, ownerId, runId: "run-intake-read-plan", now, keys });
    expect(replay).toMatchObject({ kind: "result", runId: "run-intake-read-plan", status: "awaiting_user" });
    expect(providerCalls).toBe(2); // successful plan plus refusal; cancellation and replay make no provider request
    expect(await snapshotDomainState()).toEqual(before);
  });

  it("fences concurrent intake, ignores caller identity, and replays without a second provider call", async () => {
    const message = "What did I record today?";
    const lease = await admitAndLease("run-intake-concurrent", "request-intake-concurrent", message);
    let providerCalls = 0;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let completeProvider!: (response: Awaited<ReturnType<AgentPlannerAdapterV1["plan"]>>) => void;
    const pendingResponse = new Promise<Awaited<ReturnType<AgentPlannerAdapterV1["plan"]>>>((resolve) => { completeProvider = resolve; });
    let observedMessage = "";
    const planner: AgentPlannerAdapterV1 = {
      providerId: provider, modelId: "synthetic-model-v1",
      async plan(request) { providerCalls += 1; observedMessage = request.message; markStarted(); return pendingResponse; },
    };
    const syntheticBudget = createSyntheticIntakeBudgetV1({
      dailyRequestLimit: 10, monthlyRequestLimit: 40, dailyTokenLimit: 100_000, monthlyTokenLimit: 500_000,
      dailyCostLimitMicroUsd: 1_000_000, monthlyCostLimitMicroUsd: 5_000_000, maxOutputTokens: 700,
      inputMicroUsdPerThousandTokens: 1_000, outputMicroUsdPerThousandTokens: 2_000,
    });
    const originalInput = { ...persistedInput(lease, "run-intake-concurrent", planner), budget: syntheticBudget };
    const maliciousInput = { ...originalInput, message: "unrelated caller message", requestId: "unrelated-request-id" } as typeof originalInput;
    const winner = processPersistedAgentIntakeV1(maliciousInput);
    await started;
    const loser = await processPersistedAgentIntakeV1({ ...originalInput, assistantMessageId: "assistant-loser" });
    expect(loser).toEqual({ kind: "duplicate_processing" });
    expect(providerCalls).toBe(1);
    expect(observedMessage).toBe(message);

    completeProvider({ kind: "output", usage: { inputTokens: 25, outputTokens: 10 }, output: {
      envelopeVersion: 1, kind: "untrusted_model_proposal", plan: { schemaVersion: 1, responseText: "read-only",
        facts: [], readRequests: [{ toolId: "read.today_context", input: { include: ["focus_state"] } }], actionProposals: [] },
    } });
    expect(await winner).toMatchObject({ kind: "processed", result: { kind: "planned" } });
    expect(await processPersistedAgentIntakeV1(originalInput)).toMatchObject({ kind: "completed_result", status: "completed" });
    expect(providerCalls).toBe(1);
    const run = await testDb.query<{ status: string; failure_code: string | null }>(
      "SELECT status,failure_code FROM agent_runs WHERE user_id=$1 AND id=$2", [ownerId, "run-intake-concurrent"],
    );
    const messages = await testDb.query<{ role: string; content_envelope: string }>(
      "SELECT role,content_envelope FROM agent_messages WHERE user_id=$1 AND run_id=$2 AND role='assistant'", [ownerId, "run-intake-concurrent"],
    );
    expect(run.rows[0]).toEqual({ status: "completed", failure_code: null });
    expect(syntheticBudget.snapshot().map((row) => row.requestId)).toEqual(["request-intake-concurrent"]);
    expect(messages.rows).toHaveLength(1);
    expect(messages.rows[0]!.content_envelope).not.toContain("unrelated caller message");
  });

  it("returns precise expired, deleted, and redacted turn outcomes without provider calls", async () => {
    const expiredLease = await admitAndLease("run-intake-expired", "request-intake-expired", "expired turn");
    await testDb.query("UPDATE agent_messages SET expires_at=$1 WHERE run_id=$2 AND role='user'", ["2026-12-03T10:00:00.000Z", "run-intake-expired"]);
    const planner: AgentPlannerAdapterV1 = { providerId: provider, modelId: "synthetic-model-v1", async plan() { throw new Error("must not run"); } };
    expect(await processPersistedAgentIntakeV1(persistedInput(expiredLease, "run-intake-expired", planner)))
      .toEqual({ kind: "turn_unavailable", reason: "expired" });
    await cleanupUnprocessedRun("run-intake-expired");

    const missingLease = await admitAndLease("run-intake-deleted", "request-intake-deleted", "deleted turn");
    await testDb.query("DELETE FROM agent_messages WHERE run_id=$1 AND role='user'", ["run-intake-deleted"]);
    expect(await processPersistedAgentIntakeV1(persistedInput(missingLease, "run-intake-deleted", planner)))
      .toEqual({ kind: "turn_unavailable", reason: "missing" });
    await cleanupUnprocessedRun("run-intake-deleted");

    await createAgentConversationV1({ db: testDb.db, ownerId, conversationId: "conversation-intake-redacted", createdAt: now });
    const redactedLease = await admitAndLease("run-intake-redacted", "request-intake-redacted", "redacted turn", "conversation-intake-redacted");
    await redactAgentConversationV1({ db: testDb.db, ownerId, conversationId: "conversation-intake-redacted", now });
    expect(await processPersistedAgentIntakeV1(persistedInput(redactedLease, "run-intake-redacted", planner)))
      .toEqual({ kind: "turn_unavailable", reason: "redacted" });
  });

  it("keeps malicious provider exception content out of persisted diagnostics, telemetry, and AI-call state", async () => {
    const secret = "private_token_9c841";
    const before = await snapshotDomainState();
    let telemetry: IntakeTelemetryEventV1 | null = null;
    const planner: AgentPlannerAdapterV1 = {
      providerId: provider, modelId: "synthetic-model-v1",
      async plan() { throw new Error(secret); },
    };
    const result = await processRun({ runId: "run-intake-private-error", requestId: "request-intake-private-error", planner,
      onTelemetry: (event) => { telemetry = event; } });
    expect(result).toMatchObject({ kind: "owned_failure", result: { kind: "blocked", code: "provider_outcome_unknown" } });
    expect(telemetry).toMatchObject({ event: "blocked", reasonCode: "provider_outcome_unknown", provider, model: "synthetic-model-v1" });
    expect(JSON.stringify(telemetry)).not.toContain(secret);

    const run = await testDb.query<{ status: string; failure_code: string | null; budget_state: string }>(
      "SELECT status,failure_code,budget_state FROM agent_runs WHERE user_id=$1 AND id=$2", [ownerId, "run-intake-private-error"],
    );
    expect(run.rows[0]).toEqual({ status: "outcome_unknown", failure_code: "provider_outcome_unknown", budget_state: "uncertain" });
    const stored = await readAgentRunResultV1({ db: testDb.db, ownerId, runId: "run-intake-private-error", now, keys });
    expect(stored.kind).toBe("result");
    expect(JSON.stringify(stored)).not.toContain(secret);
    expect(JSON.stringify(stored)).toContain("provider_outcome_unknown");
    expect(await snapshotDomainState()).toEqual(before);
  });

  it("does not let a stale worker write a failure or release the replacement lease", async () => {
    const staleLease = await admitAndLease("run-intake-stale-worker", "request-intake-stale-worker", "What did I record today?");
    const later = new Date(Date.parse(now) + 31_000).toISOString();
    const activeLease = await claimAgentRunLeaseV1({ db: testDb.db, ownerId, runId: "run-intake-stale-worker", now: later });
    expect(activeLease).not.toBeNull();
    expect(activeLease!.generation).toBeGreaterThan(staleLease.generation);
    let providerCalls = 0;
    const planner: AgentPlannerAdapterV1 = { providerId: provider, modelId: "synthetic-model-v1",
      async plan() { providerCalls += 1; return { kind: "refused", usage: null }; } };
    const result = await processPersistedAgentIntakeV1({
      ...persistedInput(staleLease, "run-intake-stale-worker", planner), now: () => later,
    });
    expect(result).toEqual({ kind: "stale_worker" });
    expect(providerCalls).toBe(0);
    const run = await testDb.query<{ status: string; failure_code: string | null; lease_generation: number }>(
      "SELECT status,failure_code,lease_generation FROM agent_runs WHERE user_id=$1 AND id=$2", [ownerId, "run-intake-stale-worker"],
    );
    expect(run.rows[0]).toEqual({ status: "running", failure_code: null, lease_generation: activeLease!.generation });
    const admission = await testDb.query<{ lease_generation: number; lease_token_hash: string | null }>(
      "SELECT lease_generation,lease_token_hash FROM agent_run_admission WHERE user_id=$1 AND run_id=$2", [ownerId, "run-intake-stale-worker"],
    );
    expect(admission.rows[0]?.lease_generation).toBe(activeLease!.generation);
    expect(admission.rows[0]?.lease_token_hash).not.toBeNull();
    await cleanupUnprocessedRun("run-intake-stale-worker");
  });

  it("preserves settled and uncertain budget state when an oversized intake result is compacted", async () => {
    const message = "Read alpha beta gamma delta epsilon zeta eta theta.";
    const queries = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"];
    const output = { envelopeVersion: 1, kind: "untrusted_model_proposal", plan: { schemaVersion: 1, responseText: "",
      facts: [], readRequests: queries.map((query) => ({ toolId: "read.catalog_search", input: { entityType: "subject", query, limit: 10 } })),
      actionProposals: [] } };
    const plannerFor = (usage: { inputTokens: number; outputTokens: number } | null): AgentPlannerAdapterV1 => ({
      providerId: provider, modelId: "synthetic-model-v1", async plan() { return { kind: "output", usage, output }; },
    });
    const largeReadServices: AgentReadServicesV1 = {
      ...createPostgresAgentReadServicesV1({ db: testDb.db, now }),
      async catalogSearch(_ownerId, request) {
        const long = (char: string, length: number) => char.repeat(length);
        return { schemaVersion: 1, toolId: "read.catalog_search", observedAt: now, complete: true, candidates: Array.from({ length: 5 }, (_, index) => ({
          entityType: request.entityType, id: `${request.query}-${index}`.padEnd(80, "x"), name: long("n", 200),
          aliases: [long("a", 200), long("b", 200), long("c", 200), long("d", 200)], subjectId: null, choices: null,
          revision: long("r", 100),
        })) };
      },
    };
    const ledger = () => createSyntheticIntakeBudgetV1({
      dailyRequestLimit: 10, monthlyRequestLimit: 40, dailyTokenLimit: 100_000, monthlyTokenLimit: 500_000,
      dailyCostLimitMicroUsd: 1_000_000, monthlyCostLimitMicroUsd: 5_000_000, maxOutputTokens: 700,
      inputMicroUsdPerThousandTokens: 1_000, outputMicroUsdPerThousandTokens: 2_000,
    });

    for (const runCase of [
      { runId: "run-intake-large-settled", requestId: "request-intake-large-settled", usage: { inputTokens: 100, outputTokens: 20 }, expected: "settled" },
      { runId: "run-intake-large-uncertain", requestId: "request-intake-large-uncertain", usage: null, expected: "uncertain" },
    ] as const) {
      const lease = await admitAndLease(runCase.runId, runCase.requestId, message);
      const budget = ledger();
      const result = await processPersistedAgentIntakeV1({ ...persistedInput(lease, runCase.runId, plannerFor(runCase.usage)),
        readServices: largeReadServices, budget });
      expect(result).toMatchObject({ kind: "owned_failure", result: { kind: "blocked", code: "intake_result_too_large", budgetState: runCase.expected } });
      expect(budget.snapshot()[0]?.status).toBe(runCase.expected);
      const persisted = await testDb.query<{ status: string; failure_code: string | null; budget_state: string }>(
        "SELECT status,failure_code,budget_state FROM agent_runs WHERE user_id=$1 AND id=$2", [ownerId, runCase.runId],
      );
      expect(persisted.rows[0]).toEqual({ status: "failed", failure_code: "intake_result_too_large", budget_state: runCase.expected });
    }
  });

  it("turns a crash after durable planner admission into an unknown outcome without reissuing", async () => {
    const lease = await admitAndLease("run-intake-crash", "request-intake-crash", "What did I record today?");
    const ownership = await claimAgentIntakeProcessingV1({ db: testDb.db, lease, now, keys });
    expect(ownership.kind).toBe("claimed");
    if (ownership.kind !== "claimed") return;
    await claimAgentPlannerRequestV1({ db: testDb.db, lease: ownership.lease, now, provider, model: "synthetic-model-v1" });
    const plannerCall = vi.fn(async () => ({ kind: "refused" as const, usage: null }));
    const result = await processPersistedAgentIntakeV1(persistedInput(ownership.lease, "run-intake-crash", {
      providerId: provider, modelId: "synthetic-model-v1", plan: plannerCall,
    }));
    expect(result).toEqual({ kind: "provider_outcome_unknown" });
    expect(plannerCall).not.toHaveBeenCalled();
    const state = await testDb.query<{ status: string; planner_request_count: number; failure_code: string | null }>(
      "SELECT status,planner_request_count,failure_code FROM agent_runs WHERE user_id=$1 AND id=$2", [ownerId, "run-intake-crash"],
    );
    expect(state.rows[0]).toEqual({ status: "outcome_unknown", planner_request_count: 1, failure_code: null });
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

  async function admitAndLease(runId: string, requestId: string, message: string, targetConversationId = conversationId): Promise<RunLeaseV1> {
    const admission = await admitAgentRunV1({ db: testDb.db, ownerId, runId, conversationId: targetConversationId,
      clientRequestId: requestId,
      requestFingerprintEnvelope: await requestEnvelope(runId, canonicalFingerprintInputV1({ clientRequestId: requestId, message })),
      intentVersion: "intake-v1", catalogVersion: "agent-tools-v1", now, keys, initialUserMessage: { messageId: `message-${runId}`, content: message } });
    expect(admission).toEqual({ kind: "created", runId });
    const lease = await claimAgentRunLeaseV1({ db: testDb.db, ownerId, runId, now });
    expect(lease).not.toBeNull();
    return lease!;
  }

  async function cleanupUnprocessedRun(runId: string) {
    await testDb.query("UPDATE agent_run_admission SET lease_token_hash=NULL,lease_expires_at=NULL,updated_at=$1 WHERE user_id=$2 AND run_id=$3", [now, ownerId, runId]);
    await testDb.query("UPDATE agent_runs SET status='failed',terminal_at=$1,failure_code='turn_unavailable',updated_at=$1 WHERE user_id=$2 AND id=$3 AND status='running'", [now, ownerId, runId]);
  }

  async function processRun(input: {
    runId: string;
    requestId: string;
    planner: AgentPlannerAdapterV1;
    signal?: AbortSignal;
    onTelemetry?: (event: IntakeTelemetryEventV1) => void;
  }) {
    const message = "Add a personal task called 'Review synthetic notes' and tell me what I recorded today.";
    const admission = await admitAgentRunV1({
      db: testDb.db, ownerId, runId: input.runId, conversationId, clientRequestId: input.requestId,
      requestFingerprintEnvelope: await requestEnvelope(input.runId, canonicalFingerprintInputV1({ clientRequestId: input.requestId, message })), intentVersion: "intake-v1",
      catalogVersion: "agent-tools-v1", now, keys,
      initialUserMessage: { messageId: `message-${input.runId}`, content: message },
    });
    expect(admission).toEqual({ kind: "created", runId: input.runId });
    const lease = await claimAgentRunLeaseV1({ db: testDb.db, ownerId, runId: input.runId, now });
    expect(lease).not.toBeNull();
    return processPersistedAgentIntakeV1(persistedInput(lease!, input.runId, input.planner, input.signal, input.onTelemetry));
  }

  function persistedInput(lease: RunLeaseV1, runId: string, planner: AgentPlannerAdapterV1, signal?: AbortSignal,
    onTelemetry?: (event: IntakeTelemetryEventV1) => void) {
    return {
      db: testDb.db, keys, lease, assistantMessageId: `assistant-${runId}`, now: () => now,
      dateEnvironment: { now, timeZone: "Asia/Tehran", rolloverHour: 4 },
      providerPolicyReader: { read: async () => ({ enabled: true, providerCallsEnabled: true, disableAll: false, provider,
        model: "synthetic-model-v1", purpose: "agent_intake_planning", policyVersion }) }, securityNow: () => now,
      consentReader: createPostgresProviderConsentReaderV1(testDb.db),
      contextSource: createPostgresAgentProviderContextSourceV1({ db: testDb.db }),
      readServices: createPostgresAgentReadServicesV1({ db: testDb.db, now }),
      budget: createSyntheticIntakeBudgetV1({
        dailyRequestLimit: 10, monthlyRequestLimit: 40, dailyTokenLimit: 100_000, monthlyTokenLimit: 500_000,
        dailyCostLimitMicroUsd: 1_000_000, monthlyCostLimitMicroUsd: 5_000_000, maxOutputTokens: 700,
        inputMicroUsdPerThousandTokens: 1_000, outputMicroUsdPerThousandTokens: 2_000,
      }),
      planner, signal, onTelemetry,
    };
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
