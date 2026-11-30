import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import { queryOne } from "@/db/client";
import type { Db } from "@/db/client";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_AGE_MS = 30_000;
type QaProcessState = typeof process & {
  __ascentQaAppProcessNonce?: string;
  __ascentQaConsumedRequestNonces?: Map<string, number>;
};
const processState = process as QaProcessState;
const APP_PROCESS_NONCE = processState.__ascentQaAppProcessNonce ?? (processState.__ascentQaAppProcessNonce = randomUUID());
const consumedRequestNonces = processState.__ascentQaConsumedRequestNonces ?? (processState.__ascentQaConsumedRequestNonces = new Map());
const IDENTITY_SQL = `
SELECT m.environment_id::text AS "environmentId",
       m.owner_user_id::text AS "ownerUserId",
       m.qa_username AS "markerUsername",
       u.username,
       m.system_identifier::text AS "systemIdentifier",
       m.database_oid::text AS "databaseOid",
       public.qa_system_identifier()::text AS "actualSystemIdentifier",
       (SELECT oid::text FROM pg_catalog.pg_database WHERE datname = current_database()) AS "actualDatabaseOid",
       (SELECT count(*)::int FROM public.qa_environment_markers) AS "markerCount"
FROM public.qa_environment_markers m
JOIN public.users u ON u.id::text = m.owner_user_id::text AND u.username = m.qa_username
WHERE m.singleton = true
`;

type Identity = {
  environmentId: string;
  ownerUserId: string;
  markerUsername: string;
  username: string;
  systemIdentifier: string;
  databaseOid: string;
  actualSystemIdentifier: string;
  actualDatabaseOid: string;
  markerCount: number;
};

function key(): string | null {
  const value = process.env.QA_ATTESTATION_KEY;
  return value && Buffer.byteLength(value) >= 32 ? value : null;
}

export function qaIsolationRequested(): boolean {
  return process.env.QA_ISOLATION_ENABLED === "true";
}

export function qaIsolationActive(): boolean {
  return qaIsolationRequested() && process.env.NODE_ENV === "development" && key() !== null &&
    UUID.test(process.env.QA_EXPECTED_ENVIRONMENT_ID ?? "") && UUID.test(process.env.QA_APP_INSTANCE_ID ?? "");
}

export function hasQaRequestMarkers(headers: Headers): boolean {
  return [...headers.keys()].some((name) => name.toLowerCase().startsWith("x-ascent-qa-"));
}

function signature(message: string, secret: string): string {
  return createHmac("sha256", secret).update(message).digest("hex");
}

