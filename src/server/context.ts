import { cache } from "react";
import { notFound, redirect } from "next/navigation";
import { headers } from "next/headers";
import { getDb } from "@/db/client";
import { gameDay } from "@/lib/time";
import { currentSession } from "./http";
import { currentConfig, ensureDefaultConfig } from "./config";
import { enforceQaRequestProof, qaRequestProofFailureCode } from "./qaIsolation";

/**
 * For server components: the signed-in user (redirects to /login otherwise) plus shared context.
 * Memoized per request: the layout and the page both call it, and each call costs several round trips.
 */
export const requireUser = cache(async function requireUser() {
  const db = getDb();
  const session = await currentSession();
  if (!session) redirect("/login");
  const requestHeaders = await headers();
  const requestTarget = requestHeaders.get("x-ascent-request-target") ??
    `${requestHeaders.get("x-pathname") ?? ""}${requestHeaders.get("x-search") ?? ""}`;
  const requestMethod = requestHeaders.get("x-ascent-request-method") ?? "GET";
  const request = new Request(`http://qa-request.invalid${requestTarget}`, { method: requestMethod, headers: requestHeaders });
  const qaProofError = await enforceQaRequestProof(request, db, { id: session.user.id, username: session.user.username });
  if (qaProofError) {
    if (process.env.QA_LOG_GATE_DENIALS === "true") {
      const target = new URL(request.url);
      const proof = requestHeaders.get("x-ascent-qa-client-proof") ?? "";
      const proofFormat = /^[0-9a-f]{64}$/i.test(proof) ? "valid" : "invalid";
      console.warn(`[qa-isolation] SSR gate denial: ${qaProofError.status} proof=${qaRequestProofFailureCode(request) ?? "other"} method=${request.method} target=${target.pathname} queryLength=${target.search.length} runHeader=${requestHeaders.has("x-ascent-qa-run-id")} targetHeader=${requestHeaders.has("x-ascent-request-target")} methodHeader=${requestHeaders.has("x-ascent-request-method")} proofFormat=${proofFormat}`);
    }
    notFound();
  }
  await ensureDefaultConfig(db, session.user.id);
  const cfg = await currentConfig(db, session.user.id);
  const tz = session.user.timezone;
  const rollover = session.user.rolloverHour;
  const now = new Date();
  return { db, session, user: session.user, userId: session.user.id, cfg, tz, rollover, now, today: gameDay(now, tz, rollover) };
});
