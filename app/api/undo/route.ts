import { z } from "zod";
import { api, body } from "@/server/http";
import { undoable, undoEvent } from "@/server/undo";
import { afterLog } from "@/server/after";
import { gameDay } from "@/lib/time";
import { ApiError } from "@/server/http";
import { assertQaEventOwned } from "@/server/qaIsolation";

export const GET = api(async ({ db, userId }) => ({ items: (await undoable(db, userId)) }));

export const POST = api(async ({ db, userId, req, session }) => {
  const { eventId } = z.object({ eventId: z.string().max(40) }).parse(await body(req));
  if (!(await assertQaEventOwned(db, userId, req, eventId))) {
    throw new ApiError(403, "qa_ownership", "The event is not owned by this QA run.");
  }
  const e = (await undoEvent(db, userId, eventId));
  return { undone: e.type, ...(await afterLog(db, userId, gameDay(new Date(), session.user.timezone, session.user.rolloverHour))) };
});
