import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "@/db/testing";
import { reviewCards, studyLogReviews, studyLogs } from "@/db/schema";
import { addDaysIso } from "@/i18n/jalali";
import { gameDay } from "@/lib/time";
import { createUser } from "./auth";
import { dueCardSummary } from "./forge";
import { dueStudyLogReviewSummary } from "./studyLogs";

let fixture: TestDb;
let ownerId: string;
let otherOwnerId: string;
const today = gameDay(new Date(), "Asia/Tehran", 4);
const yesterday = addDaysIso(today, -1);
const twoDaysAgo = addDaysIso(today, -2);
const tomorrow = addDaysIso(today, 1);
const at = new Date().toISOString();

beforeEach(async () => {
  fixture = await createTestDb({ label: "today-queue" });
  // The production singleton index is an ADR-enforced product invariant. Drop it only in this isolated test schema
  // so owner filtering is exercised against populated rows for two real users.
  await fixture.query('DROP INDEX "uq_users_singleton"');
  ownerId = await createUser(fixture.db, { username: "today-queue-owner", name: "Owner", password: "local test password" });
  otherOwnerId = await createUser(fixture.db, { username: "today-queue-other", name: "Other owner", password: "local test password" });
});

afterEach(async () => { await fixture?.close(); });

describe("Today learning queue summaries", () => {
  it("keeps populated adaptive and fixed queues owner-scoped, pending-only, and bounded", async () => {
    await fixture.db.insert(reviewCards).values([
      { id: "adaptive-overdue", userId: ownerId, refType: "error", refId: "e1", front: "Overdue question", back: "Private answer", step: 0, reps: 1, dueOn: yesterday, createdAt: at, updatedAt: at },
      { id: "adaptive-today", userId: ownerId, refType: "manual", refId: null, front: "Due today", back: "Private answer", step: 0, reps: 0, dueOn: today, createdAt: at, updatedAt: at },
      { id: "adaptive-future", userId: ownerId, refType: "manual", refId: null, front: "Future question", back: "Private answer", step: 0, reps: 0, dueOn: tomorrow, createdAt: at, updatedAt: at },
      { id: "adaptive-other", userId: otherOwnerId, refType: "manual", refId: null, front: "Other owner question", back: "Other private answer", step: 0, reps: 0, dueOn: twoDaysAgo, createdAt: at, updatedAt: at },
    ]);

    await fixture.db.insert(studyLogs).values([
      { id: "fixed-log-owner", userId: ownerId, clientRequestId: "fixed-owner", topic: "BFS recall", studiedOn: today, sourceText: "Source notes", status: "scheduled", decision: "schedule", reason: "", createdAt: at, updatedAt: at },
      { id: "fixed-log-other", userId: otherOwnerId, clientRequestId: "fixed-other", topic: "Other owner recall", studiedOn: today, sourceText: "Other source notes", status: "scheduled", decision: "schedule", reason: "", createdAt: at, updatedAt: at },
      { id: "fixed-log-done", userId: ownerId, clientRequestId: "fixed-done", topic: "Done review", studiedOn: today, sourceText: "Done source", status: "scheduled", decision: "schedule", reason: "", createdAt: at, updatedAt: at },
      { id: "fixed-log-skipped", userId: ownerId, clientRequestId: "fixed-skipped", topic: "Skipped review", studiedOn: today, sourceText: "Skipped source", status: "scheduled", decision: "schedule", reason: "", createdAt: at, updatedAt: at },
      { id: "fixed-log-canceled", userId: ownerId, clientRequestId: "fixed-canceled", topic: "Canceled review", studiedOn: today, sourceText: "Canceled source", status: "scheduled", decision: "schedule", reason: "", createdAt: at, updatedAt: at },
    ]);
    await fixture.db.insert(studyLogReviews).values([
      { id: "fixed-overdue", userId: ownerId, studyLogId: "fixed-log-owner", checkpoint: 1, offsetDays: 3, front: "Question", back: "Private answer", scheduledOn: twoDaysAgo, dueOn: twoDaysAgo, status: "pending", doneOn: null, createdAt: at, updatedAt: at },
      { id: "fixed-overdue-2", userId: ownerId, studyLogId: "fixed-log-owner", checkpoint: 2, offsetDays: 7, front: "Question", back: "Private answer", scheduledOn: yesterday, dueOn: yesterday, status: "pending", doneOn: null, createdAt: at, updatedAt: at },
      { id: "fixed-today", userId: ownerId, studyLogId: "fixed-log-owner", checkpoint: 3, offsetDays: 14, front: "Question", back: "Private answer", scheduledOn: today, dueOn: today, status: "pending", doneOn: null, createdAt: at, updatedAt: at },
      { id: "fixed-future", userId: ownerId, studyLogId: "fixed-log-owner", checkpoint: 4, offsetDays: 30, front: "Question", back: "Private answer", scheduledOn: tomorrow, dueOn: tomorrow, status: "pending", doneOn: null, createdAt: at, updatedAt: at },
      { id: "fixed-done", userId: ownerId, studyLogId: "fixed-log-done", checkpoint: 1, offsetDays: 3, front: "Question", back: "Private answer", scheduledOn: twoDaysAgo, dueOn: twoDaysAgo, status: "done", doneOn: today, createdAt: at, updatedAt: at },
      { id: "fixed-skipped", userId: ownerId, studyLogId: "fixed-log-skipped", checkpoint: 1, offsetDays: 3, front: "Question", back: "Private answer", scheduledOn: twoDaysAgo, dueOn: twoDaysAgo, status: "skipped", doneOn: null, createdAt: at, updatedAt: at },
      { id: "fixed-canceled", userId: ownerId, studyLogId: "fixed-log-canceled", checkpoint: 1, offsetDays: 3, front: "Question", back: "Private answer", scheduledOn: twoDaysAgo, dueOn: twoDaysAgo, status: "canceled", doneOn: null, createdAt: at, updatedAt: at },
      { id: "fixed-other", userId: otherOwnerId, studyLogId: "fixed-log-other", checkpoint: 1, offsetDays: 3, front: "Question", back: "Other private answer", scheduledOn: twoDaysAgo, dueOn: twoDaysAgo, status: "pending", doneOn: null, createdAt: at, updatedAt: at },
    ]);

    const adaptive = await dueCardSummary(fixture.db, ownerId, today, 1);
    const fixed = await dueStudyLogReviewSummary(fixture.db, ownerId, today, 1);

    expect(adaptive).toEqual({ count: 2, cards: [{ id: "adaptive-overdue", front: "Overdue question", dueOn: yesterday, refType: "error" }] });
    expect(adaptive.cards[0]).not.toHaveProperty("back");
    expect(fixed).toEqual({ count: 3, reviews: [{ id: "fixed-overdue", dueOn: twoDaysAgo, topic: "BFS recall" }] });
    expect(fixed.reviews[0]).not.toHaveProperty("front");
    expect(fixed.reviews[0]).not.toHaveProperty("back");

    expect(await dueCardSummary(fixture.db, otherOwnerId, today)).toEqual({ count: 1, cards: [{ id: "adaptive-other", front: "Other owner question", dueOn: twoDaysAgo, refType: "manual" }] });
    expect(await dueStudyLogReviewSummary(fixture.db, otherOwnerId, today)).toEqual({ count: 1, reviews: [{ id: "fixed-other", dueOn: twoDaysAgo, topic: "Other owner recall" }] });
  });
});
