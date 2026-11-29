import { describe, expect, it } from "vitest";
import { gameDay, gameDayBounds } from "@/lib/time";
import { resolveTodayRecommendation, type TodayRecommendationContext } from "./nextBestAction";

const known = <T>(value: T) => ({ state: "available" as const, value });

function context(overrides: Partial<TodayRecommendationContext> = {}): TodayRecommendationContext {
  return {
    gameDay: "2026-11-28",
    now: "2026-11-28T12:00:00.000Z",
    timeZone: "Asia/Tehran",
    rolloverHour: 4,
    session: known(null),
    currentDay: known("open"),
    modes: known({ restDay: false, baseline: false, finalAscent: false }),
    reflection: known({ checkinSaved: false, nightlySaved: false }),
    reviews: known({ adaptive: 0, fixed: 0 }),
    core: known({
      state: "eligible",
      tierDone: null,
      progress: 0,
      targets: { seed: 2, standard: 45, stretch: 60 },
    }),
    priorities: known({ actionable: 0, comeback: false }),
    focus: known({ recordedMinutes: 0, goalMinutes: 90, goalTier: "standard" }),
    completion: null,
    ...overrides,
  };
}

describe("Today next best action", () => {
  it.each([
    {
      name: "running focus precedes every advisory mode",
      input: () =>
        context({
          session: known({ status: "running", kind: "video" }),
          currentDay: known("closed"),
          modes: known({ restDay: true, baseline: true, finalAscent: true }),
          completion: {
            sessionId: "finished",
            kind: "tests",
            gameDay: "2026-11-28",
            minutes: 25,
            taskAutoCompleted: false,
          },
          reviews: known({ adaptive: 2, fixed: 1 }),
        }),
      expected: ["focus-running", "active-session", "focus-controls"],
    },
    {
      name: "paused focus precedes rest and due reviews",
      input: () =>
        context({
          session: known({ status: "paused", kind: "review" }),
          modes: known({ restDay: true, baseline: false, finalAscent: true }),
          reviews: known({ adaptive: 1, fixed: 0 }),
        }),
      expected: ["focus-resume", "paused-session", "focus-resume"],
    },
    {
      name: "a real close record is represented before rest mode",
      input: () =>
        context({
          currentDay: known("closed"),
          modes: known({ restDay: true, baseline: false, finalAscent: false }),
        }),
      expected: ["day-closed", "existing-day-close", "checkin"],
    },
    {
      name: "rest day precedes a recent completion and reviews",
      input: () =>
        context({
          modes: known({ restDay: true, baseline: false, finalAscent: false }),
          completion: {
            sessionId: "finished",
            kind: "video",
            gameDay: "2026-11-28",
            minutes: 25,
            taskAutoCompleted: false,
          },
          reviews: known({ adaptive: 1, fixed: 2 }),
        }),
      expected: ["rest-day", "rest-day-optional", "mini-run"],
    },
    {
      name: "late reflection precedes due reviews and Core",
      input: () =>
        context({
          now: "2026-11-28T20:00:00.000Z",
          reflection: known({ checkinSaved: false, nightlySaved: false }),
          reviews: known({ adaptive: 2, fixed: 1 }),
        }),
      expected: ["reflection-checkin", "late-reflection", "checkin"],
    },
    {
      name: "nightly review is next when the check-in was saved",
      input: () =>
        context({
          now: "2026-11-28T20:00:00.000Z",
          reflection: known({ checkinSaved: true, nightlySaved: false }),
        }),
      expected: ["reflection-nightly", "late-reflection", "nightly-review"],
    },
    {
      name: "mixed due queues keep their exact types and counts",
      input: () => context({ reviews: known({ adaptive: 3, fixed: 2 }) }),
      expected: ["due-reviews-mixed", "due-reviews", "forge-review"],
    },
    {
      name: "Final Ascent reviews first when work is due",
      input: () =>
        context({
          modes: known({ restDay: false, baseline: false, finalAscent: true }),
          reviews: known({ adaptive: 1, fixed: 0 }),
        }),
      expected: ["due-reviews-adaptive", "due-reviews", "forge-review"],
    },
    {
      name: "Final Ascent offers the final kit instead of new material",
      input: () =>
        context({
          modes: known({ restDay: false, baseline: false, finalAscent: true }),
          core: known({
            state: "eligible",
            tierDone: null,
            progress: 0,
            targets: { seed: 2, standard: 45, stretch: 60 },
          }),
          priorities: known({ actionable: 2, comeback: false }),
        }),
      expected: ["final-kit", "final-ascent", "final-kit"],
    },
    {
      name: "Baseline Core guidance never invokes penalties",
      input: () => context({ modes: known({ restDay: false, baseline: true, finalAscent: false }) }),
      expected: ["baseline-core", "baseline-observe", "focus-start"],
    },
    {
      name: "a Seed Core remains eligible for Standard progress",
      input: () =>
        context({
          core: known({
            state: "eligible",
            tierDone: "seed",
            progress: 2,
            targets: { seed: 2, standard: 45, stretch: 60 },
          }),
        }),
      expected: ["core-progress", "unfinished-core", "focus-start"],
    },
    {
      name: "a Standard Core points to optional Stretch progress",
      input: () =>
        context({
          core: known({
            state: "eligible",
            tierDone: "standard",
            progress: 45,
            targets: { seed: 2, standard: 45, stretch: 60 },
          }),
        }),
      expected: ["core-stretch", "optional-core-stretch", "focus-start"],
    },
    {
      name: "Baseline keeps Core logging guidance ahead of optional Stretch",
      input: () =>
        context({
          modes: known({ restDay: false, baseline: true, finalAscent: false }),
          core: known({
            state: "eligible",
            tierDone: "standard",
            progress: 45,
            targets: { seed: 2, standard: 45, stretch: 60 },
          }),
          priorities: known({ actionable: 1, comeback: true }),
        }),
      expected: ["baseline-core", "baseline-observe", "focus-start"],
    },
    {
      name: "Rest Day takes precedence over optional Stretch",
      input: () =>
        context({
          modes: known({ restDay: true, baseline: false, finalAscent: false }),
          core: known({
            state: "eligible",
            tierDone: "standard",
            progress: 45,
            targets: { seed: 2, standard: 45, stretch: 60 },
          }),
        }),
      expected: ["rest-day", "rest-day-optional", "mini-run"],
    },
    {
      name: "Final Ascent keeps its review-only kit ahead of optional Stretch",
      input: () =>
        context({
          modes: known({ restDay: false, baseline: false, finalAscent: true }),
          core: known({
            state: "eligible",
            tierDone: "standard",
            progress: 45,
            targets: { seed: 2, standard: 45, stretch: 60 },
          }),
        }),
      expected: ["final-kit", "final-ascent", "final-kit"],
    },
    {
      name: "unfinished primary priorities outrank optional Core Stretch",
      input: () =>
        context({
          core: known({
            state: "eligible",
            tierDone: "standard",
            progress: 45,
            targets: { seed: 2, standard: 45, stretch: 60 },
          }),
          priorities: known({ actionable: 1, comeback: false }),
        }),
      expected: ["daily-priorities", "remaining-priorities", "daily-agenda"],
    },
    {
      name: "an available Comeback outranks optional Core Stretch",
      input: () =>
        context({
          core: known({
            state: "eligible",
            tierDone: "standard",
            progress: 45,
            targets: { seed: 2, standard: 45, stretch: 60 },
          }),
          priorities: known({ actionable: 1, comeback: true }),
        }),
      expected: ["comeback", "comeback-quest", "daily-agenda"],
    },
    {
      name: "a Stretch Core is no longer unfinished",
      input: () =>
        context({
          core: known({
            state: "eligible",
            tierDone: "stretch",
            progress: 60,
            targets: { seed: 2, standard: 45, stretch: 60 },
          }),
          priorities: known({ actionable: 2, comeback: false }),
        }),
      expected: ["daily-priorities", "remaining-priorities", "daily-agenda"],
    },
    {
      name: "No-Core days continue to existing priorities",
      input: () =>
        context({ core: known({ state: "none" }), priorities: known({ actionable: 1, comeback: false }) }),
      expected: ["daily-priorities", "remaining-priorities", "daily-agenda"],
    },
    {
      name: "Comeback is recommended once when mode constraints allow it",
      input: () =>
        context({ core: known({ state: "none" }), priorities: known({ actionable: 2, comeback: true }) }),
      expected: ["comeback", "comeback-quest", "daily-agenda"],
    },
    {
      name: "unknown review counts do not become a zero-due claim",
      input: () => context({ reviews: { state: "unavailable" } }),
      expected: ["context-unavailable", "unknown-context", "quick-actions"],
    },
    {
      name: "invalid review counts do not become a zero-due claim",
      input: () => context({ reviews: known({ adaptive: Number.NaN, fixed: 0 }) }),
      expected: ["context-unavailable", "unknown-context", "quick-actions"],
    },
    {
      name: "unknown current focus suppresses a potentially stale completion",
      input: () => context({
        session: { state: "unavailable" },
        completion: { sessionId: "finished", kind: "video", gameDay: "2026-11-28", minutes: 25, taskAutoCompleted: false },
      }),
      expected: ["context-unavailable", "unknown-context", "quick-actions"],
    },
    {
      name: "unknown Core state does not become a No-Core claim",
      input: () =>
        context({
          reviews: known({ adaptive: 0, fixed: 0 }),
          core: { state: "unavailable" },
        }),
      expected: ["context-unavailable", "unknown-context", "quick-actions"],
    },
    {
      name: "saved reflection is complete without a closed-day claim",
      input: () =>
        context({
          reflection: known({ checkinSaved: true, nightlySaved: true }),
          core: known({ state: "none" }),
        }),
      expected: ["no-plan", "no-actionable-work", "quick-actions"],
    },
    {
      name: "a completion prompt is suppressed when a newer session is active",
      input: () =>
        context({
          session: known({ status: "running", kind: "other" }),
          completion: {
            sessionId: "old",
            kind: "video",
            gameDay: "2026-11-28",
            minutes: 20,
            taskAutoCompleted: false,
          },
        }),
      expected: ["focus-running", "active-session", "focus-controls"],
    },
    {
      name: "a stale completion from a prior Game Day is ignored",
      input: () =>
        context({
          completion: {
            sessionId: "old",
            kind: "tests",
            gameDay: "2026-11-27",
            minutes: 25,
            taskAutoCompleted: false,
          },
          core: known({ state: "none" }),
        }),
      expected: ["no-plan", "no-actionable-work", "quick-actions"],
    },
  ])("$name", ({ input, expected }) => {
    const result = resolveTodayRecommendation(input());
    expect([result.actionId, result.reasonCode, result.target]).toEqual(expected);
  });

  it.each([
    ["video", "post-learning", "study-log"],
    ["tests", "post-tests", "tests"],
    ["review", "post-review", "forge-review"],
    ["analysis", "post-analysis", "forge-errors"],
    ["forge", "post-forge", "forge-review"],
    ["other", "post-other", "quick-actions"],
  ] as const)("routes a confirmed %s completion to its existing workflow", (kind, actionId, target) => {
    const result = resolveTodayRecommendation(
      context({
        core: known({ state: "none" }),
        completion: {
          sessionId: `session-${kind}`,
          kind,
          gameDay: "2026-11-28",
          minutes: 7,
          taskAutoCompleted: false,
        },
      }),
    );
    expect([result.actionId, result.target]).toEqual([actionId, target]);
    expect(result.description).toContain(`Recorded session: ${kind[0]!.toUpperCase()}${kind.slice(1)} · 7 min recorded.`);
  });

  it("uses the persisted focus kind and duration in completion feedback", () => {
    const result = resolveTodayRecommendation(
      context({
        core: known({ state: "none" }),
        completion: {
          sessionId: "session-tests",
          kind: "tests",
          gameDay: "2026-11-28",
          minutes: 25,
          taskAutoCompleted: false,
        },
      }),
    );

    expect(result.description).toContain("Tests · 25 min recorded.");
    expect(result.description).not.toMatch(/task.{0,20}complet/i);
  });

  it("mentions task completion only when the receipt confirms it", () => {
    const result = resolveTodayRecommendation(
      context({
        core: known({ state: "none" }),
        completion: {
          sessionId: "session-video",
          kind: "video",
          gameDay: "2026-11-28",
          minutes: 7,
          taskAutoCompleted: true,
        },
      }),
    );

    expect(result.description).toContain("Linked task marked complete.");
  });

  it("uses the last six elapsed hours before the configured Game Day rollover", () => {
    const bounds = gameDayBounds("2026-11-28", "America/New_York", 4);
    const lateStart = new Date(bounds.end.getTime() - 6 * 3_600_000);
    const before = new Date(lateStart.getTime() - 1);
    const lateContext = (now: Date) =>
      context({
        gameDay: "2026-11-28",
        timeZone: "America/New_York",
        rolloverHour: 4,
        now: now.toISOString(),
        reflection: known({ checkinSaved: false, nightlySaved: true }),
      });

    expect(resolveTodayRecommendation(lateContext(before)).actionId).toBe("core-progress");
    expect(resolveTodayRecommendation(lateContext(lateStart)).actionId).toBe("reflection-checkin");
    expect(resolveTodayRecommendation(lateContext(bounds.end)).actionId).toBe("refresh-today");
  });

  it("follows Game Day rollover through spring and fall DST boundaries", () => {
    const spring = gameDayBounds("2026-03-07", "America/New_York", 4);
    const fall = gameDayBounds("2026-10-31", "America/New_York", 4);
    expect((spring.end.getTime() - spring.start.getTime()) / 3_600_000).toBe(23);
    expect((fall.end.getTime() - fall.start.getTime()) / 3_600_000).toBe(25);
    expect(gameDay(new Date(spring.end.getTime() - 1), "America/New_York", 4)).toBe("2026-03-07");
    expect(gameDay(spring.end, "America/New_York", 4)).toBe("2026-03-08");
  });
});
