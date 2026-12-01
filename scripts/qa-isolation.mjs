import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { verify } from "@node-rs/argon2";
import { Pool } from "pg";
import { createQaFixtureOperations } from "./qa-fixtures.mjs";
import { isVerifiedCaptureOrigin } from "./visual-capture-boundary.mjs";

const REQUIRED_ENV = [
  "QA_APP_BASE_URL",
  "QA_DATABASE_URL",
  "QA_USERNAME",
  "QA_PASSWORD",
  "QA_RUN_ID",
  "QA_EXPECTED_ENVIRONMENT_ID",
  "QA_APP_INSTANCE_ID",
  "QA_ATTESTATION_KEY",
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOOPBACKS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_ATTESTATION_AGE_MS = 30_000;
const PROBE_PATH = "/api/qa/isolation";

function configError(name) {
  return new Error(`QA isolation configuration is invalid: ${name}.`);
}

function required(env, key) {
  const value = env[key];
  if (typeof value !== "string" || value.trim() === "") throw configError(key);
  return value;
}

function isPrivateDockerIpv4(hostname) {
  if (isIP(hostname) !== 4) return false;
  const [first, second] = hostname.split(".").map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

function isLocalQaHost(hostname) {
  return LOOPBACKS.has(hostname.toLowerCase()) || isPrivateDockerIpv4(hostname);
}

function validateAppUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw configError("QA_APP_BASE_URL"); }
  if (!isLocalQaHost(url.hostname) || !["http:", "https:"].includes(url.protocol) || !url.port ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash || value.trim() !== value) {
    throw configError("QA_APP_BASE_URL");
  }
  return url.origin;
}

export function validateQaBrowserCaptureUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw configError("VISUAL_CAPTURE_BASE_URL"); }
  if (!isLocalQaHost(url.hostname) || !["http:", "https:"].includes(url.protocol) || !url.port ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash || value.trim() !== value) {
    throw configError("VISUAL_CAPTURE_BASE_URL");
  }
  return url.origin;
}

export function scopeQaSessionCookiesToVerifiedCaptureOrigin(cookies, value, boundary) {
  const captureOrigin = validateQaBrowserCaptureUrl(value);
  if (!isVerifiedCaptureOrigin(boundary, captureOrigin, "pr")) {
    throw new Error("QA session cookies cannot be scoped to an unverified PR capture origin.");
  }
  return cookies.map((cookie) => ({ ...cookie, url: captureOrigin }));
}

function validateDatabaseUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw configError("QA_DATABASE_URL"); }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || !url.pathname.slice(1) || !url.username || !url.password || url.hash || value.trim() !== value) {
    throw configError("QA_DATABASE_URL");
  }
  return value;
}

