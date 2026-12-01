import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  installDisposableCaptureBrowserGuard,
  isVerifiedCaptureOrigin,
  isVerifiedVisualCaptureBoundary,
  verifyDisposableVisualCaptureBoundary,
} from "./visual-capture-boundary.mjs";
import { scopeQaSessionCookiesToVerifiedCaptureOrigin } from "./qa-isolation.mjs";

const RUN_ID = "25de9d5e-704c-46aa-b4fc-60f5351016e2";
const MAIN_ENV = "7a4d1977-5aef-4f6a-90bb-8ad06b59d1a2";
const PR_ENV = "8b5e2088-6b0f-40c0-91cc-9ae17c4ad2b3";
const MAIN_INSTANCE = "361d0a8b-94f5-43bd-8d04-77a43a9b4bce";
const PR_INSTANCE = "472e1c9a-3ca4-46db-9d4f-88a697bbcd10";
const QA_INSTANCE = "583f2dab-4db5-47ec-8e50-99b7a8ccde21";
const KEY = "qa-capture-test-key-with-at-least-32-bytes";
const USERNAME = "qa-visual";
const BASE_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);

function container(name, role, runId, networkName, networkId, env, ip, storageMountType = "tmpfs") {
  const isDatabase = role.startsWith("database");
  const isRuntimeApp = role === "app-main" || role === "app-pr";
  const storagePath = isDatabase ? "/var/lib/postgresql/data" : isRuntimeApp ? "/data" : null;
  const id = `id-${name}`;
  return {
    Id: id,
    Name: `/${name}`,
    Image: `image-${name}`,
    State: { Running: true },
    Config: { Labels: { "ascent.qa.run": runId, "ascent.qa.role": role }, Env: env, Image: role.startsWith("database") ? "postgres:17-alpine" : "app:test" },
    Mounts: storagePath && storageMountType !== "tmpfs" ? [{ Type: storageMountType, Destination: storagePath, RW: true }] : [],
    HostConfig: storagePath && storageMountType === "tmpfs" ? {
      Tmpfs: { [storagePath]: isDatabase ? "rw,noexec,nosuid,nodev,size=1073741824" : "rw,noexec,nosuid,nodev,size=16777216" },
    } : {},
    NetworkSettings: { Networks: { [networkName]: { NetworkID: networkId, IPAddress: ip } }, Ports: {} },
  };
}

