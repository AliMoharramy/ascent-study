import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "@/db/testing";
import { focusSessions, habits, habitLogs, personalTasks, quests } from "@/db/schema";
import { createUser } from "./auth";
import { completeFocusBlock, completedFocusReceipt, discardFocus, FocusConflict, focusMinutesByGameDay, idlePause, manualFocus, minutesForDay, openSession, pauseFocus, resumeFocus, startFocus, stopFocus } from "./focus";
import { listEvents } from "@/events/store";

let fixture: TestDb;
let userId: string;
const now = new Date("2026-11-14T00:29:00Z");
beforeEach(async () => {
  fixture = await createTestDb({ label: "focus" });
  userId = await createUser(fixture.db, { username: "focus", name: "Focus", password: "local test password" });
});
afterEach(async () => { await fixture?.close(); });

describe("PostgreSQL focus transactions", () => {
  it("returns the original session for concurrent retries, including after stop", async () => {
    const db = fixture.db;
    const input = { kind: "video" as const, clientRequestId: "start" };
    const sessions = await Promise.all(Array.from({ length: 6 }, () => startFocus(db, userId, input, { now })));
    expect(new Set(sessions.map((r) => r.id)).size).toBe(1);
    expect(await db.select().from(focusSessions)).toHaveLength(1);
    await expect(startFocus(db, userId, { kind: "tests", clientRequestId: "start" }, { now })).rejects.toThrow(FocusConflict);
    const stopped = await stopFocus(db, userId, new Date("2026-11-14T00:49:00Z"));
    expect(stopped).toMatchObject({ minutes: 20, gameDay: "2026-11-13" });
    expect((await startFocus(db, userId, input, { now })).id).toBe(stopped.id);
    expect(await openSession(db, userId)).toBeUndefined();
    expect(await listEvents(db, userId, "focus.started")).toHaveLength(1);
  });

  it("allows only one winner for different simultaneous start requests", async () => {
    const results = await Promise.allSettled([startFocus(fixture.db, userId, { clientRequestId: "one" }, { now }), startFocus(fixture.db, userId, { clientRequestId: "two" }, { now })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = results.find((r) => r.status === "rejected");
    expect(failed?.status === "rejected" && failed.reason).toBeInstanceOf(FocusConflict);
  });

  it("persists the selected task source, ID, and title across focus transitions", async () => {
    const started = await startFocus(fixture.db, userId, {
      kind: "video",
      taskSource: "Courses",
      taskId: "lesson-17",
      taskTitle: "Review chapter 4",
    }, { now });
    expect(started).toMatchObject({
      taskSource: "Courses",
      taskId: "lesson-17",
      taskTitle: "Review chapter 4",
    });

    await pauseFocus(fixture.db, userId, new Date("2026-11-14T00:39:00Z"));
    expect(await openSession(fixture.db, userId)).toMatchObject({
      id: started.id,
      taskSource: "Courses",
      taskId: "lesson-17",
      taskTitle: "Review chapter 4",
      status: "paused",
    });
  });

  it.each(["pause", "resume", "stop", "discard", "idle"] as const)(
    "does not let a stale %s request mutate a replacement session",
    async (operation) => {
      const stale = await startFocus(fixture.db, userId, {
        kind: "video",
        clientRequestId: `stale-${operation}`,
      }, { now });
      await discardFocus(fixture.db, userId, new Date(now.getTime() + 1_000), stale.id);

      const replacement = await startFocus(fixture.db, userId, {
        kind: "tests",
        taskTitle: "Replacement session",
        clientRequestId: `replacement-${operation}`,
      }, { now: new Date(now.getTime() + 2_000) });
      let expectedStatus: "running" | "paused" = "running";
      if (operation === "resume") {
        await pauseFocus(fixture.db, userId, new Date(now.getTime() + 3_000), replacement.id);
        expectedStatus = "paused";
      }

      const staleAction = () => {
        const actionAt = new Date(now.getTime() + 4_000);
        switch (operation) {
          case "pause": return pauseFocus(fixture.db, userId, actionAt, stale.id);
          case "resume": return resumeFocus(fixture.db, userId, actionAt, stale.id);
          case "stop": return stopFocus(fixture.db, userId, actionAt, stale.id);
          case "discard": return discardFocus(fixture.db, userId, actionAt, stale.id);
          case "idle": return idlePause(fixture.db, userId, actionAt, stale.id);
        }
      };

      await expect(staleAction()).rejects.toBeInstanceOf(FocusConflict);
      expect(await openSession(fixture.db, userId)).toMatchObject({
        id: replacement.id,
        status: expectedStatus,
        taskTitle: "Replacement session",
      });
      await discardFocus(fixture.db, userId, new Date(now.getTime() + 5_000), replacement.id);
    },
  );

  it("returns completion receipts only for the exact owner's completed nonmanual session", async () => {
    const completed = await startFocus(fixture.db, userId, {
      kind: "tests",
      clientRequestId: "receipt-complete",
    }, { now });
    await stopFocus(fixture.db, userId, new Date(now.getTime() + 7 * 60_000), completed.id);
    const receipt = await completedFocusReceipt(fixture.db, userId, completed.id);
    expect(receipt).toMatchObject({ sessionId: completed.id, kind: "tests", minutes: 7 });
    expect(await completedFocusReceipt(fixture.db, userId, completed.id)).toEqual(receipt);

    // The schema intentionally permits one user; a distinct owner key models a cross-owner lookup.
    const otherUserId = "another-focus-owner";
    expect(await completedFocusReceipt(fixture.db, otherUserId, completed.id)).toBeNull();

    const running = await startFocus(fixture.db, userId, { clientRequestId: "receipt-running" }, { now });
    expect(await completedFocusReceipt(fixture.db, userId, running.id)).toBeNull();
    await pauseFocus(fixture.db, userId, new Date(now.getTime() + 1_000), running.id);
    expect(await completedFocusReceipt(fixture.db, userId, running.id)).toBeNull();
    await discardFocus(fixture.db, userId, new Date(now.getTime() + 2_000), running.id);
    expect(await completedFocusReceipt(fixture.db, userId, running.id)).toBeNull();

    const manual = await manualFocus(fixture.db, userId, {
      day: "2026-11-13",
      start: "12:00",
      minutes: 7,
      kind: "tests",
      clientRequestId: "receipt-manual",
    }, { tz: "UTC", rolloverHour: 0, now });
    expect(await completedFocusReceipt(fixture.db, userId, manual.id)).toBeNull();
  });

  it("stops at 25 active minutes and completes the selected personal task once", async () => {
    const taskId = "mine-focus-block";
    await fixture.db.insert(personalTasks).values({
      id: taskId,
      userId,
      title: "Review chapter 4",
      status: "open",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      completedAt: null,
    });
    const started = await startFocus(fixture.db, userId, {
      kind: "video",
      taskSource: "Mine",
      taskId,
      taskTitle: "Review chapter 4",
    }, { now });

    const early = await completeFocusBlock(fixture.db, userId, started.id, new Date(now.getTime() + 24 * 60_000 + 59_000));
    expect(early.blockCompleted).toBe(false);
    expect(early.session.status).toBe("running");

    const completed = await completeFocusBlock(fixture.db, userId, started.id, new Date(now.getTime() + 25 * 60_000 + 30_000));
    expect(completed).toMatchObject({
      blockCompleted: true,
      taskAutoCompleted: true,
      session: {
        status: "ended",
        minutes: 25,
        endedAt: "2026-11-14T00:54:00.000Z",
        taskAutoCompleted: true,
      },
    });
    expect(await fixture.db.select().from(personalTasks)).toMatchObject([{ id: taskId, status: "done" }]);
    expect(await completedFocusReceipt(fixture.db, userId, started.id)).toMatchObject({
      sessionId: started.id,
      kind: "video",
      minutes: 25,
      taskAutoCompleted: true,
    });

    const retry = await completeFocusBlock(fixture.db, userId, started.id, new Date(now.getTime() + 26 * 60_000));
    expect(retry).toMatchObject({ blockCompleted: true, taskAutoCompleted: true, session: { id: started.id } });
    const stoppedEvents = await listEvents(fixture.db, userId, "focus.stopped");
    expect(stoppedEvents).toHaveLength(1);
    expect(stoppedEvents[0]).toMatchObject({
      clientRequestId: `focus-block-${started.id}`,
      payload: { request: { sessionId: started.id, blockMinutes: 25 }, taskAutoCompleted: true },
    });
    expect(await listEvents(fixture.db, userId, "personal_task.completed")).toHaveLength(1);
  });

  it("leaves activity-driven Today quests to their tracked progress", async () => {
    const habitId = "focus-block-habit";
    const questId = "today-activity-quest";
    await fixture.db.insert(habits).values({
      id: habitId,
      userId,
      title: "Run for 20 minutes",
      pillar: "body",
      tiersJson: JSON.stringify({ seed: 1, standard: 2, stretch: 3 }),
      metricJson: JSON.stringify({ type: "minutes", unit: "minutes" }),
      status: "active",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
    await fixture.db.insert(quests).values({
      id: questId,
      userId,
      date: "2026-11-13",
      kind: "pillar",
      title: "Run for 20 minutes",
      tiersJson: JSON.stringify({ seed: "Seed", standard: "Standard", stretch: "Stretch" }),
      targetJson: JSON.stringify({ metric: "minutes", seed: 10, standard: 20, stretch: 30 }),
      habitId,
      status: "open",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
    const started = await startFocus(fixture.db, userId, {
      kind: "video",
      taskSource: "Today",
      taskId: questId,
      taskTitle: "Run for 20 minutes",
    }, { now });

    const result = await completeFocusBlock(fixture.db, userId, started.id, new Date(now.getTime() + 25 * 60_000));

    expect(result).toMatchObject({ blockCompleted: true, taskAutoCompleted: false });
    expect(await fixture.db.select().from(habitLogs)).toHaveLength(0);
    expect(await listEvents(fixture.db, userId, "habit.logged")).toHaveLength(0);
  });

  it("does not let discard erase a block once 25 active minutes have elapsed", async () => {
    const started = await startFocus(fixture.db, userId, { kind: "review" }, { now });
    const result = await discardFocus(fixture.db, userId, new Date(now.getTime() + 25 * 60_000));

    expect(result).toMatchObject({
      blockCompleted: true,
      taskAutoCompleted: false,
      session: { id: started.id, status: "ended", minutes: 25 },
    });
    expect(await listEvents(fixture.db, userId, "focus.discarded")).toHaveLength(0);
    expect(await listEvents(fixture.db, userId, "focus.stopped")).toHaveLength(1);
  });

  it("increments idle pauses once per running-to-paused transition", async () => {
    const db = fixture.db;
    await startFocus(db, userId, {}, { now });
    const later = new Date("2026-11-14T00:39:00Z");
    await Promise.all(Array.from({ length: 5 }, () => idlePause(db, userId, later)));
    expect(await openSession(db, userId)).toMatchObject({ status: "paused", idlePauses: 1 });
    await resumeFocus(db, userId, later);
    await idlePause(db, userId, new Date("2026-11-14T00:49:00Z"));
    expect(await openSession(db, userId)).toMatchObject({ idlePauses: 2 });
  });

  it("deduplicates manual entries and returns the original result on retry", async () => {
    const db = fixture.db;
    const input = { day: "2026-11-13", start: "12:00", minutes: 20, clientRequestId: "manual" };
    const results = await Promise.all([manualFocus(db, userId, input, { now }), manualFocus(db, userId, input, { now })]);
    expect(results[0]).toBeTruthy();
    expect(results[1]).toEqual(results[0]);
    expect(await minutesForDay(db, userId, "2026-11-13")).toBe(20);
    await expect(manualFocus(db, userId, { ...input, minutes: 21 }, { now })).rejects.toThrow(FocusConflict);
  });

  it("summarizes recorded and live focus by Game Day without changing the weekly boundary", async () => {
    const db = fixture.db;
    const entryNow = new Date("2026-11-22T12:00:00Z");
    for (const entry of [
      { day: "2026-11-13", start: "08:00", minutes: 7, clientRequestId: "before-week" },
      { day: "2026-11-14", start: "08:00", minutes: 11, clientRequestId: "week-start" },
      { day: "2026-11-17", start: "08:00", minutes: 5, clientRequestId: "week-middle" },
      { day: "2026-11-20", start: "08:00", minutes: 13, clientRequestId: "week-end" },
      { day: "2026-11-21", start: "08:00", minutes: 17, clientRequestId: "after-week" },
    ]) {
      await manualFocus(db, userId, entry, { tz: "UTC", rolloverHour: 0, now: entryNow });
    }

    const weekStart = "2026-11-14"; // Saturday, preserving the existing Game Day week boundary.
    const weekEnd = "2026-11-20";
    const completedOnly = await focusMinutesByGameDay(db, userId, weekStart, weekEnd, entryNow);
    expect(Object.values(completedOnly).reduce((sum, day) => sum + day.todayRecordedMinutes, 0)).toBe(29);
    expect(Object.keys(completedOnly).filter((day) => completedOnly[day]!.todayRecordedMinutes > 0)).toHaveLength(3);
    expect(completedOnly).not.toHaveProperty("2026-11-13");
    expect(completedOnly).not.toHaveProperty("2026-11-21");

    const startAt = new Date("2026-11-16T12:00:00Z");
    await startFocus(db, userId, { kind: "tests" }, { tz: "UTC", rolloverHour: 0, now: startAt });
    const runningAt = new Date(startAt.getTime() + 8 * 60_000);
    const whileRunning = await focusMinutesByGameDay(db, userId, weekStart, weekEnd, runningAt);
    expect(whileRunning["2026-11-16"]).toEqual({ todayMinutes: 8, todayRecordedMinutes: 0 });
    expect(await minutesForDay(db, userId, "2026-11-16", runningAt)).toBe(8);

    await pauseFocus(db, userId, runningAt);
    const pausedAt = new Date(startAt.getTime() + 15 * 60_000);
    const whilePaused = await focusMinutesByGameDay(db, userId, weekStart, weekEnd, pausedAt);
    expect(whilePaused["2026-11-16"]).toEqual({ todayMinutes: 8, todayRecordedMinutes: 0 });
    expect(Object.values(whilePaused).reduce((sum, day) => sum + day.todayRecordedMinutes, 0)).toBe(29);

    await discardFocus(db, userId, pausedAt);
    const afterDiscard = await focusMinutesByGameDay(db, userId, weekStart, weekEnd, pausedAt);
    expect(afterDiscard["2026-11-16"]).toBeUndefined();
    expect(Object.keys(afterDiscard).filter((day) => afterDiscard[day]!.todayRecordedMinutes > 0)).toHaveLength(3);
    expect(Object.values(afterDiscard).reduce((sum, day) => sum + day.todayRecordedMinutes, 0)).toBe(29);

    const completedStart = new Date("2026-11-16T13:00:00Z");
    await startFocus(db, userId, { kind: "video" }, { tz: "UTC", rolloverHour: 0, now: completedStart });
    const ended = await stopFocus(db, userId, new Date(completedStart.getTime() + 26 * 60_000));
    expect(ended).toMatchObject({ status: "ended", minutes: 25, gameDay: "2026-11-16" });
    const afterCompletion = await focusMinutesByGameDay(db, userId, weekStart, weekEnd, new Date(completedStart.getTime() + 26 * 60_000));
    expect(afterCompletion["2026-11-16"]).toEqual({ todayMinutes: 25, todayRecordedMinutes: 25 });
    expect(Object.keys(afterCompletion).filter((day) => afterCompletion[day]!.todayRecordedMinutes > 0)).toHaveLength(4);
    expect(Object.values(afterCompletion).reduce((sum, day) => sum + day.todayRecordedMinutes, 0)).toBe(54);
  });
});
