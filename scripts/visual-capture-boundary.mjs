import { execFileSync } from "node:child_process";
import { isIP } from "node:net";

const VERIFIED_BOUNDARIES = new WeakSet();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SERVICE = {
  main: { app: "visual-main-app", database: "visual-main-db", network: "visual-main-net", labelRole: "main" },
  pr: { app: "visual-pr-app", database: "visual-pr-db", network: "visual-pr-net", labelRole: "pr" },
};
const QA_APP = { name: "visual-pr-qa-app", port: "3000", labelRole: "qa" };

function reject(reason) {
  throw new Error(`Disposable visual capture boundary rejected: ${reason}.`);
}

function parseContainerUrl(label, value, port) {
  let url;
  try { url = new URL(value); } catch { reject(`${label} is invalid`); }
  if (url.protocol !== "http:" || isIP(url.hostname) !== 4 || url.port !== String(port) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash || value.trim() !== value) reject(`${label} is not an explicit container-IP origin`);
  return url;
}

function parseQaDatabaseUrl(value) {
  let url;
  try { url = new URL(value); } catch { reject("QA_DATABASE_URL is invalid"); }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || isIP(url.hostname) !== 4 || url.port !== "5432" ||
      !url.username || !url.password || url.pathname !== "/ascent" || url.search || url.hash) {
    reject("QA_DATABASE_URL is not an explicit connection to the disposable container network");
  }
  return url;
}

function parseInspect(output, label) {
  let parsed;
  try { parsed = JSON.parse(output); } catch { reject(`${label} inspection is invalid`); }
  if (!Array.isArray(parsed) || parsed.length !== 1 || !parsed[0]) reject(`${label} is missing or ambiguous`);
  return parsed[0];
}

