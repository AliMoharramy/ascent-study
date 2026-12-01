import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const runnerPath = fileURLToPath(new URL("./visual-regression.mjs", import.meta.url));
const baselinePath = fileURLToPath(new URL("../tests/visual/", import.meta.url));
const visualNames = /^(night|cream)-(today|map|arena|review|settings)\.png$/;

function writeHarness(directory) {
  const loader = String.raw`const replacements = {
  "pg": "fake-pg.mjs",
  "@node-rs/argon2": "fake-argon2.mjs",
  "puppeteer-core": "fake-puppeteer.mjs",
  "pixelmatch": "fake-pixelmatch.mjs",
};
export async function resolve(specifier, context, nextResolve) {
  const replacement = replacements[specifier];
  if (replacement) return { url: new URL(replacement, import.meta.url).href, shortCircuit: true };
  return await nextResolve(specifier, context);
}
`;
  const preload = String.raw`import fs from "node:fs";
import { createHmac } from "node:crypto";

const environmentId = process.env.QA_EXPECTED_ENVIRONMENT_ID;
const instanceId = process.env.QA_APP_INSTANCE_ID;
const runId = process.env.QA_RUN_ID;
const username = process.env.QA_USERNAME;
const key = process.env.QA_ATTESTATION_KEY;
const processNonce = "e47ea81b-9e04-449e-8d3d-389cfa0b0a82";
const systemIdentifier = "7429186601145227412";
const databaseOid = "16384";
const ownerUserId = "qa-user-001";

function record(event) {
  fs.appendFileSync(process.env.VISUAL_TEST_EVENTS_FILE, JSON.stringify(event) + "\n");
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const method = (init.method ?? "GET").toUpperCase();

  if (url.pathname === "/api/qa/isolation") {
    const headers = new Headers(init.headers);
    const challenge = headers.get("x-ascent-qa-challenge") ?? "";
    const issuedAt = Date.now();
    const payload = {
      environmentId,
      ownerUserId,
      username,
      systemIdentifier,
      databaseOid,
      challenge,
      runId,
      instanceId,
      processNonce,
      issuedAt,
    };
    const canonical = [
      payload.environmentId,
      payload.ownerUserId,
      payload.username,
      payload.systemIdentifier,
      payload.databaseOid,
      payload.challenge,
      payload.runId,
      payload.instanceId,
      payload.processNonce,
      String(payload.issuedAt),
    ].join("\n");
    payload.proof = createHmac("sha256", key).update(canonical).digest("hex");
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  }

  if (url.pathname === "/api/auth/login") {
    const headers = new Headers({ "content-type": "application/json" });
    headers.append("set-cookie", "ascent_session=test-session; Path=/; HttpOnly");
    headers.append("set-cookie", "ascent_csrf=test-csrf; Path=/");
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
  }

  if (url.pathname === "/api/prefs") {
    if (method === "GET") return new Response(JSON.stringify({ theme: "night" }), { status: 200, headers: { "content-type": "application/json" } });
    const theme = JSON.parse(String(init.body ?? "{}")).theme;
    record({ type: "theme", theme });
    return new Response("", { status: 200 });
  }

  if (url.pathname === "/api/auth/logout") {
    record({ type: "logout" });
    return new Response("", { status: 200 });
  }

  return new Response("", { status: 200 });
};
`;
  const fakePg = String.raw`import fs from "node:fs";

const environmentId = process.env.QA_EXPECTED_ENVIRONMENT_ID;
const username = process.env.QA_USERNAME;
const systemIdentifier = "7429186601145227412";
const databaseOid = "16384";
let onboarding = null;

function record(event) {
  fs.appendFileSync(process.env.VISUAL_TEST_EVENTS_FILE, JSON.stringify(event) + "\n");
}

export class Pool {
  constructor() {}
  async query(query) {
    const sql = typeof query === "string" ? query : query?.text ?? "";
    const values = typeof query === "string" ? [] : query?.values ?? [];
    if (sql.includes("qa_environment_markers")) {
      return {
        rows: [{
          environment_id: environmentId,
          owner_user_id: "qa-user-001",
          marker_username: username,
          account_id: "qa-user-001",
          username,
          password_hash: "test-hash",
          system_identifier: systemIdentifier,
          database_oid: databaseOid,
          actual_system_identifier: systemIdentifier,
          actual_database_oid: databaseOid,
          marker_count: 1,
          timezone: "Asia/Tehran",
          rollover_hour: 4,
        }],
        rowCount: 1,
      };
    }
    if (/FROM focus_sessions/i.test(sql)) return { rows: [], rowCount: 0 };
    if (/SELECT json, updated_at/i.test(sql)) {
      return onboarding ? { rows: [onboarding], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (/SELECT key FROM kv/i.test(sql)) {
      const expectedJson = values[2];
      const expectedUpdatedAt = values[3];
      const matches = onboarding && onboarding.json === expectedJson && onboarding.updated_at === expectedUpdatedAt;
      return matches ? { rows: [{ key: "onboarding" }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (/INSERT INTO kv/i.test(sql)) {
      onboarding = { json: values[2], updated_at: values[3] };
      record({ type: "kv-write", sql });
      return { rows: [{ key: values[1] }], rowCount: 1 };
    }
    if (/DELETE FROM kv/i.test(sql)) {
      record({ type: "kv-write", sql });
      if (process.env.VISUAL_TEST_FAIL_ONBOARDING_CLEANUP === "true") {
        throw new Error("simulated cleanup failure");
      }
      onboarding = null;
      return { rows: [{ key: "onboarding" }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  }
  async end() {}
}
`;
  const fakeArgon = String.raw`export async function verify() { return true; }
`;
  const fakePixelmatch = String.raw`export default function pixelmatch(_a, _b, _out, width, height, options = {}) {
  return options.threshold === 0 ? 0 : width * height;
}
`;
  const fakePuppeteer = String.raw`import fs from "node:fs";
import path from "node:path";

class Page {
  on() { return this; }
  once() { return this; }
  async setBypassServiceWorker() {}
  async setRequestInterception() {}
  async setViewport() {}
  async setCookie() {}
  async evaluateOnNewDocument() {}
  async setExtraHTTPHeaders() {}
  async emulateTimezone() {}
  target() { return { async createCDPSession() { return { async send() {} }; } }; }
  metadataReturned = false;
  async evaluate() {
    if (this.metadataReturned) return undefined;
    this.metadataReturned = true;
    return {
      fonts: [],
      locale: "en-US",
      timezone: "Asia/Tehran",
      readiness: { documentReady: true, fontsReady: true, visibleMain: true, visibleImagesReady: true },
    };
  }
  async waitForFunction() {}
  async goto() { return { ok() { return true; } }; }
  async screenshot() {
    return fs.readFileSync(path.join(process.cwd(), "tests", "visual", "night-today.png"));
  }
}

export default {
  async launch() {
    return { async newPage() { return new Page(); }, async version() { return "Chrome/131.0.6778.204"; }, async close() {} };
  },
};
`;
  for (const [name, content] of Object.entries({
    "loader.mjs": loader,
    "preload.mjs": preload,
    "fake-pg.mjs": fakePg,
    "fake-argon2.mjs": fakeArgon,
    "fake-pixelmatch.mjs": fakePixelmatch,
    "fake-puppeteer.mjs": fakePuppeteer,
  })) fs.writeFileSync(path.join(directory, name), content);
}