export function parseQaArgs(argv = process.argv.slice(2), env = process.env) {
  const values = {};
  const aliases = new Map([["--base", "QA_APP_BASE_URL"], ["--database", "QA_DATABASE_URL"], ["--user", "QA_USERNAME"], ["--run-id", "QA_RUN_ID"]]);
  const allowed = new Set([...aliases.keys(), "--case", "--capture-states", "--capture-scenarios", "--capture-only", "--capture-contextual", "--out", "--tag", "--update"]);
  const flags = new Set(["--capture-only", "--capture-contextual", "--update"]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!allowed.has(arg)) throw new Error(`Unknown QA argument: ${arg}.`);
    if (flags.has(arg)) { values[arg.slice(2).replaceAll("-", "_")] = true; continue; }
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}.`);
    values[aliases.get(arg) ?? arg.slice(2).replaceAll("-", "_")] = value;
    i += 1;
  }
  const merged = { ...env };
  for (const [key, value] of Object.entries(values)) {
    const envKey = key.startsWith("QA_") ? key : `QA_${key.toUpperCase()}`;
    if (["QA_APP_BASE_URL", "QA_DATABASE_URL", "QA_USERNAME", "QA_RUN_ID"].includes(envKey)) merged[envKey] = value;
  }
  return { values, env: merged, config: loadQaConfig(merged) };
}

export function loadQaConfig(env = process.env) {
  for (const name of REQUIRED_ENV) required(env, name);
  const appBaseUrl = validateAppUrl(required(env, "QA_APP_BASE_URL"));
  const databaseUrl = validateDatabaseUrl(required(env, "QA_DATABASE_URL"));
  const username = required(env, "QA_USERNAME").toLowerCase();
  if (!/^qa-[a-z0-9][a-z0-9-]{1,61}$/i.test(username) || username.toLowerCase() === "qa-demo") throw configError("QA_USERNAME (use a dedicated qa-* account)");
  const runId = required(env, "QA_RUN_ID").toLowerCase();
  const expectedEnvironmentId = required(env, "QA_EXPECTED_ENVIRONMENT_ID").toLowerCase();
  const appInstanceId = required(env, "QA_APP_INSTANCE_ID").toLowerCase();
  if (!UUID.test(runId)) throw configError("QA_RUN_ID");
  if (!UUID.test(expectedEnvironmentId)) throw configError("QA_EXPECTED_ENVIRONMENT_ID");
  if (!UUID.test(appInstanceId)) throw configError("QA_APP_INSTANCE_ID");
  const attestationKey = required(env, "QA_ATTESTATION_KEY");
  if (Buffer.byteLength(attestationKey) < 32) throw configError("QA_ATTESTATION_KEY (minimum 32 bytes)");
  return { appBaseUrl, databaseUrl, username, password: required(env, "QA_PASSWORD"), runId, expectedEnvironmentId, appInstanceId, attestationKey };
}

function hmac(message, key) {
  return createHmac("sha256", key).update(message).digest("hex");
}

function safeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

function canonicalAttestation(payload) {
  return [payload.environmentId, payload.ownerUserId, payload.username, payload.systemIdentifier, payload.databaseOid,
    payload.challenge, payload.runId, payload.instanceId, payload.processNonce, String(payload.issuedAt)].join("\n");
}

export function buildProbeProof({ challenge, runId, environmentId, instanceId }, key) {
  return hmac(["probe", challenge, runId, environmentId, instanceId].join("\n"), key);
}

export function buildAttestationProof(payload, key) {
  return hmac(canonicalAttestation(payload), key);
}

export function buildMutationProof({ method, pathname, runId, environmentId, instanceId, processNonce, issuedAt, nonce }, key) {
  return hmac(["request", method.toUpperCase(), pathname, runId, environmentId, instanceId, processNonce, String(issuedAt), nonce].join("\n"), key);
}

export function verifyMutationProof({ method, pathname, runId, environmentId, instanceId, processNonce, issuedAt, nonce, proof }, key, now = Date.now()) {
  if (typeof pathname !== "string" || !pathname.startsWith("/") || pathname.startsWith("//")) return false;
  if (!UUID.test(runId ?? "") || !UUID.test(environmentId ?? "") || !UUID.test(instanceId ?? "") ||
      typeof processNonce !== "string" || !UUID.test(processNonce) || !Number.isSafeInteger(Number(issuedAt)) ||
      Math.abs(now - Number(issuedAt)) > MAX_ATTESTATION_AGE_MS || !/^[0-9a-f]{48}$/i.test(nonce ?? "")) return false;
  return safeEqualHex(proof, buildMutationProof({ method, pathname, runId, environmentId, instanceId, processNonce, issuedAt, nonce }, key));
}

export const QA_DATABASE_IDENTITY_SQL = `
SELECT m.environment_id::text AS environment_id,
       m.owner_user_id::text AS owner_user_id,
       m.qa_username AS marker_username,
       u.id::text AS account_id,
       u.username,
       u.password_hash,
       m.system_identifier::text AS system_identifier,
       m.database_oid::text AS database_oid,
       public.qa_system_identifier()::text AS actual_system_identifier,
       (SELECT oid::text FROM pg_catalog.pg_database WHERE datname = current_database()) AS actual_database_oid,
       (SELECT count(*)::int FROM public.qa_environment_markers) AS marker_count,
       u.timezone,
       u.rollover_hour
