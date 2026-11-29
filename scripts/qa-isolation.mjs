import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { verify } from "@node-rs/argon2";
import { Pool } from "pg";

const REQUIRED_ENV = [
  "QA_APP_BASE_URL",
  "QA_DATABASE_URL",
  "QA_USERNAME",
  "QA_PASSWORD",
  "QA_RUN_ID",
  "QA_EXPECTED_ENVIRONMENT_ID",
  "QA_ATTESTATION_KEY",
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOOPBACKS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MUTATION = /\b(?:INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|COMMENT|VACUUM|REFRESH|CALL|DO)\b/i;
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

function validateAppUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw configError("QA_APP_BASE_URL"); }
  if (!LOOPBACKS.has(url.hostname.toLowerCase()) || !["http:", "https:"].includes(url.protocol) || !url.port ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash || value.trim() !== value) {
    throw configError("QA_APP_BASE_URL");
  }
  return url.origin;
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
  if (!UUID.test(runId)) throw configError("QA_RUN_ID");
  if (!UUID.test(expectedEnvironmentId)) throw configError("QA_EXPECTED_ENVIRONMENT_ID");
  const attestationKey = required(env, "QA_ATTESTATION_KEY");
  if (Buffer.byteLength(attestationKey) < 32) throw configError("QA_ATTESTATION_KEY (minimum 32 bytes)");
  return { appBaseUrl, databaseUrl, username, password: required(env, "QA_PASSWORD"), runId, expectedEnvironmentId, attestationKey };
}

function hmac(message, key) {
  return createHmac("sha256", key).update(message).digest("hex");
}

function safeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

function canonicalAttestation(payload) {
  return [payload.environmentId, payload.ownerUserId, payload.username, payload.systemIdentifier, payload.databaseOid, payload.challenge, payload.runId, String(payload.issuedAt)].join("\n");
}

export function buildProbeProof({ challenge, runId, environmentId }, key) {
  return hmac(["probe", challenge, runId, environmentId].join("\n"), key);
}

export function buildAttestationProof(payload, key) {
  return hmac(canonicalAttestation(payload), key);
}

export function buildMutationProof({ method, pathname, runId, environmentId, issuedAt, nonce }, key) {
  return hmac(["mutation", method.toUpperCase(), pathname, runId, environmentId, String(issuedAt), nonce].join("\n"), key);
}

export function verifyMutationProof({ method, pathname, runId, environmentId, issuedAt, nonce, proof }, key, now = Date.now()) {
  if (typeof pathname !== "string" || !pathname.startsWith("/") || pathname.startsWith("//")) return false;
  if (!UUID.test(runId ?? "") || !UUID.test(environmentId ?? "") || !Number.isSafeInteger(Number(issuedAt)) ||
      Math.abs(now - Number(issuedAt)) > MAX_ATTESTATION_AGE_MS || !/^[0-9a-f]{48}$/i.test(nonce ?? "")) return false;
  return safeEqualHex(proof, buildMutationProof({ method, pathname, runId, environmentId, issuedAt, nonce }, key));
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

function isSqlMutation(sql) {
  return MUTATION.test(String(sql).replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " "));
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
  if (error instanceof AggregateError) return new AggregateError([...error.errors].map((inner) => safeError(inner, config)), message);
  return new Error(message);
}

export async function ensureTemporaryOnboarding(qaRun) {
  const result = await qaRun.query("SELECT json, updated_at FROM kv WHERE user_id = $1 AND key = $2", [qaRun.account.id, "onboarding"]);
  const before = result.rows[0] ?? null;
  let value = { done: null, runs: 0 };
  try {
    const parsed = before ? JSON.parse(before.json) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) value = parsed;
  } catch {
    // Match the application's fallback for malformed profile JSON, then restore the raw original row.
  }
  if (value.done) return false;

  qaRun.registerCleanup("restore temporary QA onboarding profile", async (context) => {
    if (before) {
      await context.query("UPDATE kv SET json = $3, updated_at = $4 WHERE user_id = $1 AND key = $2", [
        qaRun.account.id, "onboarding", before.json, before.updated_at,
      ]);
    } else {
      await context.query("DELETE FROM kv WHERE user_id = $1 AND key = $2", [qaRun.account.id, "onboarding"]);
    }
  });
  await qaRun.query("INSERT INTO kv (user_id, key, json, updated_at) VALUES ($1, $2, $3, now()) ON CONFLICT (user_id, key) DO UPDATE SET json = EXCLUDED.json, updated_at = EXCLUDED.updated_at", [
    qaRun.account.id, "onboarding", JSON.stringify({ ...value, done: new Date().toISOString().slice(0, 10) }),
  ]);
  return true;
}

