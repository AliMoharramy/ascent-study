import assert from "node:assert/strict";
import { hash } from "@node-rs/argon2";
import { beforeAll, describe, expect, it } from "vitest";
import {
  buildAttestationProof,
  buildProbeProof,
  ensureTemporaryOnboarding,
  validateQaBrowserCaptureUrl,
  withQaRun,
} from "./qa-isolation.mjs";
import { createQaFixtureOperations } from "./qa-fixtures.mjs";
import { seedTodayVisualFixtures } from "./today-v2-test-fixtures.mjs";

const ENVIRONMENT_ID = "7a4d1977-5aef-4f6a-90bb-8ad06b59d1a2";
const RUN_ID = "25de9d5e-704c-46aa-b4fc-60f5351016e2";
const APP_INSTANCE_ID = "361d0a8b-94f5-43bd-8d04-77a43a9b4bce";
const PROCESS_NONCE = "e47ea81b-9e04-449e-8d3d-389cfa0b0a82";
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
    QA_APP_INSTANCE_ID: APP_INSTANCE_ID,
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
    const instanceId = headers.get("x-ascent-qa-app-instance-id") ?? "";
    if (headers.get("x-ascent-qa-client-proof") !== buildProbeProof({ challenge, runId, environmentId, instanceId }, KEY)) {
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
      instanceId: responseMode === "wrong-instance" ? "2b2c4bd7-9c23-4566-9e20-03a369e28cf4" : instanceId,
      processNonce: responseMode === "replacement" ? "bddf099a-44c1-43b3-b2ac-5fd768a48a60" : PROCESS_NONCE,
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
    const cleanups = [];
    const qaRun = {
      account: { id: "qa-user-001" },
      async query() { return { rows: [before], rowCount: 1 }; },
      fixtures: { async setKv(value) { qaRun.applied = value; } },
      registerCleanup(label, fn) { cleanups.push({ label, fn }); },
    };
    expect(await ensureTemporaryOnboarding(qaRun)).toBe(true);
    expect(qaRun.applied).toMatchObject({ key: "onboarding", expected: before, updatedAt: expect.any(String) });
    expect(JSON.parse(qaRun.applied.nextJson)).toMatchObject({ runs: 7, done: expect.any(String) });
    const restored = [];
    await cleanups[0].fn({ fixtures: { async restoreKv(value) { restored.push(value); } } });
    expect(restored[0]).toMatchObject({ key: "onboarding", before, expectedCurrent: { json: qaRun.applied.nextJson, updated_at: qaRun.applied.updatedAt } });
  });

  it("deletes only a newly created onboarding row and skips already completed profiles", async () => {
    const cleanups = [];
    const writes = [];
    const makeRun = (row) => {
      const run = {
        account: { id: "qa-user-001" },
        async query() { return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }; },
        fixtures: { async setKv(value) { writes.push(value); } },
        registerCleanup(label, fn) { cleanups.push({ label, fn }); },
      };
      return run;
    };
    expect(await ensureTemporaryOnboarding(makeRun(null))).toBe(true);
    const removed = [];
    await cleanups[0].fn({ fixtures: { async restoreKv(value) { removed.push(value); } } });
    expect(removed[0]).toMatchObject({ before: null, key: "onboarding" });
    expect(await ensureTemporaryOnboarding(makeRun({ json: '{"done":"2024-01-01","runs":1}' }))).toBe(false);
    expect(writes).toHaveLength(1);
  });

  it("registers a conditional cleanup before an onboarding write with a lost acknowledgement", async () => {
    const cleanups = [];
    let attempted;
    const qaRun = {
      account: { id: "qa-user-001" },
      async query() { return { rows: [], rowCount: 0 }; },
      fixtures: { async setKv(value) { attempted = value; throw new Error("connection closed after commit"); } },
      registerCleanup(label, fn) { cleanups.push({ label, fn }); },
    };
    await expect(ensureTemporaryOnboarding(qaRun)).rejects.toThrow("connection closed after commit");
    const restored = [];
    await cleanups[0].fn({ fixtures: { async restoreKv(value) { restored.push(value); } } });
    expect(restored[0].expectedCurrent).toMatchObject({ json: attempted.nextJson, updated_at: attempted.updatedAt });
  });
});

