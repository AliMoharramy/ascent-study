import { createHmac, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { enforceQaMutationProof, qaIsolationActive, scopeQaClientRequestId, verifyQaMutationRequest } from "./qaIsolation";

const key = "server-side-qa-isolation-key-with-at-least-32-bytes";
const environmentId = "7a4d1977-5aef-4f6a-90bb-8ad06b59d1a2";
const runId = "25de9d5e-704c-46aa-b4fc-60f5351016e2";

afterEach(() => vi.unstubAllEnvs());

function request(overrides: Partial<{ method: string; pathname: string; issuedAt: number; nonce: string }> = {}) {
  const data = {
    method: "POST",
    pathname: "/api/focus",
    issuedAt: Date.now(),
    nonce: randomBytes(24).toString("hex"),
    ...overrides,
  };
  const proof = createHmac("sha256", key)
    .update(["mutation", data.method, data.pathname, runId, environmentId, String(data.issuedAt), data.nonce].join("\n"))
    .digest("hex");
  return new Request(`http://127.0.0.1:3198${data.pathname}`, {
    method: data.method,
    headers: {
      "x-ascent-qa-run-id": runId,
      "x-ascent-qa-environment-id": environmentId,
      "x-ascent-qa-issued-at": String(data.issuedAt),
      "x-ascent-qa-nonce": data.nonce,
      "x-ascent-qa-client-proof": proof,
    },
  });
}

describe("QA mutation request verification", () => {
  it("tags focus request IDs with the active run and keeps them within the storage limit", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("QA_ISOLATION_ENABLED", "true");
    vi.stubEnv("QA_EXPECTED_ENVIRONMENT_ID", environmentId);
    vi.stubEnv("QA_ATTESTATION_KEY", key);
    const req = new Request("http://127.0.0.1:3198/api/focus", {
      headers: { "x-ascent-qa-run-id": runId },
    });
    const tagged = scopeQaClientRequestId(req, "x".repeat(120));
    expect(tagged).toBe(`${runId}:${"x".repeat(43)}`);
    expect(String(tagged)).toHaveLength(80);
  });

  it("accepts one fresh proof for the exact HTTP method and path, then rejects its replay", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("QA_ISOLATION_ENABLED", "true");
    vi.stubEnv("QA_EXPECTED_ENVIRONMENT_ID", environmentId);
    vi.stubEnv("QA_ATTESTATION_KEY", key);
    const req = request();
    expect(qaIsolationActive()).toBe(true);
    expect(verifyQaMutationRequest(req)).toBe(true);
    expect(verifyQaMutationRequest(req)).toBe(false);
  });

  it("rejects a stale proof, a wrong endpoint, and an altered environment identity", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("QA_ISOLATION_ENABLED", "true");
    vi.stubEnv("QA_EXPECTED_ENVIRONMENT_ID", environmentId);
    vi.stubEnv("QA_ATTESTATION_KEY", key);
    expect(verifyQaMutationRequest(request({ issuedAt: Date.now() - 60_000 }))).toBe(false);
    const signedForFocus = request();
    expect(verifyQaMutationRequest(new Request("http://127.0.0.1:3198/api/undo", signedForFocus))).toBe(false);
    const mismatched = request();
    const headers = new Headers(mismatched.headers);
    headers.set("x-ascent-qa-environment-id", "1ed2246a-c58f-4e12-a494-dfd5f6ab8371");
    expect(verifyQaMutationRequest(new Request(mismatched, { headers }))).toBe(false);
  });

  it("checks the app database marker and account before permitting an authorized mutation", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("QA_ISOLATION_ENABLED", "true");
    vi.stubEnv("QA_EXPECTED_ENVIRONMENT_ID", environmentId);
    vi.stubEnv("QA_USERNAME", "qa-agentic-ascent");
    vi.stubEnv("QA_ATTESTATION_KEY", key);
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
    };
    const db = { execute: async () => ({ rows: [row] }) } as unknown as Db;
    expect(await enforceQaMutationProof(request(), db, { id: "qa-user-001", username: "qa-agentic-ascent" })).toBeNull();
    expect(await enforceQaMutationProof(request(), db, { id: "other-user", username: "qa-agentic-ascent" })).toMatchObject({ status: 403 });
    const staleDb = { execute: async () => ({ rows: [{ ...row, actualDatabaseOid: "19422" }] }) } as unknown as Db;
    expect(await enforceQaMutationProof(request(), staleDb)).toMatchObject({ status: 503 });
  });

  it("requires the proof in explicitly enabled development and cannot activate it in production", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("QA_ISOLATION_ENABLED", "true");
    vi.stubEnv("QA_EXPECTED_ENVIRONMENT_ID", environmentId);
    vi.stubEnv("QA_ATTESTATION_KEY", "");
    expect(await enforceQaMutationProof(request())).toMatchObject({ status: 503 });
    expect(qaIsolationActive()).toBe(false);

    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("QA_ATTESTATION_KEY", key);
    expect(qaIsolationActive()).toBe(false);
    expect(await enforceQaMutationProof(request())).toBeNull();
  });
});