function defaultDocker() {
  const run = (args) => {
    try { return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); }
    catch { reject("Docker could not verify the provisioned containers"); }
  };
  return {
    inspectContainer(name) { return parseInspect(run(["inspect", "--type=container", name]), `container ${name}`); },
    inspectImage(id) { return parseInspect(run(["image", "inspect", id]), "application image"); },
    inspectNetwork(name) { return parseInspect(run(["network", "inspect", name]), `network ${name}`); },
    queryAppMounts(id) {
      const output = run(["exec", id, "cat", "/proc/mounts"]);
      return output.split(/\r?\n/).filter(Boolean).map((line) => {
        const fields = line.trim().split(/\s+/);
        return { destination: fields[1], type: fields[2], options: fields[3] ?? "" };
      });
    },
    queryMarker(id) {
      const query = `SELECT concat_ws('|', m.environment_id::text, m.owner_user_id::text, lower(m.qa_username), m.system_identifier::text, m.database_oid::text, public.qa_system_identifier()::text, (SELECT oid::text FROM pg_catalog.pg_database WHERE datname=current_database()), lower(u.username), (SELECT count(*)::text FROM public.qa_environment_markers)) FROM public.qa_environment_markers m JOIN public.users u ON u.id::text=m.owner_user_id::text AND u.username=m.qa_username WHERE m.singleton=true`;
      const output = run(["exec", id, "psql", "-X", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-U", "visual", "-d", "ascent", "-c", query]).trim();
      const fields = output.split("|");
      if (fields.length !== 9) reject("database QA marker is missing or ambiguous");
      return {
        environmentId: fields[0], ownerUserId: fields[1], markerUsername: fields[2], systemIdentifier: fields[3],
        databaseOid: fields[4], actualSystemIdentifier: fields[5], actualDatabaseOid: fields[6], username: fields[7],
        markerCount: Number(fields[8]),
      };
    },
  };
}

function envMap(container) {
  return new Map((container.Config?.Env ?? []).map((entry) => {
    const index = entry.indexOf("=");
    return index < 0 ? [entry, ""] : [entry.slice(0, index), entry.slice(index + 1)];
  }));
}

function assertRunningContainer(container, name, runId, role, { ephemeralDatabaseStorage = false, ephemeralAppMounts = null } = {}) {
  if (container.Name !== `/${name}` || container.State?.Running !== true) reject(`${name} is not the expected running container`);
  const labels = container.Config?.Labels ?? {};
  if (labels["ascent.qa.run"] !== runId || labels["ascent.qa.role"] !== role) reject(`${name} is not owned by this disposable run`);
  const mounts = container.Mounts ?? [];
  if (ephemeralDatabaseStorage) {
    const dataPath = "/var/lib/postgresql/data";
    if (mounts.length !== 1 || mounts[0]?.Type !== "tmpfs" || mounts[0]?.Destination !== dataPath || mounts[0]?.RW !== true ||
        !container.HostConfig?.Tmpfs?.[dataPath]) reject(`${name} is not using isolated ephemeral PostgreSQL storage`);
  } else if (ephemeralAppMounts) {
    const dataPath = "/data";
    const dataMounts = mounts.filter((mount) => mount?.Destination === dataPath);
    if (dataMounts.length > 1) reject(name + " is not using isolated ephemeral app storage: duplicate /data mounts are present");
    if (dataMounts.length === 1 && (dataMounts[0]?.Type !== "tmpfs" || dataMounts[0]?.RW !== true)) {
      reject(name + " is not using isolated ephemeral app storage: Docker reports a non-tmpfs /data mount");
    }
    if (!container.HostConfig?.Tmpfs?.[dataPath]) reject(name + " is not using isolated ephemeral app storage: Docker tmpfs configuration is missing");
    const runtimeDataMounts = ephemeralAppMounts.filter((mount) => mount?.destination === dataPath);
    if (runtimeDataMounts.length !== 1 || runtimeDataMounts[0]?.type !== "tmpfs") {
      reject(name + " is not using isolated ephemeral app storage: runtime /data mount is missing or not tmpfs");
    }
    const runtimeOptions = new Set((runtimeDataMounts[0].options ?? "").split(","));
    if (!["rw", "noexec", "nosuid", "nodev"].every((option) => runtimeOptions.has(option))) {
      reject(name + " is not using isolated ephemeral app storage: runtime /data tmpfs options are incomplete");
    }
    if (mounts.some((mount) => mount?.Destination !== dataPath && mount?.RW === true)) {
      reject(name + " is not using isolated ephemeral app storage: another writable mount is present");
    }
  } else if (mounts.some((mount) => mount.RW === true)) {
    reject(`${name} has a writable host or named-volume mount`);
  }
}

function assertNetwork(container, network, name) {
  const attached = container.NetworkSettings?.Networks ?? {};
  const keys = Object.keys(attached);
  if (keys.length !== 1 || keys[0] !== name || attached[name]?.NetworkID !== network.Id) reject(`${container.Name} is attached outside its isolated network`);
}

function getContainerIp(container, networkName) {
  const ip = container.NetworkSettings?.Networks?.[networkName]?.IPAddress ?? "";
  if (isIP(ip) !== 4) reject(`${container.Name} has no IPv4 address on ${networkName}`);
  return ip;
}

function assertNoPublishedPorts(container) {
  if (Object.values(container.NetworkSettings?.Ports ?? {}).some((bindings) => Array.isArray(bindings) && bindings.length > 0)) {
    reject(`${container.Name} publishes a port outside its private container network`);
  }
}

function assertDatabaseUrl(value, expectedHost) {
  let url;
  try { url = new URL(value); } catch { reject("application database URL is invalid"); }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.hostname !== expectedHost || (url.port && url.port !== "5432") ||
      url.pathname !== "/ascent" || !url.username || !url.password || url.search || url.hash) reject("application is not bound to its disposable database container");
}

function assertMarker(marker, expectedEnvironmentId, username, role) {
  if (marker.environmentId !== expectedEnvironmentId || marker.markerUsername !== username || marker.username !== username ||
      marker.markerCount !== 1 || !marker.ownerUserId || marker.systemIdentifier !== marker.actualSystemIdentifier ||
      marker.databaseOid !== marker.actualDatabaseOid) reject(`${role} database marker does not match the live cluster and database`);
}