describe("partial fixture initialization", () => {
  it("registers run-scoped cleanup before the first fixture insert can lose its acknowledgement", async () => {
    const cleanups = [];
    const attempted = [];
    const deleted = [];
    const pool = {
      async query() { return { rows: [], rowCount: 0 }; },
      fixtures: {
        async insertStudyLog(value) { attempted.push(value); throw new Error("connection closed after commit"); },
        async deleteStudyFixtureRow(table, id) { deleted.push({ table, id }); },
        async insertStudyLogReview() { throw new Error("unexpected review insert"); },
        async insertBoardClaim() { throw new Error("unexpected claim insert"); },
        async insertLootRoll() { throw new Error("unexpected loot insert"); },
      },
    };
    await expect(seedTodayVisualFixtures(pool, "qa-user-001", "2026-11-30", {
      runId: RUN_ID,
      registerCleanup: (label, fn) => cleanups.push({ label, fn }),
    })).rejects.toThrow("connection closed after commit");

    expect(cleanups).toHaveLength(1);
    expect(cleanups[0].label).toContain(RUN_ID);
    expect(attempted[0].id).toMatch(new RegExp(`^${RUN_ID}-today-v2-log-`));
    await cleanups[0].fn();
    expect(deleted.map(({ table }) => table)).toEqual(["study_log_reviews", "study_logs", "board_claims", "loot_rolls"]);
    expect(deleted.every(({ id }) => id.startsWith(`${RUN_ID}-today-v2-`))).toBe(true);
  });
});

function mutatingRequests(fetchImpl) {
  return fetchImpl.requests.filter(({ method }) => !["GET", "HEAD"].includes(method));
}

function guardPage() {
  const handlers = new Map();
  return {
    async setBypassServiceWorker() {},
    async setRequestInterception() {},
    once(event, handler) { if (event === "close") handlers.set("close", handler); },
    on(event, handler) { handlers.set(event, handler); },
    async dispatchRequest(request) { await handlers.get("request")(request); },
    close() { handlers.get("close")?.(); },
  };
}

function guardRequest(url, redirects = []) {
  let headers = { accept: "text/html" };
  let continued = false;
  let abortReason = null;
  return {
    url: () => url,
    resourceType: () => "document",
    redirectChain: () => redirects,
    method: () => "GET",
    headers: () => headers,
    async continue(overrides = {}) { continued = true; headers = overrides.headers ?? headers; },
    async abort(reason) { abortReason = reason; },
    result() { return { headers, continued, abortReason }; },
  };
}