function mockDocker({ mainIp = "172.24.0.2", prIp = "172.25.0.2", mainMarker = {}, prMarker = {}, prNetworkInternal = true, prDatabaseMountType = "tmpfs", mainAppMountType = "tmpfs", prAppMountType = "tmpfs", mainAppRuntimeMountType = null, prAppRuntimeMountType = null, mainDatabaseRuntimeMountType = null, prDatabaseRuntimeMountType = null } = {}) {
  const names = ["visual-main-app", "visual-main-db", "visual-pr-app", "visual-pr-db", "visual-pr-qa-app"];
  const byName = new Map();
  const common = (environmentId, instanceId) => [
    `VISUAL_CAPTURE_RUN_ID=${RUN_ID}`,
    `VISUAL_CAPTURE_ENVIRONMENT_ID=${environmentId}`,
    `VISUAL_CAPTURE_APP_INSTANCE_ID=${instanceId}`,
  ];
  byName.set("visual-main-app", container("visual-main-app", "app-main", RUN_ID, "visual-main-net", "net-main", [
    "NODE_ENV=production", "DATABASE_URL=postgresql://visual:visual-only-not-prod@visual-main-db/ascent", ...common(MAIN_ENV, MAIN_INSTANCE),
  ], mainIp, mainAppMountType));
  byName.set("visual-main-db", container("visual-main-db", "database-main", RUN_ID, "visual-main-net", "net-main", ["POSTGRES_DB=ascent", "POSTGRES_USER=visual"], "172.24.0.3"));
  byName.set("visual-pr-app", container("visual-pr-app", "app-pr", RUN_ID, "visual-pr-net", "net-pr", [
    "NODE_ENV=production", "DATABASE_URL=postgresql://visual:visual-only-not-prod@visual-pr-db/ascent", ...common(PR_ENV, PR_INSTANCE),
  ], prIp, prAppMountType));
  byName.set("visual-pr-db", container("visual-pr-db", "database-pr", RUN_ID, "visual-pr-net", "net-pr", ["POSTGRES_DB=ascent", "POSTGRES_USER=visual"], "172.25.0.3", prDatabaseMountType));
  byName.set("visual-pr-qa-app", container("visual-pr-qa-app", "qa", RUN_ID, "visual-pr-net", "net-pr", [
    "NODE_ENV=development", "DATABASE_URL=postgresql://visual:visual-only-not-prod@visual-pr-db/ascent", "QA_ISOLATION_ENABLED=true",
    `QA_EXPECTED_ENVIRONMENT_ID=${PR_ENV}`, `QA_APP_INSTANCE_ID=${QA_INSTANCE}`, `QA_USERNAME=${USERNAME}`, `QA_ATTESTATION_KEY=${KEY}`,
  ], "172.25.0.4"));

  const entries = (containerNames) => Object.fromEntries(containerNames.map((name) => [byName.get(name).Id, { Name: name }]));
  const networks = new Map([
    ["visual-main-net", { Id: "net-main", Name: "visual-main-net", Internal: true, Labels: { "ascent.qa.run": RUN_ID, "ascent.qa.role": "network-main" }, Containers: entries(["visual-main-app", "visual-main-db"]) }],
    ["visual-pr-net", { Id: "net-pr", Name: "visual-pr-net", Internal: prNetworkInternal, Labels: { "ascent.qa.run": RUN_ID, "ascent.qa.role": "network-pr" }, Containers: entries(["visual-pr-app", "visual-pr-db", "visual-pr-qa-app"]) }],
  ]);
  const markers = {
    "id-visual-main-db": { environmentId: MAIN_ENV, ownerUserId: "same-owner", markerUsername: USERNAME, systemIdentifier: "1111", databaseOid: "16384", actualSystemIdentifier: "1111", actualDatabaseOid: "16384", username: USERNAME, markerCount: 1, ...mainMarker },
    "id-visual-pr-db": { environmentId: PR_ENV, ownerUserId: "same-owner", markerUsername: USERNAME, systemIdentifier: "2222", databaseOid: "16384", actualSystemIdentifier: "2222", actualDatabaseOid: "16384", username: USERNAME, markerCount: 1, ...prMarker },
  };
  return {
    inspectContainer(name) { if (!byName.has(name)) throw new Error("missing container"); return byName.get(name); },
    inspectImage(id) {
      const source = names.find((name) => byName.get(name).Image === id);
      if (!source) throw new Error("missing image");
      const revision = source.startsWith("visual-main") ? BASE_SHA : HEAD_SHA;
      return { Id: id, Config: { Labels: { "org.opencontainers.image.revision": revision } } };
    },
    inspectNetwork(name) { if (!networks.has(name)) throw new Error("missing network"); return networks.get(name); },
    queryMounts(id) {
      const entry = [...byName.entries()].find(([, candidate]) => candidate.Id === id);
      if (!entry) throw new Error("missing container");
      const [name, item] = entry;
      const isDatabase = name.endsWith("-db");
      const destination = isDatabase ? "/var/lib/postgresql/data" : "/data";
      const override = name === "visual-main-app" ? mainAppRuntimeMountType : name === "visual-pr-app" ? prAppRuntimeMountType :
        name === "visual-main-db" ? mainDatabaseRuntimeMountType : prDatabaseRuntimeMountType;
      const type = override ?? (item.HostConfig?.Tmpfs?.[destination] ? "tmpfs" : item.Mounts?.find((mount) => mount.Destination === destination)?.Type);
      const options = isDatabase ? "rw,noexec,nosuid,nodev,relatime,size=1048576k" : "rw,noexec,nosuid,nodev,relatime,size=16384k";
      return type ? [{ destination, type, options: type === "tmpfs" ? options : "rw,relatime" }] : [];
    },
    queryMarker(id) { return markers[id]; },
  };
}