function inspectService(docker, { role, url, revision, environmentId, instanceId, runId, username, qaApp }) {
  const definition = SERVICE[role];
  const origin = parseContainerUrl(`VISUAL_${role.toUpperCase()}_URL`, url, 3000);
  if (!/^[0-9a-f]{40}$/i.test(revision ?? "")) reject(`${role} revision is invalid`);
  if (!UUID.test(environmentId ?? "") || !UUID.test(instanceId ?? "")) reject(`${role} environment identity is missing or malformed`);

  const app = docker.inspectContainer(definition.app);
  const database = docker.inspectContainer(definition.database);
  const network = docker.inspectNetwork(definition.network);
  assertRunningContainer(app, definition.app, runId, `app-${definition.labelRole}`, { ephemeralAppMounts: docker.queryAppMounts(app.Id) });
  assertRunningContainer(database, definition.database, runId, `database-${definition.labelRole}`, { ephemeralDatabaseStorage: true });
  if (network.Name !== definition.network || network.Internal !== true || network.Labels?.["ascent.qa.run"] !== runId ||
      network.Labels?.["ascent.qa.role"] !== `network-${definition.labelRole}`) reject(`${definition.network} is not an internal run-owned network`);
  assertNetwork(app, network, definition.network);
  assertNetwork(database, network, definition.network);
  assertNoPublishedPorts(app);
  assertNoPublishedPorts(database);
  const appIp = getContainerIp(app, definition.network);
  const databaseIp = getContainerIp(database, definition.network);
  if (origin.hostname !== appIp) reject(`${definition.app} URL does not resolve to the verified container address`);
  if ((database.Config?.Image ?? "") !== "postgres:17-alpine" || envMap(database).get("POSTGRES_DB") !== "ascent" ||
      envMap(database).get("POSTGRES_USER") !== "visual") reject(`${definition.database} is not the expected disposable PostgreSQL container`);
  const appEnv = envMap(app);
  if (appEnv.get("NODE_ENV") !== "production" || appEnv.get("VISUAL_CAPTURE_RUN_ID") !== runId ||
      appEnv.get("VISUAL_CAPTURE_ENVIRONMENT_ID") !== environmentId || appEnv.get("VISUAL_CAPTURE_APP_INSTANCE_ID") !== instanceId) {
    reject(`${definition.app} capture configuration does not match the run`);
  }
  assertDatabaseUrl(appEnv.get("DATABASE_URL") ?? "", definition.database);

  const image = docker.inspectImage(app.Image);
  if (image.Id !== app.Image || image.Config?.Labels?.["org.opencontainers.image.revision"] !== revision) reject(`${definition.app} image is not built from the requested revision`);
  const marker = docker.queryMarker(database.Id);
  assertMarker(marker, environmentId, username, role);

  const allowedNames = [definition.app, definition.database];
  if (qaApp && role === "pr") allowedNames.push(QA_APP.name);
  const attached = Object.values(network.Containers ?? {}).map((entry) => entry.Name).sort();
  if (JSON.stringify(attached) !== JSON.stringify(allowedNames.sort())) reject(`${definition.network} contains an unapproved container`);

  return {
    role,
    origin: origin.origin,
    appContainer: definition.app,
    appContainerId: app.Id,
    appImageId: image.Id,
    revision,
    databaseContainer: definition.database,
    databaseContainerId: database.Id,
    network: definition.network,
    networkId: network.Id,
    appIp,
    databaseIp,
    environmentId: marker.environmentId,
    ownerUserId: marker.ownerUserId,
    systemIdentifier: marker.systemIdentifier,
    databaseOid: marker.databaseOid,
  };
}

function inspectQaApp(docker, { url, runId, revision, environmentId, instanceId, username, key, databaseUrl }) {
  const origin = parseContainerUrl("QA_APP_BASE_URL", url, QA_APP.port);
  const qa = docker.inspectContainer(QA_APP.name);
  const database = docker.inspectContainer(SERVICE.pr.database);
  const network = docker.inspectNetwork(SERVICE.pr.network);
  assertRunningContainer(qa, QA_APP.name, runId, "qa");
  assertNetwork(qa, network, SERVICE.pr.network);
  assertNoPublishedPorts(qa);
  const qaIp = getContainerIp(qa, SERVICE.pr.network);
  const databaseIp = getContainerIp(database, SERVICE.pr.network);
  if (origin.hostname !== qaIp) reject("QA_APP_BASE_URL does not resolve to the verified QA app container");
  const env = envMap(qa);
  if (env.get("QA_ISOLATION_ENABLED") !== "true" || env.get("QA_EXPECTED_ENVIRONMENT_ID") !== environmentId ||
      env.get("QA_APP_INSTANCE_ID") !== instanceId || env.get("QA_USERNAME") !== username || env.get("QA_ATTESTATION_KEY") !== key ||
      env.get("NODE_ENV") !== "development") reject("QA app isolation configuration does not match the run");
  assertDatabaseUrl(env.get("DATABASE_URL") ?? "", SERVICE.pr.database);
  const direct = parseQaDatabaseUrl(databaseUrl);
  if (direct.hostname !== databaseIp) reject("QA_DATABASE_URL does not map to the verified PR database container");
  const image = docker.inspectImage(qa.Image);
  if (image.Id !== qa.Image || image.Config?.Labels?.["org.opencontainers.image.revision"] !== revision) reject("QA app image is not built from the PR revision");
  const names = Object.values(network.Containers ?? {}).map((entry) => entry.Name).sort();
  const expected = [SERVICE.pr.app, SERVICE.pr.database, QA_APP.name].sort();
  if (JSON.stringify(names) !== JSON.stringify(expected)) reject("PR network contains an unapproved container");
  return { origin: origin.origin, appContainer: QA_APP.name, appContainerId: qa.Id, appImageId: image.Id };
}

