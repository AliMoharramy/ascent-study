import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import { queryOne } from "@/db/client";
import type { Db } from "@/db/client";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_AGE_MS = 30_000;
const consumedMutationNonces = new Map<string, number>();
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
  return qaIsolationRequested() && process.env.NODE_ENV === "development" && key() !== null && UUID.test(process.env.QA_EXPECTED_ENVIRONMENT_ID ?? "");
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
    payload.databaseOid, payload.challenge, payload.runId, String(payload.issuedAt)].join("\n");
}

export function verifyQaMutationRequest(req: Request): boolean {
  const secret = key();
  const environmentId = process.env.QA_EXPECTED_ENVIRONMENT_ID?.toLowerCase() ?? "";
  if (!secret || !UUID.test(environmentId)) return false;
  const headers = req.headers;
  const runId = headers.get("x-ascent-qa-run-id") ?? "";
  const sentEnvironmentId = headers.get("x-ascent-qa-environment-id") ?? "";
  const issuedAt = headers.get("x-ascent-qa-issued-at") ?? "";
  const nonce = headers.get("x-ascent-qa-nonce") ?? "";
  const proof = headers.get("x-ascent-qa-client-proof");
  const timestamp = Number(issuedAt);
  const pathname = new URL(req.url).pathname;
  if (!UUID.test(runId) || sentEnvironmentId !== environmentId || !Number.isSafeInteger(timestamp) ||
      Math.abs(Date.now() - timestamp) > MAX_AGE_MS || !/^[0-9a-f]{48}$/i.test(nonce)) return false;
  const expected = signature(["mutation", req.method.toUpperCase(), pathname, runId, environmentId, String(timestamp), nonce].join("\n"), secret);
  if (!secureHexEqual(proof, expected)) return false;
  const now = Date.now();
  for (const [used, expiresAt] of consumedMutationNonces) if (expiresAt < now) consumedMutationNonces.delete(used);
  const replayKey = `${runId}:${nonce}`;
  if (consumedMutationNonces.has(replayKey)) return false;
  consumedMutationNonces.set(replayKey, timestamp + MAX_AGE_MS);
  if (consumedMutationNonces.size > 4096) consumedMutationNonces.delete(consumedMutationNonces.keys().next().value!);
  return true;
}

/** API handlers call this only after the request proof has been accepted by `api()`. */
export function scopeQaClientRequestId(req: Request, requestId: unknown): unknown {
  const runId = qaIsolationActive() ? req.headers.get("x-ascent-qa-run-id")?.toLowerCase() : null;
  if (!runId || !UUID.test(runId)) return requestId;
  const suffix = typeof requestId === "string" && requestId ? requestId.slice(-43) : randomUUID();
  return `${runId}:${suffix}`;
}

export async function enforceQaMutationProof(
  req: Request,
  database?: Db | (() => Db),
  account?: { id?: string; username?: string },
): Promise<{ status: number; message: string } | null> {
  if (!qaIsolationRequested() || process.env.NODE_ENV !== "development") return null;
  if (!qaIsolationActive()) {
    return { status: 503, message: "QA isolation is enabled but not configured." };
  }
  if (!verifyQaMutationRequest(req)) return { status: 403, message: "A valid QA run proof is required." };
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

export async function qaIsolationAttestation(req: Request, getDatabase: () => Db): Promise<Response> {
  if (!qaIsolationRequested() || process.env.NODE_ENV !== "development") return new Response(null, { status: 404 });
  const secret = key();
  const configuredEnvironmentId = process.env.QA_EXPECTED_ENVIRONMENT_ID?.toLowerCase() ?? "";
  if (!secret || !UUID.test(configuredEnvironmentId)) return Response.json({ error: "QA isolation unavailable" }, { status: 503 });

  const headers = req.headers;
  const challenge = headers.get("x-ascent-qa-challenge") ?? "";
  const runId = headers.get("x-ascent-qa-run-id") ?? "";
  const environmentId = headers.get("x-ascent-qa-environment-id") ?? "";
  const clientProof = headers.get("x-ascent-qa-client-proof") ?? "";
  const expectedClientProof = signature(["probe", challenge, runId, environmentId].join("\n"), secret);
  if (!/^[0-9a-f]{64}$/i.test(challenge) || !UUID.test(runId) || environmentId !== configuredEnvironmentId ||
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
      issuedAt: Date.now(),
    };
    return Response.json({ ...payload, proof: signature(attestationMessage(payload), secret) }, {
      headers: { "cache-control": "no-store", "pragma": "no-cache" },
    });
  } catch {
    return Response.json({ error: "QA isolation unavailable" }, { status: 503 });
  }
}
