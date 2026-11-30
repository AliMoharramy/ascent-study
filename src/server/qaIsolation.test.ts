import { createHmac, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { enforceQaRequestProof, qaIsolationActive, qaRequestProofFailureCode, scopeQaClientRequestId, verifyQaRequestProof } from "./qaIsolation";

const key = "server-side-qa-isolation-key-with-at-least-32-bytes";
const environmentId = "7a4d1977-5aef-4f6a-90bb-8ad06b59d1a2";
const instanceId = "361d0a8b-94f5-43bd-8d04-77a43a9b4bce";
const runId = "25de9d5e-704c-46aa-b4fc-60f5351016e2";
const processNonce = (process as typeof process & { __ascentQaAppProcessNonce?: string }).__ascentQaAppProcessNonce!;

afterEach(() => vi.unstubAllEnvs());

function qaEnv() {
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("QA_ISOLATION_ENABLED", "true");
  vi.stubEnv("QA_EXPECTED_ENVIRONMENT_ID", environmentId);
  vi.stubEnv("QA_APP_INSTANCE_ID", instanceId);
  vi.stubEnv("QA_USERNAME", "qa-agentic-ascent");
  vi.stubEnv("QA_ATTESTATION_KEY", key);
}

function request(overrides: Partial<{ method: string; pathname: string; issuedAt: number; nonce: string; marked: boolean }> = {}) {
  const data = {
    method: "POST",
    pathname: "/api/focus",
    issuedAt: Date.now(),
    nonce: randomBytes(24).toString("hex"),
    marked: true,
    ...overrides,
  };
  const headers = new Headers();
  if (data.marked) {
    const proof = createHmac("sha256", key)
      .update(["request", data.method.toUpperCase(), data.pathname, runId, environmentId, instanceId, processNonce, String(data.issuedAt), data.nonce].join("\n"))
      .digest("hex");
    headers.set("x-ascent-qa-run-id", runId);
    headers.set("x-ascent-qa-environment-id", environmentId);
    headers.set("x-ascent-qa-app-instance-id", instanceId);
    headers.set("x-ascent-qa-app-process-nonce", processNonce);
    headers.set("x-ascent-qa-issued-at", String(data.issuedAt));
    headers.set("x-ascent-qa-nonce", data.nonce);
    headers.set("x-ascent-qa-client-proof", proof);
  }
  return new Request(`http://127.0.0.1:3198${data.pathname}`, { method: data.method, headers });
}

function identityDb(overrides: Record<string, unknown> = {}) {
  const row = {
    environmentId,
    ownerUserId: "qa-user-001",
    markerUsername: "qa-agentic-ascent",
    username: "qa-agentic-ascent",
    systemIdentifier: "7429186601145227412",
    databaseOid: "16384",
    actualSystemIdentifier: "7429186601145227412",
    actualDatabaseOid: "16384",
    markerCount: 1,
    ...overrides,
  };
  return { execute: async () => ({ rows: [row] }) } as unknown as Db;
}

describe("QA request verification", () => {
  it("tags focus request IDs with the active run and keeps them within the storage limit", () => {
    qaEnv();
    const req = new Request("http://127.0.0.1:3198/api/focus", {
      headers: { "x-ascent-qa-run-id": runId },
    });
    const tagged = scopeQaClientRequestId(req, "x".repeat(120));
    expect(tagged).toBe(`${runId}:${"x".repeat(43)}`);
    expect(String(tagged)).toHaveLength(80);
  });

  it("requires an explicit controlled app instance before QA mode can activate", () => {
    qaEnv();
    expect(qaIsolationActive()).toBe(true);
    vi.stubEnv("QA_APP_INSTANCE_ID", "");
    expect(qaIsolationActive()).toBe(false);
  });

  it("accepts one fresh proof for the exact HTTP method and full path, then rejects replay", () => {
    qaEnv();
    const req = request({ method: "GET", pathname: "/api/quests?day=2026-11-30" });
    expect(qaRequestProofFailureCode(new Request("http://127.0.0.1:3198/api/quests?day=2026-12-01", req))).toBe("signature");
    expect(verifyQaRequestProof(req)).toBe(true);
    expect(verifyQaRequestProof(req)).toBe(false);

    const signedForGet = request({ method: "GET", pathname: "/api/quests?day=2026-11-30" });
    expect(verifyQaRequestProof(new Request("http://127.0.0.1:3198/api/quests?day=2026-12-01", signedForGet))).toBe(false);
    expect(verifyQaRequestProof(new Request(signedForGet, { method: "DELETE" }))).toBe(false);
  });

  it("rejects stale proofs and proofs bound to another environment, app instance, or process", () => {
    qaEnv();
    expect(verifyQaRequestProof(request({ issuedAt: Date.now() - 60_000 }))).toBe(false);

    const changedHeaders: Array<[string, string]> = [
      ["x-ascent-qa-environment-id", "1ed2246a-c58f-4e12-a494-dfd5f6ab8371"],
      ["x-ascent-qa-app-instance-id", "2b2c4bd7-9c23-4566-9e20-03a369e28cf4"],
      ["x-ascent-qa-app-process-nonce", "bddf099a-44c1-43b3-b2ac-5fd768a48a60"],
    ];
    for (const [header, value] of changedHeaders) {
      const signed = request();
      const headers = new Headers(signed.headers);
      headers.set(header, value);
      expect(verifyQaRequestProof(new Request(signed, { headers }))).toBe(false);
    }
  });

  it("checks the persisted QA owner before allowing an authenticated request", async () => {
    qaEnv();
    const db = identityDb();
    expect(await enforceQaRequestProof(request(), db, { id: "qa-user-001", username: "qa-agentic-ascent" })).toBeNull();
    expect(await enforceQaRequestProof(request(), db, { id: "other-user", username: "qa-agentic-ascent" })).toMatchObject({ status: 403 });
    expect(await enforceQaRequestProof(request(), db, { id: "qa-user-001", username: "other-account" })).toMatchObject({ status: 403 });
    expect(await enforceQaRequestProof(request(), identityDb({ actualDatabaseOid: "19422" }))).toMatchObject({ status: 503 });
  });

  it("blocks a missing proof in QA mode before route code can run", async () => {
    qaEnv();
    const error = await enforceQaRequestProof(request({ marked: false }), identityDb(), { id: "qa-user-001", username: "qa-agentic-ascent" });
    expect(error).toMatchObject({ status: 403 });
  });

  it("rejects QA-marked traffic in a normal app while allowing ordinary requests", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("QA_ISOLATION_ENABLED", "false");
    vi.stubEnv("QA_EXPECTED_ENVIRONMENT_ID", environmentId);
    vi.stubEnv("QA_APP_INSTANCE_ID", instanceId);
    vi.stubEnv("QA_ATTESTATION_KEY", key);
    expect(await enforceQaRequestProof(request())).toMatchObject({ status: 403 });
    expect(await enforceQaRequestProof(request({ marked: false }))).toBeNull();
  });

  it("rejects invalid QA configuration before a request can enter a route", async () => {
    qaEnv();
    vi.stubEnv("QA_ATTESTATION_KEY", "");
    expect(await enforceQaRequestProof(request())).toMatchObject({ status: 403 });
    expect(qaIsolationActive()).toBe(false);
  });
});