function runVisualFailure({ failCleanup = false } = {}) {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "visual-regression-cleanup-"));
  const visualDirectory = path.join(temporaryDirectory, "tests", "visual");
  fs.mkdirSync(visualDirectory, { recursive: true });
  for (const name of fs.readdirSync(baselinePath).filter((entry) => visualNames.test(entry))) {
    fs.copyFileSync(path.join(baselinePath, name), path.join(visualDirectory, name));
  }
  const eventsFile = path.join(temporaryDirectory, "events.jsonl");
  fs.writeFileSync(eventsFile, "");
  writeHarness(temporaryDirectory);

  const environment = {
    ...process.env,
    NODE_OPTIONS: "",
    QA_APP_BASE_URL: "http://127.0.0.1:3198",
    QA_DATABASE_URL: "postgresql://qa:unused@127.0.0.1:55432/ascent_qa",
    QA_USERNAME: "qa-agentic-ascent",
    QA_PASSWORD: "only-for-this-disposable-qa-account",
    QA_RUN_ID: "25de9d5e-704c-46aa-b4fc-60f5351016e2",
    QA_EXPECTED_ENVIRONMENT_ID: "7a4d1977-5aef-4f6a-90bb-8ad06b59d1a2",
    QA_APP_INSTANCE_ID: "361d0a8b-94f5-43bd-8d04-77a43a9b4bce",
    QA_ATTESTATION_KEY: "qa-isolation-key-with-at-least-32-bytes",
    VISUAL_TEST_EVENTS_FILE: eventsFile,
    VISUAL_TEST_FAIL_ONBOARDING_CLEANUP: String(failCleanup),
  };
  const result = spawnSync(process.execPath, [
    "--no-warnings",
    "--import",
    pathToFileURL(path.join(temporaryDirectory, "preload.mjs")).href,
    "--experimental-loader",
    pathToFileURL(path.join(temporaryDirectory, "loader.mjs")).href,
    runnerPath,
  ], { cwd: temporaryDirectory, env: environment, encoding: "utf8" });

  const events = fs.readFileSync(eventsFile, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  return { result, events, temporaryDirectory };
}

describe("visual regression cleanup", () => {
  it("runs onboarding, theme, and authentication cleanup before the failed comparison command exits nonzero", () => {
    const { result, events, temporaryDirectory } = runVisualFailure();
    try {
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      expect(result.stderr + result.stdout).toContain("10 visual regression failure(s)");
      expect(events.filter((event) => event.type === "theme").map((event) => event.theme)).toEqual(["night", "cream", "night"]);
      expect(events.filter((event) => event.type === "kv-write").length).toBeGreaterThanOrEqual(2);
      expect(events.some((event) => event.type === "logout")).toBe(true);
      expect(result.stderr + result.stdout).not.toContain("qa-isolation-key-with-at-least-32-bytes");
      expect(result.stderr + result.stdout).not.toContain("only-for-this-disposable-qa-account");
    } finally {
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("reports cleanup failures alongside the comparison failure and still exits nonzero", () => {
    const { result, events, temporaryDirectory } = runVisualFailure({ failCleanup: true });
    try {
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      expect(result.stderr + result.stdout).toContain("10 visual regression failure(s)");
      expect(result.stderr + result.stdout).toContain("simulated cleanup failure");
      expect(events.some((event) => event.type === "logout")).toBe(true);
    } finally {
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });
});