FROM public.qa_environment_markers m
JOIN public.users u ON u.id::text = m.owner_user_id::text AND u.username = m.qa_username
WHERE m.singleton = true
`;

function identityFrom(row) {
  return row && {
    environmentId: String(row.environment_id ?? ""),
    ownerUserId: String(row.owner_user_id ?? row.account_id ?? ""),
    username: String(row.username ?? ""),
    systemIdentifier: String(row.system_identifier ?? ""),
    databaseOid: String(row.database_oid ?? ""),
    actualSystemIdentifier: String(row.actual_system_identifier ?? ""),
    actualDatabaseOid: String(row.actual_database_oid ?? ""),
    markerCount: Number(row.marker_count ?? 0),
  };
}

export function sameIdentity(left, right) {
  const a = typeof left?.environmentId === "string" ? left : identityFrom(left);
  const b = typeof right?.environmentId === "string" ? right : identityFrom(right);
  return Boolean(a && b && a.environmentId === b.environmentId && a.ownerUserId === b.ownerUserId && a.username === b.username &&
    a.systemIdentifier === b.systemIdentifier && a.databaseOid === b.databaseOid &&
    a.actualSystemIdentifier === b.actualSystemIdentifier && a.actualDatabaseOid === b.actualDatabaseOid && a.markerCount === b.markerCount);
}

function ensureIdentity(row, config) {
  const identity = identityFrom(row);
  if (!identity || identity.markerCount !== 1) throw new Error("QA isolation marker is missing or ambiguous.");
  if (identity.environmentId !== config.expectedEnvironmentId || !UUID.test(identity.environmentId)) throw new Error("QA environment identity does not match the configured disposable environment.");
  if (!identity.ownerUserId || identity.username !== config.username || row.marker_username !== config.username) throw new Error("QA account ownership does not match the configured dedicated account.");
  if (!identity.systemIdentifier || identity.systemIdentifier !== identity.actualSystemIdentifier || !identity.databaseOid || identity.databaseOid !== identity.actualDatabaseOid) {
    throw new Error("QA database isolation marker does not match the connected PostgreSQL system and database.");
  }
  return identity;
}

function rowFor(result, label) {
  if (!result || result.rows?.length !== 1) throw new Error(`${label} could not verify exactly one QA database marker and account.`);
  return result.rows[0];
}

function readOnlyStatement(sql) {
  const text = String(sql).trim().replace(/;\s*$/, "");
  if (!/^SELECT\b/i.test(text) || text.includes(";")) {
    throw new Error("QA query access is read-only; use a supported fixture operation for writes.");
  }
  return text;
}

export async function executeReadOnlyTransaction(pool, query) {
  if (typeof pool.connect !== "function") throw new TypeError("QA read-only transactions require a PostgreSQL pool with connect().");
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const result = await client.query(query);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function executeReadOnly(pool, sql, values) {
  const text = readOnlyStatement(sql);
  const query = { text, values: Array.isArray(values) ? values : [], queryMode: "extended" };
  if (typeof pool.connect !== "function") return await pool.query(query);
  return await executeReadOnlyTransaction(pool, query);
}

function safeErrorMessage(error, config) {
  let message = error instanceof Error ? error.message : "QA isolation failed.";
  for (const secret of [config.databaseUrl, config.password, config.attestationKey]) {
    if (secret) message = message.replaceAll(secret, "[redacted]");
  }
  return message.slice(0, 500);
}

function safeError(error, config) {
  const message = safeErrorMessage(error, config);
  const result = error instanceof AggregateError
    ? new AggregateError([...error.errors].map((inner) => safeError(inner, config)), message)
    : new Error(message);
  if (error instanceof Error && error.stack) {
    const frames = error.stack.split("\n").slice(1, 7).map((frame) => safeErrorMessage(new Error(frame), config));
    result.stack = `${result.name}: ${message}${frames.length ? `\n${frames.join("\n")}` : ""}`;
  }
  return result;
}

export async function ensureTemporaryOnboarding(qaRun) {
  const result = await qaRun.query("SELECT json, updated_at::text AS updated_at FROM kv WHERE user_id = $1 AND key = $2", [qaRun.account.id, "onboarding"]);
  const before = result.rows[0] ?? null;
  let value = { done: null, runs: 0 };
  try {
    const parsed = before ? (typeof before.json === "string" ? JSON.parse(before.json) : before.json) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) value = parsed;
  } catch {
    // Match the application's fallback for malformed profile JSON, then restore the raw original row.
  }
  if (value.done) return false;

  const nextJson = JSON.stringify({ ...value, done: new Date().toISOString().slice(0, 10) });
  const updatedAt = new Date().toISOString();
  const expectedCurrent = { json: nextJson, updated_at: updatedAt };
  qaRun.registerCleanup("restore temporary QA onboarding profile", async (context) => {
    await context.fixtures.restoreKv({ key: "onboarding", expectedCurrent, before });
  });
  await qaRun.fixtures.setKv({ key: "onboarding", expected: before, nextJson, updatedAt });
  return true;
}

export async function withQaRun(options, callback) {
  const config = loadQaConfig(options.env ?? process.env);
  const fetchImpl = options.fetchImpl ?? fetch;
  const pool = options.poolFactory ? await options.poolFactory(config) : new Pool({ connectionString: config.databaseUrl, max: 3 });
  let client;
  let advisoryLockHeld = false;
  const cleanup = [];
  const ownedFocusSessionIds = new Set();
  const ownedEventIds = new Set();
  const ownedRecordIds = new Set();
  const guardErrors = [];
  const browserPages = new Set();
  let loginCookieHeader = null;
  let loginCsrf = null;
  let loginCleanupRegistered = false;
  let interrupted = false;
  let cleaningUp = false;
  let interruptClose = Promise.resolve();
  let expectedIdentity;
  let expectedAppProcessNonce;
  let fixtureOperations;
  let account;
  let primaryError;
  let result;

  const onInterrupt = (signal) => {
    interrupted = true;
    process.exitCode = signal === "SIGINT" ? 130 : 143;
    interruptClose = Promise.allSettled([...browserPages].map((page) => page.close()));
  };
  const onSigint = () => onInterrupt("SIGINT");
  const onSigterm = () => onInterrupt("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  const rawQuery = (sql, values) => (client ?? pool).query(sql, values);

  async function databaseIdentity() {
    const result = await rawQuery(QA_DATABASE_IDENTITY_SQL);
    const row = rowFor(result, "Database identity");
    const identity = ensureIdentity(row, config);
    if (expectedIdentity && !sameIdentity(identity, expectedIdentity)) throw new Error("QA database identity changed during this run.");
    return { identity, row };
  }

  async function verifyApp() {
    const challenge = randomBytes(32).toString("hex");
    const headers = {
      "x-ascent-qa-challenge": challenge,
      "x-ascent-qa-run-id": config.runId,
      "x-ascent-qa-environment-id": config.expectedEnvironmentId,
      "x-ascent-qa-app-instance-id": config.appInstanceId,
      "x-ascent-qa-client-proof": buildProbeProof({ challenge, runId: config.runId, environmentId: config.expectedEnvironmentId, instanceId: config.appInstanceId }, config.attestationKey),
    };
    let response;
    try { response = await fetchImpl(`${config.appBaseUrl}${PROBE_PATH}`, { method: "GET", headers, redirect: "error" }); }
    catch { throw new Error("QA application attestation is unavailable or the service changed."); }
    const contentType = response.headers?.get?.("content-type") ?? "";
    if (!response.ok || !contentType.toLowerCase().includes("application/json")) throw new Error("QA application attestation rejected this service.");
    let payload;
    try { payload = await response.json(); } catch { throw new Error("QA application attestation returned an invalid response."); }
    const appIdentity = {
      environmentId: payload.environmentId,
      ownerUserId: payload.ownerUserId,
      username: payload.username,
      systemIdentifier: payload.systemIdentifier,
      databaseOid: payload.databaseOid,
      actualSystemIdentifier: payload.systemIdentifier,
      actualDatabaseOid: payload.databaseOid,
      markerCount: 1,
    };
    if (!expectedAppProcessNonce) expectedAppProcessNonce = payload.processNonce;
    if (payload.challenge !== challenge || payload.runId !== config.runId || payload.issuedAt == null ||
        payload.instanceId !== config.appInstanceId || !UUID.test(payload.processNonce ?? "") || payload.processNonce !== expectedAppProcessNonce ||
        Math.abs(Date.now() - Number(payload.issuedAt)) > MAX_ATTESTATION_AGE_MS || !safeEqualHex(payload.proof, buildAttestationProof(payload, config.attestationKey)) ||
        !sameIdentity(appIdentity, expectedIdentity)) throw new Error("QA application and fixture database identity attestation did not match.");
    return appIdentity;
  }

  async function verifyCurrentIdentity() {
    const { identity } = await databaseIdentity();
    if (!expectedIdentity) expectedIdentity = identity;
    await verifyApp();
    return identity;
  }

  async function assertCurrent() {
    if (interrupted && !cleaningUp) throw new Error("QA run interrupted before the next mutation.");
    return verifyCurrentIdentity();
  }

  async function writeFixture(text, values, expectedRows, { allowZero = false } = {}) {
    if (typeof text !== "string" || !Array.isArray(values)) throw new TypeError("QA fixture writes must use a parameterized operation.");
    await assertCurrent();
    const result = await pool.query({ text, values, queryMode: "extended" });
    if (result?.rowCount !== expectedRows && !(allowZero && result?.rowCount === 0)) {
      throw new Error(`QA fixture operation expected ${expectedRows} affected row(s), found ${result?.rowCount ?? 0}.`);
    }
    return result;
  }

  const scope = {
    config: { appBaseUrl: config.appBaseUrl, username: config.username, runId: config.runId, expectedEnvironmentId: config.expectedEnvironmentId, appInstanceId: config.appInstanceId },
    get account() { return account; },
    get fixtures() {
      if (!fixtureOperations) throw new Error("QA fixture operations are unavailable before identity verification.");
      return fixtureOperations;
    },
    ownedFocusSessionIds,
    ownedEventIds,
    ownedRecordIds,
    query: async (sql, values) => await executeReadOnly(pool, sql, values),
    registerCleanup(label, fn) {
      if (typeof label !== "string" || !label.trim() || typeof fn !== "function") throw new TypeError("Cleanup requires a label and callback.");
      cleanup.push({ label: label.trim(), fn });
    },
    trackFocusSession(id) { if (typeof id === "string" && id) ownedFocusSessionIds.add(id); },
    trackEvent(id) { if (typeof id === "string" && id) ownedEventIds.add(id); },
    trackRecord(id) { if (typeof id === "string" && id) ownedRecordIds.add(id); },
    assertCurrent,
    async isFocusSessionOwned(id) {
      if (typeof id !== "string" || !id) return false;
      const result = await scope.query(`
        SELECT e.id
        FROM events e
        WHERE e.user_id = $1 AND e.type = 'focus.started'
          AND e.payload_json::jsonb ->> 'sessionId' = $3
          AND left(e.client_request_id, length($2)) = $2
        LIMIT 1
      `, [account.id, `${config.runId}:`, id]);
      return result.rowCount === 1;
    },
    async runOwnedFocusSessionIds() {
      const result = await scope.query(`
        SELECT DISTINCT f.id
        FROM focus_sessions f
        JOIN events e ON e.user_id = f.user_id AND e.type = 'focus.started'
          AND e.payload_json::jsonb ->> 'sessionId' = f.id
          AND left(e.client_request_id, length($2)) = $2
        WHERE f.user_id = $1
      `, [account.id, `${config.runId}:`]);
      return result.rows.map((row) => row.id);
    },
    async isEventOwned(id) {
      if (typeof id !== "string" || !id) return false;
      const result = await scope.query(`
        SELECT target.id FROM events target
        WHERE target.user_id = $1 AND target.id = $2 AND (
          left(target.client_request_id, length($3)) = $3
          OR (target.type IN ('focus.stopped', 'focus.manual') AND EXISTS (
            SELECT 1 FROM events started WHERE started.user_id = target.user_id AND started.type = 'focus.started'
              AND left(started.client_request_id, length($3)) = $3
              AND started.payload_json::jsonb ->> 'sessionId' = target.payload_json::jsonb ->> 'sessionId'
          ))
        ) LIMIT 1
      `, [account.id, id, `${config.runId}:`]);
      return result.rowCount === 1;
    },
    async mutationHeaders(method, pathname) {
      await assertCurrent();
      const issuedAt = Date.now();
      const nonce = randomBytes(24).toString("hex");
      const proof = buildMutationProof({ method, pathname, runId: config.runId, environmentId: config.expectedEnvironmentId,
        instanceId: config.appInstanceId, processNonce: expectedAppProcessNonce, issuedAt, nonce }, config.attestationKey);
      return {
        "x-ascent-qa-run-id": config.runId,
        "x-ascent-qa-environment-id": config.expectedEnvironmentId,
        "x-ascent-qa-app-instance-id": config.appInstanceId,
        "x-ascent-qa-app-process-nonce": expectedAppProcessNonce,
        "x-ascent-qa-issued-at": String(issuedAt),
        "x-ascent-qa-nonce": nonce,
        "x-ascent-qa-client-proof": proof,
      };
    },
    async fetch(pathname, init = {}) {
      const url = new URL(pathname, config.appBaseUrl);
      if (url.origin !== config.appBaseUrl) throw new Error("QA request target is outside the verified application origin.");
      const method = (init.method ?? "GET").toUpperCase();
      const headers = new Headers(init.headers);
      for (const [key, value] of Object.entries(await scope.mutationHeaders(method, `${url.pathname}${url.search}`))) headers.set(key, value);
      return fetchImpl(url.toString(), { ...init, method, headers, redirect: "error" });
    },
    async login() {
      if (!loginCleanupRegistered) {
        loginCleanupRegistered = true;
        scope.registerCleanup("QA authentication session", async (context) => {
          if (!loginCookieHeader || !loginCsrf) return;
          const response = await context.fetch("/api/auth/logout", {
            method: "POST",
            headers: { cookie: loginCookieHeader, "x-csrf-token": loginCsrf },
          });
          if (!response.ok) throw new Error(`Could not end the QA authentication session (HTTP ${response.status}).`);
        });
      }
      const response = await scope.fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: config.username, password: config.password }),
      });
      if (!response.ok) throw new Error(`QA login failed (HTTP ${response.status}).`);
      const cookies = response.headers.getSetCookie?.().map((cookie) => {
        const [pair] = cookie.split(";");
        const split = pair.indexOf("=");
        return { name: pair.slice(0, split), value: pair.slice(split + 1), url: config.appBaseUrl };
      }) ?? [];
      loginCsrf = cookies.find(({ name }) => name === "ascent_csrf")?.value ?? null;
      loginCookieHeader = cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
      if (!loginCsrf || !cookies.some(({ name }) => name === "ascent_session")) throw new Error("QA login did not return the expected session cookies.");
      return { cookies, csrf: loginCsrf };
    },
    async installBrowserGuard(page, { captureBaseUrl = null, captureBoundary = null } = {}) {
      const captureOrigin = captureBaseUrl ? validateQaBrowserCaptureUrl(captureBaseUrl) : null;
      if (captureOrigin && !isVerifiedCaptureOrigin(captureBoundary, captureOrigin)) {
        throw new Error("Browser capture origin has no verified disposable container and database boundary.");
      }
      const qaOrigin = new URL(config.appBaseUrl).origin;
      browserPages.add(page);
      page.once("close", () => browserPages.delete(page));
      await page.setBypassServiceWorker(true);
      await page.setRequestInterception(true);
      let customInterception = false;
      const enableInterception = page.setRequestInterception.bind(page);
      page.setRequestInterception = async (enabled) => {
        customInterception = enabled;
        return await enableInterception(true);
      };
      const guardRequest = async (request) => {
        try {
          const url = new URL(request.url());
          const inlineSvgImage = url.protocol === "data:" && request.resourceType() === "image" &&
            /^data:image\/svg\+xml;base64,/i.test(request.url()) && request.redirectChain().length === 0;
          if (inlineSvgImage) {
            if (!customInterception) await request.continue();
            return;
          }
          const redirectCount = request.redirectChain().length;
          const isQaOrigin = url.origin === qaOrigin;
          const isCaptureOrigin = captureOrigin !== null && url.origin === captureOrigin;
          if ((!isQaOrigin && !isCaptureOrigin) || redirectCount > 0) {
            const reason = url.origin !== new URL(config.appBaseUrl).origin
              ? `origin=${url.origin}; protocol=${url.protocol}`
              : `redirects=${redirectCount}`;
            const dataType = url.protocol === "data:"
              ? `; dataType=${url.pathname.split(",", 1)[0].slice(0, 80)}; resource=${request.resourceType()}`
              : "";
            guardErrors.push(`Browser request blocked because it left the attested origin or followed a redirect (${reason}${dataType}).`);
            await request.abort("blockedbyclient");
            return;
          }
          if (isCaptureOrigin && !isQaOrigin) {
            const method = request.method().toUpperCase();
            if (method !== "GET" && method !== "HEAD") {
              guardErrors.push(`Capture-origin browser mutation was rejected (${method} ${url.pathname}).`);
              await request.abort("blockedbyclient");
              return;
            }
            if (!customInterception) await request.continue();
            return;
          }
          const method = request.method().toUpperCase();
          const pathname = `${url.pathname}${url.search}`;
          if (process.env.QA_LOG_GATE_DENIALS === "true" && url.pathname === "/today") {
            console.log(`[qa-isolation] browser request: method=${method} target=${url.pathname} queryLength=${url.search.length}`);
          }
          const issuedAt = Date.now();
          const nonce = randomBytes(24).toString("hex");
          if (!expectedAppProcessNonce) throw new Error("QA application process was not attested.");
          const proof = buildMutationProof({ method, pathname, runId: config.runId, environmentId: config.expectedEnvironmentId,
            instanceId: config.appInstanceId, processNonce: expectedAppProcessNonce, issuedAt, nonce }, config.attestationKey);
          const originalHeaders = request.headers.bind(request);
          const proofHeaders = {
            "x-ascent-qa-run-id": config.runId,
            "x-ascent-qa-environment-id": config.expectedEnvironmentId,
            "x-ascent-qa-app-instance-id": config.appInstanceId,
            "x-ascent-qa-app-process-nonce": expectedAppProcessNonce,
            "x-ascent-qa-issued-at": String(issuedAt),
            "x-ascent-qa-nonce": nonce,
            "x-ascent-qa-client-proof": proof,
            "x-ascent-request-target": pathname,
          };
          request.headers = () => ({ ...originalHeaders(), ...proofHeaders });
          const originalContinue = request.continue.bind(request);
          request.continue = async (overrides = {}) => await originalContinue({
            ...overrides,
            headers: { ...originalHeaders(), ...(overrides.headers ?? {}), ...proofHeaders },
          });
          if (!customInterception) await request.continue();
        } catch (error) {
          guardErrors.push(error instanceof Error ? error.message : "Browser request proof could not be issued.");
          await request.abort("blockedbyclient").catch(() => undefined);
        }
      };
      page.on("request", guardRequest);
    },
    async checkBrowserGuards() {
      if (guardErrors.length) throw new AggregateError(guardErrors.map((message) => new Error(message)), "Browser request guard rejected one or more requests.");
    },
  };

  try {
    if (typeof pool.connect === "function") {
      client = await pool.connect();
      const lock = await client.query("SELECT pg_try_advisory_lock(hashtextextended($1, 741023)) AS locked", [config.expectedEnvironmentId]);
      if (lock.rows?.[0]?.locked !== true) throw new Error("Another QA run already owns this disposable environment.");
      advisoryLockHeld = true;
    }
    const initial = await databaseIdentity();
    expectedIdentity = initial.identity;
    const row = initial.row;
    if (row.marker_username !== config.username || row.username !== config.username || !row.password_hash) throw new Error("QA account is missing from the verified environment.");
    let passwordOk = false;
    try { passwordOk = await verify(String(row.password_hash), config.password); } catch { passwordOk = false; }
    if (!passwordOk) throw new Error("QA account credentials do not match the verified environment.");
    account = { id: String(row.account_id ?? row.owner_user_id), username: row.username, timezone: row.timezone, rollover_hour: row.rollover_hour };
    fixtureOperations = createQaFixtureOperations({
      accountId: account.id,
      runId: config.runId,
      read: (text, values) => scope.query(text, values),
      write: writeFixture,
      assertFocusOwned: (id) => scope.isFocusSessionOwned(id),
    });
    await verifyApp();
    if (interrupted) throw new Error("QA run interrupted before the test body started.");
    const openSessions = await rawQuery(
      "SELECT id FROM focus_sessions WHERE user_id = $1 AND status IN ('running', 'paused') LIMIT 1",
      [account.id],
    );
    if (openSessions.rows?.length) throw new Error("The dedicated QA account has an existing focus session; it was left untouched.");
    result = await callback(scope);
  } catch (error) {
    primaryError = error;
  } finally {
    cleaningUp = true;
    await interruptClose;
    const cleanupErrors = [];
    if (cleanup.length) {
      try { await verifyCurrentIdentity(); }
      catch {
        for (const item of cleanup) cleanupErrors.push(new Error(`${item.label}: skipped because the verified QA environment is unavailable or changed.`));
      }
      if (cleanupErrors.length === 0) {
        for (const item of [...cleanup].reverse()) {
          try {
            await verifyCurrentIdentity();
            await item.fn(scope);
          } catch (error) {
            const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
            const detail = typeof code === "string" && /^[0-9A-Z_]{3,24}$/.test(code)
              ? `failed with diagnostic code ${code}`
              : safeErrorMessage(error, config);
            cleanupErrors.push(new Error(`${item.label}: ${detail || "cleanup failed or the verified environment changed."}`));
          }
        }
      }
    }
    if (advisoryLockHeld && client) {
      try { await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 741023))", [config.expectedEnvironmentId]); }
      catch { cleanupErrors.push(new Error("The QA environment run lock could not be released cleanly.")); }
    }
    try { client?.release(); } catch { cleanupErrors.push(new Error("The QA database connection did not release cleanly.")); }
    try { await pool.end?.(); } catch { cleanupErrors.push(new Error("QA database connection pool did not close cleanly.")); }
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    if (cleanupErrors.length) {
      const unresolved = new AggregateError(cleanupErrors, `Unresolved QA cleanup: ${cleanupErrors.map((e) => e.message).join(" ")}`);
      if (primaryError) primaryError = new AggregateError([primaryError, unresolved], `${primaryError.message}\n${unresolved.message}`);
      else primaryError = unresolved;
    }
  }
  if (primaryError) throw safeError(primaryError, config);
  return result;
}
