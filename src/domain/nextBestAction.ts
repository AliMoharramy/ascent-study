import { focusKindLabel, type FocusKind } from "./focus";
import { gameDay, gameDayBounds } from "@/lib/time";

export type ContextValue<T> = { state: "available"; value: T } | { state: "unavailable" };

export type CurrentFocus = { status: "running" | "paused"; kind: FocusKind };
export type CoreState =
  | {
      state: "eligible";
      tierDone: "seed" | "standard" | "stretch" | null;
      progress: number;
      targets: { seed: number; standard: number; stretch: number };
    }
  | { state: "none" | "complete" }
  | { state: "unavailable" };

export interface FocusCompletionContext {
  sessionId: string;
  kind: FocusKind;
  gameDay: string;
  minutes: number;
  taskAutoCompleted: boolean;
  dismissed?: boolean;
}

export interface TodayRecommendationContext {
  gameDay: string;
  now: string;
  timeZone: string;
  rolloverHour: number;
  session: ContextValue<CurrentFocus | null>;
  currentDay: ContextValue<"open" | "closed">;
  modes: ContextValue<{ restDay: boolean; baseline: boolean; finalAscent: boolean }>;
  reflection: ContextValue<{ checkinSaved: boolean; nightlySaved: boolean }>;
  reviews: ContextValue<{ adaptive: number; fixed: number }>;
  core: ContextValue<CoreState>;
  priorities: ContextValue<{ actionable: number; comeback: boolean }>;
  focus: ContextValue<{
    recordedMinutes: number;
    goalMinutes: number;
    goalTier: "seed" | "standard" | "stretch";
  }>;
  completion: FocusCompletionContext | null;
}

type ActionDefinition = {
  "focus-running": { reasonCode: "active-session"; target: "focus-controls" };
  "focus-resume": { reasonCode: "paused-session"; target: "focus-resume" };
  "refresh-today": { reasonCode: "game-day-rollover"; target: "refresh-today" };
  "day-closed": { reasonCode: "existing-day-close"; target: "checkin" | "nightly-review" | "quick-actions" };
  "rest-day": { reasonCode: "rest-day-optional"; target: "mini-run" };
  "post-learning": { reasonCode: "confirmed-focus-completion"; target: "study-log" };
  "post-tests": { reasonCode: "confirmed-focus-completion"; target: "tests" };
  "post-review": { reasonCode: "confirmed-focus-completion"; target: "forge-review" };
  "post-analysis": { reasonCode: "confirmed-focus-completion"; target: "forge-errors" };
  "post-forge": { reasonCode: "confirmed-focus-completion"; target: "forge-review" };
  "post-other": { reasonCode: "confirmed-focus-completion"; target: "quick-actions" };
  "reflection-checkin": { reasonCode: "late-reflection"; target: "checkin" };
  "reflection-nightly": { reasonCode: "late-reflection"; target: "nightly-review" };
  "due-reviews-mixed": { reasonCode: "due-reviews"; target: "forge-review" };
  "due-reviews-adaptive": { reasonCode: "due-reviews"; target: "forge-review" };
  "due-reviews-fixed": { reasonCode: "due-reviews"; target: "forge-review" };
  "final-kit": { reasonCode: "final-ascent"; target: "final-kit" };
  "baseline-core": { reasonCode: "baseline-observe"; target: "focus-start" };
  "core-progress": { reasonCode: "unfinished-core"; target: "focus-start" };
  "core-stretch": { reasonCode: "optional-core-stretch"; target: "focus-start" };
  comeback: { reasonCode: "comeback-quest"; target: "daily-agenda" };
  "daily-priorities": { reasonCode: "remaining-priorities"; target: "daily-agenda" };
  "context-unavailable": { reasonCode: "unknown-context"; target: "quick-actions" };
  "no-plan": { reasonCode: "no-actionable-work"; target: "quick-actions" };
};

export type TodayActionId = keyof ActionDefinition;
export type TodayRecommendation = {
  [Id in TodayActionId]: ActionDefinition[Id] & { actionId: Id; title: string; description: string };
}[TodayActionId];

function recommendation<Id extends TodayActionId>(
  actionId: Id,
  title: string,
  description: string,
): Extract<TodayRecommendation, { actionId: Id }> {
  const definition = ACTIONS[actionId];
  return { actionId, ...definition, title, description } as unknown as Extract<TodayRecommendation, { actionId: Id }>;
}