function assertRunOwnedSql(sql, values, accountId, trackedIds) {
  const normalized = String(sql).replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
  const bound = Array.isArray(values) ? values.flat(Infinity).map(String) : [];
  const scopedTable = /\buser_id\b|\busers\b/i.test(normalized);
  const scopedValue = bound.includes(String(accountId)) || [...trackedIds].some((id) => bound.includes(String(id)));
  if (!scopedTable || !scopedValue) throw new Error("QA SQL mutation lacks an explicit account or run-owned record scope.");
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
      "x-ascent-qa-client-proof": buildProbeProof({ challenge, runId: config.runId, environmentId: config.expectedEnvironmentId }, config.attestationKey),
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
    if (payload.challenge !== challenge || payload.runId !== config.runId || payload.issuedAt == null ||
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

  const scope = {
    config: { appBaseUrl: config.appBaseUrl, username: config.username, runId: config.runId, expectedEnvironmentId: config.expectedEnvironmentId },
    get account() { return account; },
    ownedFocusSessionIds,
    ownedEventIds,
    ownedRecordIds,
    query: async (sql, values) => {
      if (isSqlMutation(sql)) {
        assertRunOwnedSql(sql, values, account?.id, [...ownedFocusSessionIds, ...ownedEventIds, ...ownedRecordIds]);
        await assertCurrent();
      }
      return rawQuery(sql, values);
    },
    registerCleanup(label, fn) {
      if (typeof label !== "string" || !label.trim() || typeof fn !== "function") throw new TypeError("Cleanup requires a label and callback.");
      cleanup.push({ label: label.trim(), fn });
    },
    trackFocusSession(id) { if (typeof id === "string" && id) ownedFocusSessionIds.add(id); },
    trackEvent(id) { if (typeof id === "string" && id) ownedEventIds.add(id); },
    trackRecord(id) { if (typeof id === "string" && id) ownedRecordIds.add(id); },
    assertCurrent,
    async mutationHeaders(method, pathname) {
      await assertCurrent();
      const issuedAt = Date.now();
      const nonce = randomBytes(24).toString("hex");
      const proof = buildMutationProof({ method, pathname, runId: config.runId, environmentId: config.expectedEnvironmentId, issuedAt, nonce }, config.attestationKey);
      return {
        "x-ascent-qa-run-id": config.runId,
        "x-ascent-qa-environment-id": config.expectedEnvironmentId,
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
      if (method !== "GET" && method !== "HEAD") {
        for (const [key, value] of Object.entries(await scope.mutationHeaders(method, url.pathname))) headers.set(key, value);
      }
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
    async installBrowserGuard(page) {
      browserPages.add(page);
      page.once("close", () => browserPages.delete(page));
      await page.exposeFunction("__ascentQaTrackRecord", (id) => {
        if (typeof id === "string" && id) ownedRecordIds.add(id);
      });
      await page.exposeFunction("__ascentQaMutationProof", async (method, pathname, origin) => {
        try {
          if (origin !== config.appBaseUrl) throw new Error("External browser mutation blocked.");
          return await scope.mutationHeaders(method, pathname);
        } catch (error) {
          guardErrors.push(error instanceof Error ? error.message : "Browser mutation blocked.");
          throw new Error("QA browser mutation proof could not be issued.");
        }
      });
      await page.evaluateOnNewDocument(() => {
        const nativeFetch = window.fetch.bind(window);
        window.fetch = async (input, init = {}) => {
          const target = typeof input === "string" || input instanceof URL ? String(input) : input.url;
          const url = new URL(target, window.location.href);
          const method = String(init.method ?? (!(typeof input === "string" || input instanceof URL) ? input.method : "GET")).toUpperCase();
          if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
            const proof = await window.__ascentQaMutationProof(method, url.pathname, url.origin);
            const headers = new Headers(!(typeof input === "string" || input instanceof URL) ? input.headers : undefined);
            new Headers(init.headers).forEach((value, name) => headers.set(name, value));
            for (const [name, value] of Object.entries(proof)) headers.set(name, value);
            init = { ...init, headers };
          }
          return nativeFetch(input, init);
        };
      });
      page.on("response", async (response) => {
        try {
          const url = new URL(response.url());
          const method = response.request().method().toUpperCase();
          if (url.origin !== config.appBaseUrl || ["GET", "HEAD"].includes(method)) return;
          const payload = await response.json();
          if (url.pathname === "/api/focus" && method === "POST") {
            const id = payload?.session?.id;
            if (typeof id === "string" && id) ownedFocusSessionIds.add(id);
          }
          const createdId = url.pathname === "/api/study-logs" && method === "POST" ? payload?.log?.id : null;
          if (typeof createdId === "string" && createdId) ownedRecordIds.add(createdId);
        } catch { /* Non-JSON and failed responses do not create a tracked focus record. */ }
      });
    },
    async checkBrowserGuards() {
      if (guardErrors.length) throw new AggregateError(guardErrors.map((message) => new Error(message)), "Browser mutation guard rejected one or more requests.");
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