describe("QA visual capture origin guard", () => {
  it("rejects a capture origin without a verified disposable container boundary", async () => {
    await expect(withQaRun({ env: qaEnv(), poolFactory: () => fixturePool(), fetchImpl: appFetch() }, async (run) => {
      await run.installBrowserGuard(guardPage(), { captureBaseUrl: "http://127.0.0.1:3102" });
    })).rejects.toThrow(/verified disposable container and database boundary/);
  });

  it("keeps ordinary QA browser requests bound to the attested app", async () => {
    await withQaRun({ env: qaEnv(), poolFactory: () => fixturePool(), fetchImpl: appFetch() }, async (run) => {
      const page = guardPage();
      await run.installBrowserGuard(page);
      const qaRequest = guardRequest("http://127.0.0.1:3198/today");
      await page.dispatchRequest(qaRequest);
      expect(qaRequest.result().continued).toBe(true);
      expect(qaRequest.result().headers["x-ascent-qa-run-id"]).toBe(RUN_ID);
      expect(qaRequest.result().headers["x-ascent-qa-client-proof"]).toMatch(/^[a-f0-9]{64}$/);
      await run.checkBrowserGuards();
      page.close();
    });
  });

  it.each([
    ["external host", "https://example.com:3102"],
    ["ambiguous path", "http://127.0.0.1:3102/path"],
  ])("rejects %s as a capture origin", async (_label, captureBaseUrl) => {
    await expect(withQaRun({ env: qaEnv(), poolFactory: () => fixturePool(), fetchImpl: appFetch() }, async (run) => {
      await run.installBrowserGuard(guardPage(), { captureBaseUrl });
    })).rejects.toThrow(/VISUAL_CAPTURE_BASE_URL/);
  });

  it("still blocks unconfigured origins and redirected capture requests", async () => {
    await withQaRun({ env: qaEnv(), poolFactory: () => fixturePool(), fetchImpl: appFetch() }, async (run) => {
      const page = guardPage();
      await run.installBrowserGuard(page);
      const external = guardRequest("https://example.com/outside");
      const otherPort = guardRequest("http://127.0.0.1:3104/today");
      const redirected = guardRequest("http://127.0.0.1:3198/today", [{ url: "http://127.0.0.1:3198/login" }]);
      await page.dispatchRequest(external);
      await page.dispatchRequest(otherPort);
      await page.dispatchRequest(redirected);
      expect(external.result().abortReason).toBe("blockedbyclient");
      expect(otherPort.result().abortReason).toBe("blockedbyclient");
      expect(redirected.result().abortReason).toBe("blockedbyclient");
      await expect(run.checkBrowserGuards()).rejects.toThrow(/Browser request guard rejected/);
      page.close();
    });
  });
});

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
    ["missing controlled app instance", { QA_APP_INSTANCE_ID: "" }, /QA_APP_INSTANCE_ID/],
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
    "http://8.8.8.8:3000",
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

  it("keeps QA attestation active on a private Docker app address", async () => {
    const fetchImpl = appFetch();
    const appUrl = "http://172.24.0.2:3000";
    expect(validateQaBrowserCaptureUrl(appUrl)).toBe(appUrl);
    expect(() => validateQaBrowserCaptureUrl("http://8.8.8.8:3000")).toThrow(/VISUAL_CAPTURE_BASE_URL/);
    await withQaRun({ env: qaEnv({ QA_APP_BASE_URL: appUrl }), poolFactory: () => fixturePool(), fetchImpl }, async () => {});
    expect(fetchImpl.requests.map(({ method, pathname }) => [method, pathname])).toEqual([["GET", "/api/qa/isolation"]]);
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
    try {
      await expect(withQaRun({ env: qaEnv(), poolFactory: () => pool, fetchImpl }, async (run) => {
        run.registerCleanup("partial fixture", async (context) => {
          cleanupCount += 1;
          await context.fixtures.restoreRolloverHour(4, 5);
        });
        await run.fixtures.setRolloverHour(4, 5);
        process.emit("SIGINT");
        await expect(run.fixtures.setRolloverHour(5, 6))
          .rejects.toThrow(/interrupted/i);
        throw new Error("simulated interruption");
      })).rejects.toThrow("simulated interruption");
    } finally {
      process.exitCode = priorExitCode;
    }
    expect(cleanupCount).toBe(1);
    expect(fetchImpl.requests.filter(({ pathname }) => pathname === "/api/qa/isolation").length).toBeGreaterThanOrEqual(2);
    expect(pool.queries.filter(({ sql }) => /UPDATE users SET rollover_hour/i.test(sql))).toHaveLength(1);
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
          await context.fixtures.setRolloverHour(4, 5);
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
    expect(pool.queries.some(({ sql }) => /UPDATE users SET rollover_hour/i.test(sql))).toBe(false);
  });

  it("does not discard an unrelated focus session when a run has no tracked focus ids", async () => {
    const pool = fixturePool();
    const fetchImpl = appFetch();
    const guardedPool = {
      async query(text, values) { return pool.query(text, values); },
      async end() {},
    };
    await withQaRun({ env: qaEnv(), poolFactory: () => guardedPool, fetchImpl }, async (run) => {
      run.registerCleanup("focus cleanup", async (context) => {
        expect(await context.runOwnedFocusSessionIds()).toEqual([]);
      });
      run.trackFocusSession("observed-unrelated-session");
      expect([...run.ownedFocusSessionIds]).toEqual(["observed-unrelated-session"]);
    });
  });

  it("rejects an unsupported write before it reaches PostgreSQL", async () => {
    const pool = fixturePool();
    const fetchImpl = appFetch();
    await withQaRun({ env: qaEnv(), poolFactory: () => pool, fetchImpl }, async (run) => {
      await expect(run.query("DELETE FROM focus_sessions", [])).rejects.toThrow(/read-only/i);
    });
    expect(pool.queries.some(({ sql }) => /DELETE FROM focus_sessions/i.test(sql))).toBe(false);
    expect(mutatingRequests(fetchImpl)).toHaveLength(0);
  });

  it("keeps fixture writes inside the fixed owner-bound operation set", async () => {
    const writes = [];
    const fixture = createQaFixtureOperations({
      accountId: "qa-user-001",
      runId: RUN_ID,
      read: async (text, values) => ({ rows: [{ rollover_hour: 5 }], rowCount: 1, text, values }),
      write: async (text, values, expectedRows) => {
        writes.push({ text, values, expectedRows });
        return { rows: [{ id: values[0] }], rowCount: 1 };
      },
      assertFocusOwned: async () => false,
    });

    await expect(fixture.deleteStudyFixtureRow("users", `${RUN_ID}-target`)).rejects.toThrow(/unsupported/i);
    await expect(fixture.insertDayClose({ id: "another-run-target", date: "2026-11-30" })).rejects.toThrow(/bound to this QA run/i);
    await expect(fixture.backdateFocusSession("external-session", 10)).rejects.toThrow(/not owned/i);
    expect(writes).toHaveLength(0);

    await expect(fixture.restoreRolloverHour(4, 6)).rejects.toThrow(/changed concurrently/i);
    expect(writes).toHaveLength(0);
  });

  it("fails closed on unexpected fixture row counts", async () => {
    const writes = [];
    const fixture = createQaFixtureOperations({
      accountId: "qa-user-001",
      runId: RUN_ID,
      read: async () => ({ rows: [{ rollover_hour: 4 }], rowCount: 1 }),
      write: async (text, values) => {
        writes.push({ text, values });
        return { rows: [{ id: "qa-user-001" }, { id: "other-user" }], rowCount: 2 };
      },
      assertFocusOwned: async () => false,
    });
    await expect(fixture.setRolloverHour(4, 5)).rejects.toThrow(/expected one QA-owned row, found 2/i);
    expect(writes[0].text).toContain("WHERE id = $1");
    expect(writes[0].values).toEqual(["qa-user-001", 4, 5]);
  });

  it("refuses a replaced app after attestation and before a fixture write", async () => {
    const pool = fixturePool();
    const originalFetch = appFetch();
    const replacementFetch = appFetch({ responseMode: "replacement" });
    let probes = 0;
    const replacingFetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.url);
      if (url.pathname === "/api/qa/isolation") {
        probes += 1;
        return await (probes === 1 ? originalFetch : replacementFetch)(input, init);
      }
      return await originalFetch(input, init);
    };
    replacingFetch.requests = originalFetch.requests;

    await expect(withQaRun({ env: qaEnv(), poolFactory: () => pool, fetchImpl: replacingFetch }, async (run) => {
      run.registerCleanup("replacement fixture", async (context) => context.fixtures.setRolloverHour(4, 5));
      await run.fixtures.setRolloverHour(4, 5);
    })).rejects.toThrow(/attestation|identity/i);

    expect(pool.queries.some(({ sql }) => /UPDATE users SET rollover_hour/i.test(sql))).toBe(false);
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