function validInput() {
  return {
    runId: RUN_ID,
    username: USERNAME,
    key: KEY,
    services: [
      { role: "main", url: "http://172.24.0.2:3000", revision: BASE_SHA, environmentId: MAIN_ENV, instanceId: MAIN_INSTANCE },
      { role: "pr", url: "http://172.25.0.2:3000", revision: HEAD_SHA, environmentId: PR_ENV, instanceId: PR_INSTANCE },
    ],
    qaApp: {
      url: "http://172.25.0.4:3000",
      revision: HEAD_SHA,
      environmentId: PR_ENV,
      instanceId: QA_INSTANCE,
      databaseUrl: "postgresql://visual:disposable@172.25.0.3:5432/ascent",
    },
  };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

async function close(server) {
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
}

function testPage() {
  const handlers = new Map();
  return {
    async setBypassServiceWorker() {},
    async setRequestInterception() {},
    on(event, handler) { handlers.set(event, handler); },
    async dispatch(request) { await handlers.get("request")(request); },
  };
}

function browserRequest(url, method, redirects = [], onContinue = async () => {}) {
  const state = { continued: false, abortReason: null };
  return {
    url: () => url,
    method: () => method,
    resourceType: () => "document",
    redirectChain: () => redirects,
    async continue() { state.continued = true; await onContinue(url, method); },
    async abort(reason) { state.abortReason = reason; },
    state,
  };
}

describe("disposable visual capture boundary", () => {
  it("verifies app revisions, container bindings, internal networks, and live database markers", () => {
    const boundary = verifyDisposableVisualCaptureBoundary(validInput(), mockDocker());
    expect(isVerifiedVisualCaptureBoundary(boundary)).toBe(true);
    expect(isVerifiedCaptureOrigin(boundary, "http://172.24.0.2:3000", "main")).toBe(true);
    expect(isVerifiedCaptureOrigin(boundary, "http://172.25.0.2:3000", "pr")).toBe(true);
    expect(boundary.services.map((service) => service.ownerUserId)).toEqual(["same-owner", "same-owner"]);
  });

  it("scopes the QA session to the verified PR capture origin without changing the session identity", () => {
    const boundary = verifyDisposableVisualCaptureBoundary(validInput(), mockDocker());
    const sessionCookies = [
      { name: "ascent_session", value: "same-session-id", url: "http://172.25.0.4:3000" },
      { name: "ascent_csrf", value: "same-csrf-id", url: "http://172.25.0.4:3000" },
    ];
    const captureCookies = scopeQaSessionCookiesToVerifiedCaptureOrigin(sessionCookies, "http://172.25.0.2:3000", boundary);
    expect(captureCookies.map((cookie) => [cookie.name, cookie.value, cookie.url])).toEqual([
      ["ascent_session", "same-session-id", "http://172.25.0.2:3000"],
      ["ascent_csrf", "same-csrf-id", "http://172.25.0.2:3000"],
    ]);
    expect(sessionCookies.every((cookie) => cookie.url === "http://172.25.0.4:3000")).toBe(true);
    expect(() => scopeQaSessionCookiesToVerifiedCaptureOrigin(sessionCookies, "http://172.24.0.2:3000", boundary)).toThrow(/unverified PR capture origin/);
  });

  it("rejects a loopback capture URL that does not match the provisioned container IP", () => {
    const input = validInput();
    input.services[1].url = "http://127.0.0.1:3000";
    expect(() => verifyDisposableVisualCaptureBoundary(input, mockDocker())).toThrow(/URL does not resolve to the verified container address/);
  });

  it("rejects published capture ports outside the private Docker network", () => {
    const docker = mockDocker();
    docker.inspectContainer("visual-pr-app").NetworkSettings.Ports["3000/tcp"] = [{ HostIp: "127.0.0.1", HostPort: "3102" }];
    expect(() => verifyDisposableVisualCaptureBoundary(validInput(), docker)).toThrow(/publishes a port outside its private container network/);
  });

  it.each([
    ["main", mockDocker({ mainAppMountType: "volume" })],
    ["PR", mockDocker({ prAppMountType: "volume" })],
  ])("rejects persistent writable %s app storage", (_role, docker) => {
    expect(() => verifyDisposableVisualCaptureBoundary(validInput(), docker)).toThrow(/non-tmpfs mount at \/data/);
  });

  it("rejects runtime app storage that is not actually a tmpfs mount", () => {
    expect(() => verifyDisposableVisualCaptureBoundary(validInput(), mockDocker({ prAppRuntimeMountType: "volume" }))).toThrow(/runtime mount at \/data is missing or not tmpfs/);
  });

  it("rejects database storage that is not actually a tmpfs mount", () => {
    expect(() => verifyDisposableVisualCaptureBoundary(validInput(), mockDocker({ prDatabaseRuntimeMountType: "volume" }))).toThrow(/runtime mount at \/var\/lib\/postgresql\/data is missing or not tmpfs/);
  });

  it.each([
    ["missing marker", mockDocker({ prMarker: { markerCount: 0 } })],
    ["wrong live cluster", mockDocker({ mainMarker: { actualSystemIdentifier: "different" } })],
    ["non-internal network", mockDocker({ prNetworkInternal: false })],
    ["persistent PostgreSQL volume", mockDocker({ prDatabaseMountType: "volume" })],
  ])("fails closed for %s", (_label, docker) => {
    expect(() => verifyDisposableVisualCaptureBoundary(validInput(), docker)).toThrow(/Disposable visual capture boundary rejected/);
  });

  it("fails closed for missing or mismatched environment evidence", () => {
    const missingIdentity = validInput();
    missingIdentity.services[1].instanceId = "";
    expect(() => verifyDisposableVisualCaptureBoundary(missingIdentity, mockDocker())).toThrow(/environment identity is missing or malformed/);

    const mismatchedIdentity = validInput();
    mismatchedIdentity.services[1].environmentId = MAIN_ENV;
    expect(() => verifyDisposableVisualCaptureBoundary(mismatchedIdentity, mockDocker())).toThrow(/capture configuration does not match the run/);
  });

  it("keeps capture credentials out of production-mode app containers", () => {
    const boundary = verifyDisposableVisualCaptureBoundary(validInput(), mockDocker());
    for (const service of boundary.services) {
      const containerInfo = service.role === "main" ? "visual-main-app" : "visual-pr-app";
      const app = mockDocker().inspectContainer(containerInfo);
      expect(app.Config.Env).not.toContain(`QA_ATTESTATION_KEY=${KEY}`);
      expect(app.Config.Env).not.toContain(`QA_USERNAME=${USERNAME}`);
    }
  });

  it("blocks capture-origin mutations before a side-effecting service sees them", async () => {
    let requestCount = 0;
    const sideEffectDir = fs.mkdtempSync(path.join(os.tmpdir(), "visual-capture-effects-"));
    const persistedEffects = path.join(sideEffectDir, "requests.log");
    const record = (url, method) => {
      requestCount += 1;
      fs.appendFileSync(persistedEffects, method + " " + new URL(url).pathname + "\n");
    };
    try {
      const boundary = verifyDisposableVisualCaptureBoundary(validInput(), mockDocker());
      const page = testPage();
      const guard = await installDisposableCaptureBrowserGuard(page, boundary, "pr");
      const origin = boundary.services.find((service) => service.role === "pr").origin;
      const mutation = browserRequest(`${origin}/api/prefs`, "PATCH", [], record);
      await page.dispatch(mutation);
      expect(mutation.state).toMatchObject({ continued: false, abortReason: "blockedbyclient" });
      expect(requestCount).toBe(0);
      expect(fs.existsSync(persistedEffects)).toBe(false);
      await expect(guard.check()).rejects.toThrow(/unsafe request/);

      const sideEffectingGet = browserRequest(`${origin}/arena`, "GET", [], record);
      await page.dispatch(sideEffectingGet);
      expect(sideEffectingGet.state.continued).toBe(true);
      expect(requestCount).toBe(1);
      expect(fs.readFileSync(persistedEffects, "utf8")).toBe("GET /arena\n");

      const redirected = browserRequest(`${origin}/today`, "GET", [{ url: "http://172.24.0.2:3000/today" }], record);
      await page.dispatch(redirected);
      expect(redirected.state.abortReason).toBe("blockedbyclient");
      expect(requestCount).toBe(1);
      expect(fs.readFileSync(persistedEffects, "utf8")).toBe("GET /arena\n");
      await expect(guard.check()).rejects.toThrow(/unsafe request/);
    } finally {
      fs.rmSync(sideEffectDir, { recursive: true, force: true });
    }
  });

  it("rejects unsupported direct paired-runner execution before localhost receives credentials or mutations", async () => {
    const requests = { main: 0, pr: 0 };
    const sideEffectDir = fs.mkdtempSync(path.join(os.tmpdir(), "visual-paired-effects-"));
    const persistedEffects = path.join(sideEffectDir, "requests.log");
    const record = (role) => (request, response) => {
      requests[role] += 1;
      fs.appendFileSync(persistedEffects, role + " " + request.method + " " + request.url + "\n");
      response.writeHead(200).end();
    };
    const mainServer = http.createServer(record("main"));
    const prServer = http.createServer(record("pr"));
    const mainPort = await listen(mainServer);
    const prPort = await listen(prServer);
    const evidenceDir = path.join(os.tmpdir(), `visual-capture-negative-${randomUUID()}`);
    const runner = fileURLToPath(new URL("./visual-revision-evidence.mjs", import.meta.url));
    try {
      const env = {
        ...process.env,
        VISUAL_MAIN_URL: `http://127.0.0.1:${mainPort}`,
        VISUAL_PR_URL: `http://127.0.0.1:${prPort}`,
        VISUAL_BASE_SHA: "0".repeat(40),
        VISUAL_HEAD_SHA: "1".repeat(40),
        VISUAL_FIXED_NOW: "2026-12-01T06:00:00.000Z",
        VISUAL_EVIDENCE_DIR: evidenceDir,
        VISUAL_ACCOUNT_USERNAME: USERNAME,
        VISUAL_ACCOUNT_PASSWORD: "synthetic-only-password",
        VISUAL_MAIN_ENVIRONMENT_ID: MAIN_ENV,
        VISUAL_PR_ENVIRONMENT_ID: PR_ENV,
        VISUAL_MAIN_APP_INSTANCE_ID: MAIN_INSTANCE,
        VISUAL_PR_APP_INSTANCE_ID: PR_INSTANCE,
        QA_APP_BASE_URL: "http://127.0.0.1:3103",
        QA_DATABASE_URL: "postgresql://visual:disposable@127.0.0.1:55437/ascent",
        QA_USERNAME: USERNAME,
        QA_PASSWORD: "synthetic-only-password",
        QA_RUN_ID: randomUUID(),
        QA_EXPECTED_ENVIRONMENT_ID: PR_ENV,
        QA_APP_INSTANCE_ID: QA_INSTANCE,
        QA_ATTESTATION_KEY: KEY,
        CHROME_PATH: "pinned-browser-is-checked-after-container-preflight",
      };
      const result = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [runner], { cwd: process.cwd(), env });
        let output = "";
        child.stdout.on("data", (part) => { output += part; });
        child.stderr.on("data", (part) => { output += part; });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, output }));
      });
      expect(result.code).not.toBe(0);
      expect(result.output).toMatch(/Disposable visual capture boundary rejected/);
      expect(requests).toEqual({ main: 0, pr: 0 });
      expect(fs.existsSync(persistedEffects)).toBe(false);
    } finally {
      await close(mainServer);
      await close(prServer);
      fs.rmSync(evidenceDir, { recursive: true, force: true });
      fs.rmSync(sideEffectDir, { recursive: true, force: true });
    }
  });
});