/**
 * Proves that visual origins resolve to the exact production app containers and
 * marked disposable databases provisioned for this run. Loopback and port data
 * are checked as bindings, never treated as isolation evidence on their own.
 */
export function verifyDisposableVisualCaptureBoundary(input, docker = defaultDocker()) {
  const { runId, username, key } = input;
  if (!UUID.test(runId ?? "") || !/^qa-[a-z0-9][a-z0-9-]{1,61}$/i.test(username ?? "") ||
      Buffer.byteLength(key ?? "") < 32) reject("run credentials or identity are incomplete");
  const services = input.services ?? [];
  const roles = services.map((service) => service.role).sort();
  const isCanonicalCapture = Boolean(input.qaApp) && JSON.stringify(roles) === JSON.stringify(["pr"]);
  const isPairedCapture = JSON.stringify(roles) === JSON.stringify(["main", "pr"]);
  if (!isCanonicalCapture && !isPairedCapture) reject("visual app set is invalid for this capture mode");
  const verifiedServices = services.map((service) => inspectService(docker, { ...service, runId, username, qaApp: Boolean(input.qaApp) }));
  if (verifiedServices.length === 2) {
    const [main, pr] = [verifiedServices.find((service) => service.role === "main"), verifiedServices.find((service) => service.role === "pr")];
    if (!main || !pr || main.origin === pr.origin || main.environmentId === pr.environmentId || main.systemIdentifier === pr.systemIdentifier ||
        main.ownerUserId !== pr.ownerUserId) reject("main and PR are not independent equivalent disposable fixtures");
  }
  const qaApp = input.qaApp ? inspectQaApp(docker, { ...input.qaApp, runId, username, key }) : null;
  if (qaApp && !verifiedServices.some((service) => service.role === "pr")) reject("attested QA app has no verified PR database");
  const boundary = Object.freeze({ services: Object.freeze(verifiedServices), qaApp, verifiedAt: new Date().toISOString() });
  VERIFIED_BOUNDARIES.add(boundary);
  return boundary;
}

export function isVerifiedVisualCaptureBoundary(boundary) {
  return Boolean(boundary && VERIFIED_BOUNDARIES.has(boundary));
}

export function isVerifiedCaptureOrigin(boundary, origin, role = null) {
  if (!isVerifiedVisualCaptureBoundary(boundary)) return false;
  return boundary.services.some((service) => service.origin === origin && (!role || service.role === role));
}

export async function installDisposableCaptureBrowserGuard(page, boundary, role) {
  const service = boundary?.services?.find((entry) => entry.role === role);
  if (!isVerifiedVisualCaptureBoundary(boundary) || !service) reject("browser capture has no live disposable container proof");
  const blocked = [];
  await page.setBypassServiceWorker(true);
  await page.setRequestInterception(true);
  page.on("request", async (request) => {
    try {
      const url = new URL(request.url());
      const inlineSvg = url.protocol === "data:" && request.resourceType() === "image" &&
        /^data:image\/svg\+xml;base64,/i.test(request.url()) && request.redirectChain().length === 0;
      if (inlineSvg) { await request.continue(); return; }
      const isCaptureRequest = url.origin === service.origin && request.redirectChain().length === 0;
      const method = request.method().toUpperCase();
      if (!isCaptureRequest || !["GET", "HEAD"].includes(method)) {
        blocked.push(`${method} ${url.protocol}//${url.host}${url.pathname}`);
        await request.abort("blockedbyclient");
        return;
      }
      await request.continue();
    } catch {
      blocked.push("unparseable or failed capture request");
      await request.abort("blockedbyclient").catch(() => undefined);
    }
  });
  return {
    async check() {
      if (blocked.length) throw new Error(`Disposable capture browser blocked ${blocked.length} unsafe request(s): ${blocked.slice(0, 3).join(", ")}.`);
    },
    blocked,
  };
}