const ACTIONS: ActionDefinition = {
  "focus-running": { reasonCode: "active-session", target: "focus-controls" },
  "focus-resume": { reasonCode: "paused-session", target: "focus-resume" },
  "refresh-today": { reasonCode: "game-day-rollover", target: "refresh-today" },
  "day-closed": { reasonCode: "existing-day-close", target: "quick-actions" },
  "rest-day": { reasonCode: "rest-day-optional", target: "mini-run" },
  "post-learning": { reasonCode: "confirmed-focus-completion", target: "study-log" },
  "post-tests": { reasonCode: "confirmed-focus-completion", target: "tests" },
  "post-review": { reasonCode: "confirmed-focus-completion", target: "forge-review" },
  "post-analysis": { reasonCode: "confirmed-focus-completion", target: "forge-errors" },
  "post-forge": { reasonCode: "confirmed-focus-completion", target: "forge-review" },
  "post-other": { reasonCode: "confirmed-focus-completion", target: "quick-actions" },
  "reflection-checkin": { reasonCode: "late-reflection", target: "checkin" },
  "reflection-nightly": { reasonCode: "late-reflection", target: "nightly-review" },
  "due-reviews-mixed": { reasonCode: "due-reviews", target: "forge-review" },
  "due-reviews-adaptive": { reasonCode: "due-reviews", target: "forge-review" },
  "due-reviews-fixed": { reasonCode: "due-reviews", target: "forge-review" },
  "final-kit": { reasonCode: "final-ascent", target: "final-kit" },
  "baseline-core": { reasonCode: "baseline-observe", target: "focus-start" },
  "core-progress": { reasonCode: "unfinished-core", target: "focus-start" },
  "core-stretch": { reasonCode: "optional-core-stretch", target: "focus-start" },
  comeback: { reasonCode: "comeback-quest", target: "daily-agenda" },
  "daily-priorities": { reasonCode: "remaining-priorities", target: "daily-agenda" },
  "context-unavailable": { reasonCode: "unknown-context", target: "quick-actions" },
  "no-plan": { reasonCode: "no-actionable-work", target: "quick-actions" },
};

