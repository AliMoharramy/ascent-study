import assert from "node:assert/strict";
import { hash } from "@node-rs/argon2";
import { beforeAll, describe, expect, it } from "vitest";
import {
  buildAttestationProof,
  buildProbeProof,
  ensureTemporaryOnboarding,
  withQaRun,
} from "./qa-isolation.mjs";

const ENVIRONMENT_ID = "7a4d1977-5aef-4f6a-90bb-8ad06b59d1a2";
const RUN_ID = "25de9d5e-704c-46aa-b4fc-60f5351016e2";
const KEY = "qa-isolation-key-with-at-least-32-bytes";
const USERNAME = "qa-agentic-ascent";
const PASSWORD = "only-for-this-disposable-qa-account";
let passwordHash;

beforeAll(async () => {
  passwordHash = await hash(PASSWORD);
});

function qaEnv(overrides = {}) {
  return {
    QA_APP_BASE_URL: "http://127.0.0.1:3198",
    QA_DATABASE_URL: "postgresql://qa:unused@127.0.0.1:55432/ascent_qa",
    QA_USERNAME: USERNAME,
    QA_PASSWORD: PASSWORD,
    QA_RUN_ID: RUN_ID,
    QA_EXPECTED_ENVIRONMENT_ID: ENVIRONMENT_ID,
    QA_ATTESTATION_KEY: KEY,
    ...overrides,
  };
}

function identity(overrides = {}) {
  return {
    environment_id: ENVIRONMENT_ID,
    owner_user_id: "qa-user-001",
    marker_username: USERNAME,
    username: USERNAME,
    password_hash: passwordHash,
    system_identifier: "7429186601145227412",
    database_oid: "16384",
    actual_system_identifier: "7429186601145227412",
    actual_database_oid: "16384",
    marker_count: 1,
    timezone: "Asia/Tehran",
    rollover_hour: 4,
    ...overrides,
  };
}

function fixturePool({ row = identity(), onQuery = () => {} } = {}) {
  const queries = [];
  return {
    queries,
    async query(text, values) {
      const sql = typeof text === "string" ? text : text?.text ?? "";
      queries.push({ sql, values });
      onQuery(sql, values);
      if (/FROM focus_sessions/i.test(sql)) return { rows: [], rowCount: 0 };
      if (/\b(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP)\b/i.test(sql)) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    },
    async end() {},
  };
}