function secureHexEqual(left: string | null, right: string): boolean {
  if (!left || !/^[0-9a-f]{64}$/i.test(left)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function attestationMessage(payload: Record<string, unknown>): string {
  return [payload.environmentId, payload.ownerUserId, payload.username, payload.systemIdentifier,
    payload.databaseOid, payload.challenge, payload.runId, payload.instanceId, payload.processNonce, String(payload.issuedAt)].join("\n");
}

function requestProofFailureCode(req: Request, pathname: string): string | null {
  const secret = key();
  const environmentId = process.env.QA_EXPECTED_ENVIRONMENT_ID?.toLowerCase() ?? "";
  const instanceId = process.env.QA_APP_INSTANCE_ID?.toLowerCase() ?? "";
  if (!secret || !UUID.test(environmentId) || !UUID.test(instanceId)) return "configuration";
  const headers = req.headers;
  const runId = headers.get("x-ascent-qa-run-id") ?? "";
  const sentEnvironmentId = headers.get("x-ascent-qa-environment-id") ?? "";
  const sentInstanceId = headers.get("x-ascent-qa-app-instance-id") ?? "";
  const sentProcessNonce = headers.get("x-ascent-qa-app-process-nonce") ?? "";
  const issuedAt = headers.get("x-ascent-qa-issued-at") ?? "";
  const nonce = headers.get("x-ascent-qa-nonce") ?? "";
  const proof = headers.get("x-ascent-qa-client-proof");
  const timestamp = Number(issuedAt);
  if (!UUID.test(runId)) return "run_id";
  if (sentEnvironmentId !== environmentId) return "environment";
  if (sentInstanceId !== instanceId) return "app_instance";
  if (sentProcessNonce !== APP_PROCESS_NONCE) return "process_nonce";
  if (!Number.isSafeInteger(timestamp)) return "issued_at";
  if (Math.abs(Date.now() - timestamp) > MAX_AGE_MS) return "expired";
  if (!/^[0-9a-f]{48}$/i.test(nonce)) return "nonce";
  const expected = signature(["request", req.method.toUpperCase(), pathname, runId, environmentId, instanceId,
    sentProcessNonce, String(timestamp), nonce].join("\n"), secret);
  if (!secureHexEqual(proof, expected)) return "signature";
  const now = Date.now();
  for (const [used, expiresAt] of consumedRequestNonces) if (expiresAt < now) consumedRequestNonces.delete(used);
  const replayKey = `${instanceId}:${runId}:${nonce}`;
  if (consumedRequestNonces.has(replayKey)) return "replay";
  if (consumedRequestNonces.size >= 4096) return "cache_full";
  return null;
}

export function qaRequestProofFailureCode(req: Request, pathname = new URL(req.url).pathname + new URL(req.url).search): string | null {
  return requestProofFailureCode(req, pathname);
}

export function verifyQaRequestProof(req: Request, pathname = new URL(req.url).pathname + new URL(req.url).search): boolean {
  if (requestProofFailureCode(req, pathname)) return false;
  const instanceId = req.headers.get("x-ascent-qa-app-instance-id")!;
  const runId = req.headers.get("x-ascent-qa-run-id")!;
  const timestamp = Number(req.headers.get("x-ascent-qa-issued-at"));
  const nonce = req.headers.get("x-ascent-qa-nonce")!;
  const replayKey = `${instanceId}:${runId}:${nonce}`;
  consumedRequestNonces.set(replayKey, timestamp + MAX_AGE_MS);
  return true;
}

/** @deprecated Kept as an alias for existing test and route callers during the R1 transition. */
export const verifyQaMutationRequest = verifyQaRequestProof;

/** API handlers call this only after the request proof has been accepted by `api()`. */
export function scopeQaClientRequestId(req: Request, requestId: unknown): unknown {
  const runId = qaIsolationActive() ? req.headers.get("x-ascent-qa-run-id")?.toLowerCase() : null;
  if (!runId || !UUID.test(runId)) return requestId;
  const suffix = typeof requestId === "string" && requestId ? requestId.slice(-43) : randomUUID();
  return `${runId}:${suffix}`;
}

export async function enforceQaRequestProof(
  req: Request,
  database?: Db | (() => Db),
  account?: { id?: string; username?: string },
): Promise<{ status: number; message: string } | null> {
  const requested = qaIsolationRequested();
  const marked = hasQaRequestMarkers(req.headers);
  if (!requested && !marked) return null;
  if (!qaIsolationActive()) return {
    status: marked ? 403 : 503,
    message: marked ? "QA-marked requests are not accepted by this application instance." : "QA isolation is enabled but not configured.",
  };
  if (!verifyQaRequestProof(req)) return { status: 403, message: "A valid QA run proof for this application instance is required." };
  if (!database) return { status: 503, message: "QA isolation database identity could not be verified." };
  try {
    const db = typeof database === "function" ? database() : database;
    const identity = await queryOne<Identity>(db, sql.raw(IDENTITY_SQL));
    const expectedEnvironmentId = process.env.QA_EXPECTED_ENVIRONMENT_ID?.toLowerCase();
    if (!identity || Number(identity.markerCount) !== 1 || identity.environmentId !== expectedEnvironmentId ||
        identity.markerUsername !== process.env.QA_USERNAME?.toLowerCase() || identity.username !== process.env.QA_USERNAME?.toLowerCase() ||
        identity.systemIdentifier !== identity.actualSystemIdentifier || identity.databaseOid !== identity.actualDatabaseOid ||
        !identity.ownerUserId) return { status: 503, message: "QA isolation database identity could not be verified." };
    if ((account?.id && identity.ownerUserId !== account.id) || (account?.username && identity.username !== account.username)) {
      return { status: 403, message: "The request account is not the dedicated QA account." };
    }
    return null;
  } catch {
    return { status: 503, message: "QA isolation database identity could not be verified." };
  }
}

/** Compatibility alias; QA proofs now cover authenticated reads and writes. */
export const enforceQaMutationProof = enforceQaRequestProof;

export async function assertQaFocusSessionOwned(db: Db, userId: string, req: Request, sessionId: string): Promise<boolean> {
  if (!qaIsolationActive()) return true;
  const runId = req.headers.get("x-ascent-qa-run-id")?.toLowerCase() ?? "";
  if (!UUID.test(runId) || !sessionId) return false;
  const evidence = await queryOne<{ id: string }>(db, sql`
    SELECT f.id
    FROM public.focus_sessions f
    JOIN public.events e ON e.user_id = f.user_id
      AND e.type = 'focus.started'
      AND e.payload_json::jsonb ->> 'sessionId' = f.id
      AND left(e.client_request_id, length(${`${runId}:`})) = ${`${runId}:`}
    WHERE f.user_id = ${userId} AND f.id = ${sessionId}
    LIMIT 1
  `);
  return Boolean(evidence);
}

export async function assertQaEventOwned(db: Db, userId: string, req: Request, eventId: string): Promise<boolean> {
  if (!qaIsolationActive()) return true;
  const runId = req.headers.get("x-ascent-qa-run-id")?.toLowerCase() ?? "";
  if (!UUID.test(runId) || !eventId) return false;
  const prefix = `${runId}:`;
  const evidence = await queryOne<{ id: string }>(db, sql`
    SELECT target.id
    FROM public.events target
    WHERE target.user_id = ${userId} AND target.id = ${eventId}
      AND (
        left(target.client_request_id, length(${prefix})) = ${prefix}
        OR (
          target.type IN ('focus.stopped', 'focus.manual')
          AND EXISTS (
            SELECT 1 FROM public.events started
            WHERE started.user_id = target.user_id AND started.type = 'focus.started'
              AND left(started.client_request_id, length(${prefix})) = ${prefix}
              AND started.payload_json::jsonb ->> 'sessionId' = target.payload_json::jsonb ->> 'sessionId'
          )
        )
      )
    LIMIT 1
  `);
  return Boolean(evidence);
}

export async function qaIsolationAttestation(req: Request, getDatabase: () => Db): Promise<Response> {
  if (!qaIsolationRequested() || process.env.NODE_ENV !== "development") return new Response(null, { status: 404 });
  const secret = key();
  const configuredEnvironmentId = process.env.QA_EXPECTED_ENVIRONMENT_ID?.toLowerCase() ?? "";
  const instanceId = process.env.QA_APP_INSTANCE_ID?.toLowerCase() ?? "";
  if (!secret || !UUID.test(configuredEnvironmentId) || !UUID.test(instanceId)) return Response.json({ error: "QA isolation unavailable" }, { status: 503 });

  const headers = req.headers;
  const challenge = headers.get("x-ascent-qa-challenge") ?? "";
  const runId = headers.get("x-ascent-qa-run-id") ?? "";
  const environmentId = headers.get("x-ascent-qa-environment-id") ?? "";
  const requestedInstanceId = headers.get("x-ascent-qa-app-instance-id") ?? "";
  const clientProof = headers.get("x-ascent-qa-client-proof") ?? "";
  const expectedClientProof = signature(["probe", challenge, runId, environmentId, requestedInstanceId].join("\n"), secret);
  if (!/^[0-9a-f]{64}$/i.test(challenge) || !UUID.test(runId) || environmentId !== configuredEnvironmentId || requestedInstanceId !== instanceId ||
      !secureHexEqual(clientProof, expectedClientProof)) return new Response(null, { status: 403 });

  try {
    const db = getDatabase();
    const identity = await queryOne<Identity>(db, sql.raw(IDENTITY_SQL));
    if (!identity || Number(identity.markerCount) !== 1 || identity.environmentId !== configuredEnvironmentId ||
        identity.markerUsername !== process.env.QA_USERNAME?.toLowerCase() || identity.username !== process.env.QA_USERNAME?.toLowerCase() ||
        identity.systemIdentifier !== identity.actualSystemIdentifier || identity.databaseOid !== identity.actualDatabaseOid ||
        !identity.ownerUserId || !identity.username) return Response.json({ error: "QA isolation unavailable" }, { status: 503 });
    const payload = {
      environmentId: identity.environmentId,
      ownerUserId: identity.ownerUserId,
      username: identity.username,
      systemIdentifier: identity.actualSystemIdentifier,
      databaseOid: identity.actualDatabaseOid,
      challenge,
      runId,
      instanceId,
      processNonce: APP_PROCESS_NONCE,
      issuedAt: Date.now(),
    };
    return Response.json({ ...payload, proof: signature(attestationMessage(payload), secret) }, {
      headers: { "cache-control": "no-store", "pragma": "no-cache" },
    });
  } catch {
    return Response.json({ error: "QA isolation unavailable" }, { status: 503 });
  }
}
