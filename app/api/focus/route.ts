import { z } from "zod";
import { api, body } from "@/server/http";
import {
  completeFocusBlock,
  completedFocusReceipt,
  focusCompletionReceiptFrom,
  idlePause,
  discardFocus,
  focusMinutesForDay,
  minutesForDay,
  openSession,
  pauseFocus,
  resumeFocus,
  startFocus,
  stopFocus,
  view,
} from "@/server/focus";
import { FOCUS_BLOCK_MINUTES } from "@/domain/timer";
import { gameDay } from "@/lib/time";
import { afterLog } from "@/server/after";
import { assertQaFocusSessionOwned, scopeQaClientRequestId } from "@/server/qaIsolation";
import { ApiError } from "@/server/http";

export const GET = api(async ({ db, userId, req, session }) => {
  const day = gameDay(new Date(), session.user.timezone, session.user.rolloverHour);
  const requestedSessionId = new URL(req.url).searchParams.get("sessionId");
  const [open, totals, completion] = await Promise.all([
    openSession(db, userId),
    focusMinutesForDay(db, userId, day),
    requestedSessionId ? completedFocusReceipt(db, userId, requestedSessionId) : Promise.resolve(null),
  ]);
  return {
    session: open ? view(open) : null,
    todayMinutes: totals.todayMinutes,
    todayRecordedMinutes: totals.todayRecordedMinutes,
    serverNow: new Date().toISOString(),
    gameDay: day,
    ...(requestedSessionId ? { completion } : {}),
  };
});

const action = z
  .object({
    action: z.enum(["start", "pause", "resume", "stop", "complete-block", "discard", "idle"]),
    sessionId: z.string().min(1).max(80).optional(),
    expectedSessionId: z.string().min(1).max(80).optional(),
  })
  .passthrough();

export const POST = api(async ({ db, userId, req, session }) => {
  const b = action.parse(await body(req));
  if (b.action !== "start") {
    const targetId = b.action === "complete-block" ? b.sessionId : b.expectedSessionId;
    if (!targetId || !(await assertQaFocusSessionOwned(db, userId, req, targetId))) {
      throw new ApiError(403, "qa_ownership", "The focus session is not owned by this QA run.");
    }
  }
  if (b.action === "start") {
    (b as Record<string, unknown>).clientRequestId = scopeQaClientRequestId(req, b.clientRequestId);
  }
  const opts = { tz: session.user.timezone, rolloverHour: session.user.rolloverHour };
  let row;
  switch (b.action) {
    case "start":
      row = await startFocus(db, userId, b as Record<string, unknown>, opts);
      break;
    case "pause":
      row = await pauseFocus(db, userId, undefined, b.expectedSessionId);
      break;
    case "resume":
      row = await resumeFocus(db, userId, undefined, b.expectedSessionId);
      break;
    case "stop":
      row = await stopFocus(db, userId, undefined, b.expectedSessionId);
      break;
    case "complete-block": {
      if (!b.sessionId) throw new Error("The focus session ID is required to complete a block");
      const result = await completeFocusBlock(db, userId, b.sessionId);
      if (!result.blockCompleted) {
        return { session: view(result.session), blockCompleted: false, taskAutoCompleted: false };
      }
      row = result.session;
      break;
    }
    case "idle":
      row = await idlePause(db, userId, new Date(), b.expectedSessionId);
      if (!row) {
        const current = await openSession(db, userId);
        return { session: current ? view(current) : null };
      }
      break;
    case "discard": {
      const discarded = await discardFocus(db, userId, new Date(), b.expectedSessionId);
      if (discarded.blockCompleted && discarded.session) {
        row = discarded.session;
        break;
      }
      const discardedToday = gameDay(new Date(), session.user.timezone, session.user.rolloverHour);
      return {
        session: null,
        blockCompleted: false,
        taskAutoCompleted: false,
        todayMinutes: await minutesForDay(db, userId, discardedToday),
      };
    }
  }
  if (row.status === "ended" && (row.minutes ?? 0) >= FOCUS_BLOCK_MINUTES) {
    const completedToday = gameDay(new Date(), session.user.timezone, session.user.rolloverHour);
    return {
      session: view(row),
      blockCompleted: true,
      taskAutoCompleted: row.taskAutoCompleted,
      completion: focusCompletionReceiptFrom(row),
      todayMinutes: await minutesForDay(db, userId, completedToday),
      ...(await afterLog(db, userId, row.gameDay, { chapterId: row.chapterId })),
    };
  }
  const completion = b.action === "stop" ? focusCompletionReceiptFrom(row) : null;
  return {
    session: view(row),
    blockCompleted: false,
    taskAutoCompleted: false,
    ...(completion ? { completion } : {}),
  };
});