function appFetch({ appIdentity = identity(), responseMode = "valid", onRequest = () => {} } = {}) {
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    const entry = { method, pathname: url.pathname, headers };
    requests.push(entry);
    onRequest(entry);
    if (method !== "GET" || url.pathname !== "/api/qa/isolation") {
      return new Response("", { status: 202 });
    }
    if (responseMode === "wrong-local-service") {
      return new Response("<html>wrong service</html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    if (responseMode === "unavailable") return new Response("", { status: 404 });
    const challenge = headers.get("x-ascent-qa-challenge") ?? "";
    const runId = headers.get("x-ascent-qa-run-id") ?? "";
    const environmentId = headers.get("x-ascent-qa-environment-id") ?? "";
    if (headers.get("x-ascent-qa-client-proof") !== buildProbeProof({ challenge, runId, environmentId }, KEY)) {
      return new Response("", { status: 403 });
    }
    const issuedAt = Date.now();
    const payload = {
      environmentId: appIdentity.environment_id,
      ownerUserId: appIdentity.owner_user_id,
      username: appIdentity.username,
      systemIdentifier: appIdentity.actual_system_identifier,
      databaseOid: appIdentity.actual_database_oid,
      challenge: responseMode === "stale-challenge" ? "stale-challenge-value" : challenge,
      runId,
      issuedAt: responseMode === "expired" ? issuedAt - 60_000 : issuedAt,
    };
    payload.proof = buildAttestationProof(payload, KEY);
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  };
  fetchImpl.requests = requests;
  return fetchImpl;
}

describe("temporary onboarding fixture", () => {
  it("restores the exact prior row after temporarily completing onboarding", async () => {
    const before = { json: '{"done":null,"runs":7}', updated_at: "2024-01-02T03:04:05.000Z" };
    const writes = [];
    const cleanups = [];
    const qaRun = {
      account: { id: "qa-user-001" },
      async query(sql, values) {
        writes.push({ sql, values });
        return sql.startsWith("SELECT") ? { rows: [before] } : { rows: [], rowCount: 1 };
      },
      registerCleanup(label, fn) { cleanups.push({ label, fn }); },
    };
    expect(await ensureTemporaryOnboarding(qaRun)).toBe(true);
    expect(writes[1].sql).toContain("ON CONFLICT (user_id, key)");
    expect(JSON.parse(writes[1].values[2])).toMatchObject({ runs: 7, done: expect.any(String) });
    const restored = [];
    await cleanups[0].fn({ query: async (sql, values) => restored.push({ sql, values }) });
    expect(restored).toEqual([{
      sql: "UPDATE kv SET json = $3, updated_at = $4 WHERE user_id = $1 AND key = $2",
      values: ["qa-user-001", "onboarding", before.json, before.updated_at],
    }]);
  });

  it("deletes only a newly created onboarding row and skips already completed profiles", async () => {
    const writes = [];
    const cleanups = [];
    const makeRun = (row) => ({
      account: { id: "qa-user-001" },
      async query(sql, values) {
        writes.push({ sql, values });
        return sql.startsWith("SELECT") ? { rows: row ? [row] : [] } : { rows: [], rowCount: 1 };
      },
      registerCleanup(label, fn) { cleanups.push({ label, fn }); },
    });
    expect(await ensureTemporaryOnboarding(makeRun(null))).toBe(true);
    const removed = [];
    await cleanups[0].fn({ query: async (sql, values) => removed.push({ sql, values }) });
    expect(removed).toEqual([{
      sql: "DELETE FROM kv WHERE user_id = $1 AND key = $2",
      values: ["qa-user-001", "onboarding"],
    }]);
    expect(await ensureTemporaryOnboarding(makeRun({ json: '{"done":"2024-01-01","runs":1}' }))).toBe(false);
    expect(writes.filter(({ sql }) => sql.startsWith("INSERT")).length).toBe(1);
  });
});

function mutatingRequests(fetchImpl) {
  return fetchImpl.requests.filter(({ method }) => !["GET", "HEAD"].includes(method));
}

describe("QA isolation preflight", () => {
  it("requires an explicit app URL before opening the database or contacting HTTP", async () => {
    let opened = 0;
    const fetchImpl = appFetch();
    await expect(withQaRun({
      env: qaEnv({ QA_APP_BASE_URL: "" }),
      poolFactory: () => { opened += 1; return fixturePool(); },
      fetchImpl,
    }, async () => assert.fail("run body must not start"))).rejects.toThrow(/QA_APP_BASE_URL/);
    expect(opened).toBe(0);
    expect(fetchImpl.requests).toHaveLength(0);
  });

  it.each([
    ["missing database URL", { QA_DATABASE_URL: "" }, /QA_DATABASE_URL/],
    ["missing dedicated account", { QA_USERNAME: "" }, /QA_USERNAME/],
    ["missing run identity", { QA_RUN_ID: "" }, /QA_RUN_ID/],
    ["missing environment marker", { QA_EXPECTED_ENVIRONMENT_ID: "" }, /QA_EXPECTED_ENVIRONMENT_ID/],
  ])("fails closed for %s before database or HTTP side effects", async (_label, overrides, error) => {
    let opened = 0;
    const fetchImpl = appFetch();
    await expect(withQaRun({
      env: qaEnv(overrides),
      poolFactory: () => { opened += 1; return fixturePool(); },
      fetchImpl,
    }, async () => assert.fail("run body must not start"))).rejects.toThrow(error);
    expect(opened).toBe(0);
    expect(fetchImpl.requests).toHaveLength(0);
  });

  it.each([
    "localhost:3198",
    "http://qa:secret@localhost:3198",
    "http://127.0.0.1:3198/path",
    "http://127.0.0.1:3198/?mode=unsafe",
    "http://127.0.0.1:3198/#fragment",
    "ftp://127.0.0.1:3198",
  ])("rejects an invalid or ambiguous app URL %s before side effects", async (baseUrl) => {
    let opened = 0;
    const fetchImpl = appFetch();
    await expect(withQaRun({
      env: qaEnv({ QA_APP_BASE_URL: baseUrl }),
      poolFactory: () => { opened += 1; return fixturePool(); },
      fetchImpl,
    }, async () => assert.fail("run body must not start"))).rejects.toThrow(/QA_APP_BASE_URL/);
    expect(opened).toBe(0);
    expect(fetchImpl.requests).toHaveLength(0);
  });

  it("rejects a wrong localhost service without issuing an HTTP mutation or SQL write", async () => {
    const pool = fixturePool();
    const fetchImpl = appFetch({ responseMode: "wrong-local-service" });
    await expect(withQaRun({ env: qaEnv(), poolFactory: () => pool, fetchImpl }, async () => {
      assert.fail("run body must not start");
    })).rejects.toThrow(/attestation/i);
    expect(mutatingRequests(fetchImpl)).toHaveLength(0);
    expect(pool.queries.every(({ sql }) => !/\b(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP)\b/i.test(sql))).toBe(true);
  });

  it("rejects different application and fixture database identities before any mutation", async () => {
    const pool = fixturePool();
    const fetchImpl = appFetch({ appIdentity: identity({ actual_database_oid: "19422" }) });
    await expect(withQaRun({ env: qaEnv(), poolFactory: () => pool, fetchImpl }, async () => {
      assert.fail("run body must not start");
    })).rejects.toThrow(/identity|environment/i);
    expect(mutatingRequests(fetchImpl)).toHaveLength(0);
    expect(pool.queries.every(({ sql }) => !/\b(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP)\b/i.test(sql))).toBe(true);
  });

  it("rejects a missing or stale environment marker without writes", async () => {
    const missingPool = fixturePool({ row: null });
    const missingFetch = appFetch();
    await expect(withQaRun({ env: qaEnv(), poolFactory: () => missingPool, fetchImpl: missingFetch }, async () => {
      assert.fail("run body must not start");
    })).rejects.toThrow(/marker|environment/i);
    expect(missingFetch.requests).toHaveLength(0);

    const staleFetch = appFetch({ responseMode: "stale-challenge" });
    const stalePool = fixturePool();
    await expect(withQaRun({ env: qaEnv(), poolFactory: () => stalePool, fetchImpl: staleFetch }, async () => {
      assert.fail("run body must not start");
    })).rejects.toThrow(/challenge|attestation/i);
    expect(mutatingRequests(staleFetch)).toHaveLength(0);
    expect([...missingPool.queries, ...stalePool.queries].every(({ sql }) => !/\b(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP)\b/i.test(sql))).toBe(true);
  });

  it.each([
    ["duplicated marker", { marker_count: 2 }],
    ["stale cluster marker", { actual_system_identifier: "wrong-cluster" }],
    ["stale database marker", { actual_database_oid: "19422" }],
  ])("rejects an invalid %s before contacting the application", async (_label, overrides) => {
    const pool = fixturePool({ row: identity(overrides) });
    const fetchImpl = appFetch();
    await expect(withQaRun({ env: qaEnv(), poolFactory: () => pool, fetchImpl }, async () => {
      assert.fail("run body must not start");
    })).rejects.toThrow(/marker|identity|database/i);
    expect(fetchImpl.requests).toHaveLength(0);
    expect(pool.queries.every(({ sql }) => !/\b(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP)\b/i.test(sql))).toBe(true);
  });

  it("leaves a pre-existing unrelated open focus session untouched and aborts before login", async () => {
    const pool = fixturePool();
    const originalQuery = pool.query.bind(pool);
    pool.query = async (text, values) => {
      const sql = typeof text === "string" ? text : text?.text ?? "";
      if (/FROM focus_sessions/i.test(sql)) return { rows: [{ id: "someone-elses-running-session" }], rowCount: 1 };
      return originalQuery(text, values);
    };
    const fetchImpl = appFetch();
    await expect(withQaRun({ env: qaEnv(), poolFactory: () => pool, fetchImpl }, async () => {
      assert.fail("run body must not start");
    })).rejects.toThrow(/existing focus session/i);
    expect(fetchImpl.requests.filter(({ pathname }) => pathname === "/api/qa/isolation")).toHaveLength(1);
    expect(mutatingRequests(fetchImpl)).toHaveLength(0);
    expect(pool.queries.every(({ sql }) => !/\b(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP)\b/i.test(sql))).toBe(true);
  });

  it("rejects the wrong QA owner or password before login", async () => {
    const wrongOwnerFetch = appFetch();
    const wrongOwnerPool = fixturePool({ row: identity({ username: "demo" }) });
    await expect(withQaRun({ env: qaEnv(), poolFactory: () => wrongOwnerPool, fetchImpl: wrongOwnerFetch }, async () => {
      assert.fail("run body must not start");
    })).rejects.toThrow(/account|owner/i);
    expect(wrongOwnerFetch.requests).toHaveLength(0);

    const wrongPasswordFetch = appFetch();
    const wrongPasswordPool = fixturePool();
    await expect(withQaRun({
      env: qaEnv({ QA_PASSWORD: "incorrect-password" }),
      poolFactory: () => wrongPasswordPool,
      fetchImpl: wrongPasswordFetch,
    }, async () => assert.fail("run body must not start"))).rejects.toThrow(/account|credentials/i);
    expect(wrongPasswordFetch.requests).toHaveLength(0);
    expect(mutatingRequests(wrongPasswordFetch)).toHaveLength(0);
  });

  it("cleans up after an actual interrupt signal only while the original identity still attests", async () => {
    const pool = fixturePool();
    const fetchImpl = appFetch();
    let cleanupCount = 0;
    const priorExitCode = process.exitCode;
    const fixtureId = "run-owned-test-fixture-01";
    try {
      await expect(withQaRun({ env: qaEnv(), poolFactory: () => pool, fetchImpl }, async (run) => {
        run.registerCleanup("partial fixture", async (context) => {
          cleanupCount += 1;
          await context.query("DELETE FROM test_logs WHERE user_id = $1 AND id = $2", [context.account.id, fixtureId]);
        });
        await run.query("INSERT INTO test_logs (id, user_id) VALUES ($1, $2)", [fixtureId, run.account.id]);
        process.emit("SIGINT");
        await expect(run.query("INSERT INTO test_logs (id, user_id) VALUES ($1, $2)", ["after-interrupt", run.account.id]))
          .rejects.toThrow(/interrupted/i);
        throw new Error("simulated interruption");
      })).rejects.toThrow("simulated interruption");
    } finally {
      process.exitCode = priorExitCode;
    }
    expect(cleanupCount).toBe(1);
    expect(fetchImpl.requests.filter(({ pathname }) => pathname === "/api/qa/isolation").length).toBeGreaterThanOrEqual(2);
    expect(pool.queries.filter(({ sql }) => /\b(?:INSERT|DELETE)\b/i.test(sql)).map(({ sql }) => sql.match(/\b(?:INSERT|DELETE)\b/i)?.[0]?.toUpperCase())).toEqual(["INSERT", "DELETE"]);
  });

  it("skips cleanup and reports unresolved run-owned records if the app is replaced", async () => {
    const pool = fixturePool();
    let probes = 0;
    const fetchImpl = appFetch({ onRequest: () => { probes += 1; } });
    let cleanupCount = 0;
    const originalFetch = fetchImpl;
    const changingFetch = async (...args) => {
      if (probes >= 1) {
        return appFetch({ responseMode: "unavailable" })(...args);
      }
      return originalFetch(...args);
    };
    changingFetch.requests = fetchImpl.requests;
    let failure;
    try {
      await withQaRun({ env: qaEnv(), poolFactory: () => pool, fetchImpl: changingFetch }, async (run) => {
        run.registerCleanup("run-owned focus fixture", async (context) => {
          cleanupCount += 1;
          await context.query("DELETE FROM focus_sessions WHERE user_id = $1 AND id = $2", [context.account.id, "owned-by-this-run"]);
        });
        run.trackFocusSession("owned-by-this-run");
      });
    } catch (error) {
      failure = error;
    }
    expect(cleanupCount).toBe(0);
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.message).toMatch(/cleanup|unresolved/i);
    expect(failure.message).toContain("run-owned focus fixture");
    expect(mutatingRequests(fetchImpl)).toHaveLength(0);
    expect(pool.queries.some(({ sql }) => /DELETE FROM focus_sessions/i.test(sql))).toBe(false);
  });

  it("does not discard an unrelated focus session when a run has no tracked focus ids", async () => {
    const pool = fixturePool();
    const fetchImpl = appFetch();
    let cleanupSql = "";
    const guardedPool = {
      async query(text, values) {
        const sql = typeof text === "string" ? text : text?.text ?? "";
        if (/\\bDELETE\\b/i.test(sql)) cleanupSql = sql;
        return pool.query(text, values);
      },
      async end() {},
    };
    await withQaRun({ env: qaEnv(), poolFactory: () => guardedPool, fetchImpl }, async (run) => {
      run.registerCleanup("focus cleanup", async (context) => {
        if (context.ownedFocusSessionIds.length === 0) return;
        await context.query("DELETE FROM focus_sessions WHERE user_id = $1 AND id = ANY($2::text[])", [
          context.account.id,
          context.ownedFocusSessionIds,
        ]);
      });
      expect([...run.ownedFocusSessionIds]).toEqual([]);
    });
    expect(cleanupSql).toBe("");
  });

  it("rejects an unscoped direct SQL mutation before it reaches PostgreSQL", async () => {
    const pool = fixturePool();
    const fetchImpl = appFetch();
    await withQaRun({ env: qaEnv(), poolFactory: () => pool, fetchImpl }, async (run) => {
      await expect(run.query("DELETE FROM focus_sessions", [])).rejects.toThrow(/explicit account or run-owned record scope/i);
    });
    expect(pool.queries.some(({ sql }) => /DELETE FROM focus_sessions/i.test(sql))).toBe(false);
    expect(mutatingRequests(fetchImpl)).toHaveLength(0);
  });

  it("never includes the attestation key, DB URL, password, or proof in errors", async () => {
    const pool = fixturePool({ row: identity({ actual_system_identifier: "wrong-cluster" }) });
    const fetchImpl = appFetch();
    let message = "";
    try {
      await withQaRun({ env: qaEnv(), poolFactory: () => pool, fetchImpl }, async () => {});
    } catch (error) {
      message = String(error);
    }
    for (const secret of [KEY, "postgresql://qa:unused@127.0.0.1:55432/ascent_qa", PASSWORD]) {
      expect(message).not.toContain(secret);
    }
  });
});