function safeCount(value: number): number | null {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function isLateGameDay(context: TodayRecommendationContext): boolean | null {
  const now = new Date(context.now);
  if (!Number.isFinite(now.getTime())) return null;
  try {
    if (gameDay(now, context.timeZone, context.rolloverHour) !== context.gameDay) return null;
    const { end } = gameDayBounds(context.gameDay, context.timeZone, context.rolloverHour);
    const lateStart = end.getTime() - 6 * 60 * 60_000;
    return now.getTime() >= lateStart && now.getTime() < end.getTime();
  } catch {
    return null;
  }
}

function unavailable(): TodayRecommendation {
  return recommendation(
    "context-unavailable",
    "Choose an activity",
    "Some of today’s context is unavailable, so this suggestion is paused. Your existing actions remain available below.",
  );
}

function reflectionAction(context: TodayRecommendationContext, closed = false): TodayRecommendation | null {
  if (context.reflection.state !== "available") return null;
  const { checkinSaved, nightlySaved } = context.reflection.value;
  const prefix = closed
    ? "The Game Day has a saved close record. "
    : "As your Game Day nears its boundary, reflection is the next step. ";
  const recorded =
    context.focus.state === "available" ? safeCount(context.focus.value.recordedMinutes) : null;
  const goal = context.focus.state === "available" ? safeCount(context.focus.value.goalMinutes) : null;
  const progress =
    recorded !== null && goal !== null ? ` Recorded focus: ${recorded} of ${goal} minutes.` : "";
  if (!checkinSaved)
    return recommendation(
      "reflection-checkin",
      "Save today’s check-in",
      `${prefix}Your check-in is still open.${progress} It saves independently from the nightly review.`,
    );
  if (!nightlySaved)
    return recommendation(
      "reflection-nightly",
      "Open the nightly review",
      `${prefix}Your check-in is saved; the nightly review is still open.${progress} The two reflections save independently.`,
    );
  return null;
}

function reviewRecommendation(
  adaptiveCount: number,
  fixedCount: number,
  context: TodayRecommendationContext,
): TodayRecommendation {
  const adaptive = adaptiveCount;
  const fixed = fixedCount;
  const finalNote =
    context.modes.state === "available" && context.modes.value.finalAscent
      ? " Final Ascent stays review-only; no new material is suggested."
      : "";
  const baselineNote =
    context.modes.state === "available" && context.modes.value.baseline
      ? " Baseline is for observing and logging."
      : "";
  const counts = `${adaptive} adaptive Forge ${adaptive === 1 ? "review" : "reviews"} and ${fixed} fixed Study Log ${fixed === 1 ? "recall" : "recalls"} are due.`;
  if (adaptive > 0 && fixed > 0)
    return recommendation("due-reviews-mixed", "Review what’s due", `${counts}${finalNote}${baselineNote}`);
  if (adaptive > 0)
    return recommendation(
      "due-reviews-adaptive",
      "Open Forge review",
      `${counts}${finalNote}${baselineNote}`,
    );
  return recommendation(
    "due-reviews-fixed",
    "Review your Study Log recalls",
    `${counts}${finalNote}${baselineNote}`,
  );
}

export function focusCompletionRecommendation(completion: FocusCompletionContext): TodayRecommendation {
  const persistedDetails = `Recorded session: ${focusKindLabel(completion.kind)} · ${completion.minutes} min recorded.${completion.taskAutoCompleted ? " Linked task marked complete." : ""} `;
  switch (completion.kind) {
    case "video":
      return recommendation(
        "post-learning",
        "Keep what you learned",
        `${persistedDetails}Open Study Log if you want to capture notes or a useful takeaway.`,
      );
    case "tests":
      return recommendation(
        "post-tests",
        "Log your practice results",
        `${persistedDetails}Add your test results when you’re ready; nothing is logged automatically.`,
      );
    case "review":
      return recommendation(
        "post-review",
        "Continue with a review",
        `${persistedDetails}The existing review queue is ready when you want to continue.`,
      );
    case "analysis":
      return recommendation(
        "post-analysis",
        "Capture an error insight",
        `${persistedDetails}You can add an error or revisit the Forge notebook yourself.`,
      );
    case "forge":
      return recommendation(
        "post-forge",
        "Continue in Forge",
        `${persistedDetails}The review queue is available if you want another step.`,
      );
    case "other":
      return recommendation(
        "post-other",
        "Choose what helps next",
        `${persistedDetails}Pick another activity when you’re ready.`,
      );
  }
}

/** Pure and deterministic recommendation resolver. Inputs are owner-scoped server projections plus an ephemeral confirmed completion. */
export function resolveTodayRecommendation(context: TodayRecommendationContext): TodayRecommendation {
  const session = context.session.state === "available" ? context.session.value : undefined;
  if (session?.status === "running") {
    return recommendation(
      "focus-running",
      "Stay with your focus session",
      "Your running session is the useful next step. The timer stays in control; pause or finish whenever you choose.",
    );
  }
  if (session?.status === "paused") {
    return recommendation(
      "focus-resume",
      "Resume your focus session",
      "Your session is paused. Resume it whenever you’re ready.",
    );
  }
  if (context.session.state === "unavailable") return unavailable();

  const now = new Date(context.now);
  const actualGameDay = Number.isFinite(now.getTime())
    ? (() => {
        try {
          return gameDay(now, context.timeZone, context.rolloverHour);
        } catch {
          return null;
        }
      })()
    : null;
  if (actualGameDay === null) return unavailable();
  if (actualGameDay !== context.gameDay) {
    return recommendation(
      "refresh-today",
      "Today has rolled over",
      "Your Game Day changed. Refreshing today’s context will update the recommendation and reflection statuses.",
    );
  }
  if (context.currentDay.state !== "available") return unavailable();
  if (context.currentDay.value === "closed") {
    const reflection = reflectionAction(context, true);
    if (reflection)
      return {
        actionId: "day-closed",
        reasonCode: "existing-day-close",
        target: reflection.target as Extract<TodayRecommendation, { actionId: "day-closed" }>["target"],
        title: reflection.title,
        description: reflection.description,
      };
    const saved =
      context.reflection.state === "available" &&
      context.reflection.value.checkinSaved &&
      context.reflection.value.nightlySaved;
    return recommendation(
      "day-closed",
      "Review your saved reflection",
      saved
        ? "The Game Day has a close record and both reflection steps are saved. This does not change the existing day lifecycle."
        : "The Game Day has a saved close record. Check-in and nightly review remain available independently.",
    );
  }

  if (context.modes.state !== "available") return unavailable();
  const modes = context.modes.value;
  if (modes.restDay) {
    return recommendation(
      "rest-day",
      "Rest is a valid choice today",
      "Rest Day adds no study obligation. If a short optional activity sounds useful, Mini-run is available.",
    );
  }

  if (
    session === null &&
    context.completion &&
    !context.completion.dismissed &&
    context.completion.gameDay === context.gameDay
  ) {
    return focusCompletionRecommendation(context.completion);
  }

  const late = isLateGameDay(context);
  if (late === null)
    return recommendation(
      "refresh-today",
      "Today’s timing is unavailable",
      "The configured Game Day boundary could not be confirmed. Check-in and nightly review remain available below.",
    );
  if (late && context.reflection.state === "unavailable") return unavailable();
  if (late) {
    const reflection = reflectionAction(context);
    if (reflection) return reflection;
  }

  if (context.reviews.state === "unavailable") return unavailable();
  const { adaptive, fixed } = context.reviews.value;
  const dueAdaptive = safeCount(adaptive);
  const dueFixed = safeCount(fixed);
  if (dueAdaptive === null || dueFixed === null) return unavailable();
  if (dueAdaptive + dueFixed > 0) return reviewRecommendation(dueAdaptive, dueFixed, context);

  if (modes.finalAscent) {
    return recommendation(
      "final-kit",
      "Open the Final Ascent kit",
      "No adaptive Forge cards or fixed Study Log recalls are due. The final kit keeps today’s next step review-only.",
    );
  }

  if (context.core.state === "unavailable") return unavailable();
  const core =
    context.core.state === "available" && context.core.value.state === "eligible"
      ? context.core.value
      : null;
  if (modes.baseline && core && core.tierDone !== "stretch") {
    return recommendation(
      "baseline-core",
      "Record a normal study block",
      "Baseline is for observing and logging your usual study pace. A short focus block is available if it fits today.",
    );
  }
  if (core && core.tierDone !== "standard" && core.tierDone !== "stretch") {
    const progress = safeCount(core.progress);
    const standard = safeCount(core.targets.standard);
    if (progress === null || standard === null) return unavailable();
    const state = core.tierDone === "seed" ? "Core Seed is reached." : "Core is still open.";
    return recommendation(
      "core-progress",
      "Continue your Core",
      `${state} Recorded progress is ${progress} of ${standard} minutes toward Standard.`,
    );
  }

  if (context.priorities.state === "unavailable") return unavailable();
  const actionable = safeCount(context.priorities.value.actionable);
  if (actionable === null) return unavailable();
  if (actionable > 0 && context.priorities.value.comeback && !modes.baseline) {
    return recommendation(
      "comeback",
      "Take one small Comeback step",
      "Yesterday’s Core slipped. A small Comeback today closes the loop. Choose the quest when it fits.",
    );
  }
  if (actionable > 0) {
    const baselineNote = modes.baseline
      ? " Baseline is for observing and logging; no penalty is implied."
      : "";
    return recommendation(
      "daily-priorities",
      "Choose an open daily priority",
      `${actionable} eligible daily or pillar ${actionable === 1 ? "task remains" : "tasks remain"}. Pick one from today’s agenda when it is useful.${baselineNote}`,
    );
  }

  if (core?.tierDone === "standard") {
    const progress = safeCount(core.progress);
    const stretch = safeCount(core.targets.stretch);
    if (progress === null || stretch === null) return unavailable();
    return recommendation(
      "core-stretch",
      "Stretch is optional",
      `Core Standard is reached at ${progress} of ${stretch} minutes. Stretch is an optional bonus if it suits you.`,
    );
  }

  const reflectionSaved =
    context.reflection.state === "available" &&
    context.reflection.value.checkinSaved &&
    context.reflection.value.nightlySaved;
  return recommendation(
    "no-plan",
    reflectionSaved ? "Your reflections are saved" : "Choose an activity",
    reflectionSaved
      ? "Check-in and nightly review are both saved. No eligible Core or daily priorities remain in today’s projection; choose another activity if useful."
      : "No due reviews or eligible Core or daily priorities are available in today’s projection. Your existing activities remain open to choose from.",
  );
}
