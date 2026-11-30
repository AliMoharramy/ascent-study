import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import puppeteer from "puppeteer-core";
import { buildMutationProof, ensureTemporaryOnboarding, parseQaArgs, withQaRun } from "./qa-isolation.mjs";

const invocation = parseQaArgs();
const config = invocation.config;
const requests = [];
let loseNextFocusStartResponse = false;
const fetchImpl = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
  requests.push({ method: (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase(), url, runId: headers.get("x-ascent-qa-run-id") });
  const response = await fetch(input, init);
  const body = typeof init.body === "string" ? init.body : "";
  if (loseNextFocusStartResponse && url.pathname === "/api/focus" && headers.get("x-ascent-qa-run-id") === config.runId && JSON.parse(body || "{}").action === "start") {
    loseNextFocusStartResponse = false;
    await response.clone().text();
    throw new TypeError("Simulated response loss after the focus start committed.");
  }
  return response;
};

function proofHeaders({ method, pathname, runId, processNonce }) {
  const issuedAt = Date.now();
  const nonce = randomBytes(24).toString("hex");
  return {
    "x-ascent-qa-run-id": runId,
    "x-ascent-qa-environment-id": config.expectedEnvironmentId,
    "x-ascent-qa-app-instance-id": config.appInstanceId,
    "x-ascent-qa-app-process-nonce": processNonce,
    "x-ascent-qa-issued-at": String(issuedAt),
    "x-ascent-qa-nonce": nonce,
    "x-ascent-qa-client-proof": buildMutationProof({
      method,
      pathname,
      runId,
      environmentId: config.expectedEnvironmentId,
      instanceId: config.appInstanceId,
      processNonce,
      issuedAt,
      nonce,
    }, config.attestationKey),
  };
}

async function persistedState(run) {
  const result = await run.query(`
    SELECT
      (SELECT count(*)::int FROM public.config_versions WHERE user_id = $1) AS config_count,
      (SELECT count(*)::int FROM public.quests WHERE user_id = $1) AS quest_count,
      (SELECT count(*)::int FROM public.day_closes WHERE user_id = $1) AS day_close_count,
      (SELECT count(*)::int FROM public.events WHERE user_id = $1) AS event_count,
      (SELECT rollover_hour FROM public.users WHERE id = $1) AS rollover_hour
  `, [run.account.id]);
  return result.rows[0];
}

async function verifyBrowserTransport(run, cookies) {
  const sinkRequests = [];
  const sink = http.createServer((req, res) => {
    sinkRequests.push({ method: req.method, url: req.url });
    res.writeHead(200, { "content-type": "text/plain" }).end("blocked test sink");
  });
  await new Promise((resolve, reject) => {
    sink.once("error", reject);
    sink.listen(0, "127.0.0.1", resolve);
  });
  const sinkAddress = sink.address();
  const sinkOrigin = `http://127.0.0.1:${sinkAddress.port}`;
  const candidates = [
    process.env.CHROME_PATH,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
  if (!executablePath) throw new Error("Set CHROME_PATH to a local Chrome, Edge, or Chromium executable.");

  let browser;
  try {
    browser = await puppeteer.launch({ executablePath, headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    const page = await browser.newPage();
    await run.installBrowserGuard(page);
    await page.setBypassCSP(true);
    await page.setCookie(...cookies);
    const sameOriginHeaders = [];
    let inlineSvgImageRequestObserved = false;
    let dataDocumentRequestObserved = false;
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.origin === config.appBaseUrl) sameOriginHeaders.push(request.headers());
      if (url.protocol === "data:" && request.resourceType() === "image") inlineSvgImageRequestObserved = true;
      if (url.protocol === "data:" && request.resourceType() === "document") dataDocumentRequestObserved = true;
    });
    await page.goto(`${config.appBaseUrl}/today`, { waitUntil: "networkidle0", timeout: 45_000 });
    assert.ok(sameOriginHeaders.length > 0, "the browser made same-origin navigation and page requests");
    assert.ok(sameOriginHeaders.every((headers) => headers["x-ascent-qa-client-proof"]), "navigation and page requests carried a QA proof");

    const inlineSvgRendered = await page.evaluate(async (src) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      document.body.append(image);
      return image.naturalWidth === 1 && image.naturalHeight === 1;
    }, "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxIiBoZWlnaHQ9IjEiPjxyZWN0IHdpZHRoPSIxIiBoZWlnaHQ9IjEiIGZpbGw9InJlZCIvPjwvc3ZnPg==");
    assert.equal(inlineSvgRendered, true, "self-contained SVG data images remain available to the page");
    assert.equal(inlineSvgImageRequestObserved, true, "the browser transport guard sees the inline SVG image request");

    await page.evaluate((target) => {
      const frame = document.createElement("iframe");
      frame.name = "qa-cross-origin-form-target";
      document.body.append(frame);
      const form = document.createElement("form");
      form.method = "POST";
      form.action = `${target}/form`;
      form.target = frame.name;
      form.innerHTML = '<input name="value" value="blocked">';
      document.body.append(form);
      form.submit();

      const navigation = document.createElement("iframe");
      navigation.src = `${target}/frame-navigation`;
      document.body.append(navigation);
      const opaqueNavigation = document.createElement("iframe");
      opaqueNavigation.src = "data:text/html,<title>blocked</title>";
      document.body.append(opaqueNavigation);
      void fetch(`${target}/fetch`, { mode: "no-cors" }).catch(() => undefined);
      const xhr = new XMLHttpRequest();
      xhr.open("GET", `${target}/xhr`);
      xhr.send();
      navigator.sendBeacon(`${target}/beacon`, new Blob(["blocked"], { type: "text/plain" }));
    }, sinkOrigin);

    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(dataDocumentRequestObserved, true, "the browser emits the opaque document request for blocking");
    await page.setRequestInterception(true);
    const redirect = async (request) => {
      const url = new URL(request.url());
      if (url.origin === config.appBaseUrl && url.pathname === "/__qa_adversarial_redirect") {
        await request.respond({ status: 302, headers: { location: `${sinkOrigin}/redirect-target` } });
      }
    };
    page.on("request", redirect);
    await page.goto(`${config.appBaseUrl}/__qa_adversarial_redirect`, { waitUntil: "domcontentloaded", timeout: 5_000 }).catch(() => undefined);
    page.off("request", redirect);
    await page.setRequestInterception(false);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await assert.rejects(run.checkBrowserGuards(), (error) =>
      error instanceof AggregateError && error.errors.some((inner) =>
        /blocked because it left the attested origin or followed a redirect/i.test(inner.message),
      ) && error.errors.some((inner) =>
        /origin=null; protocol=data:; dataType=text\/html; resource=document/i.test(inner.message),
      ),
    );
    assert.equal(sinkRequests.length, 0, "cross-origin fetch, XHR, beacon, form, navigation, and redirect never reached the sink");
  } finally {
    await browser?.close().catch(() => undefined);
    await new Promise((resolve) => sink.close(resolve));
  }
}

let externalSession;
let externalRunId;
let externalProcessNonce;
let externalOwnerCookie;
let externalOwnerCsrf;
let externalSnapshot;

try {
  await withQaRun({ env: invocation.env, fetchImpl }, async (run) => {
    const login = await run.login();
    const cookie = login.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
    const csrf = login.csrf;
    externalOwnerCookie = cookie;
    externalOwnerCsrf = csrf;

    await ensureTemporaryOnboarding(run);
    const beforeRejectedRequests = await persistedState(run);
    const invalidApi = await fetchImpl(`${config.appBaseUrl}/api/quests`, { headers: { cookie }, redirect: "error" });
    assert.equal(invalidApi.status, 403, "an authenticated GET without QA proof is rejected before route execution");
    const invalidPage = await fetchImpl(`${config.appBaseUrl}/today`, { headers: { cookie }, redirect: "manual" });
    assert.equal(invalidPage.status, 404, "an authenticated server-rendered page without QA proof is rejected before initialization");
    assert.deepEqual(await persistedState(run), beforeRejectedRequests, "rejected API GET and page requests leave persisted initialization and domain state unchanged");

    const mismatchedTarget = "/settings?qa_target_probe=wrong-route";
    const mismatchedTargetProof = await run.mutationHeaders("GET", mismatchedTarget);
    const mismatchedTargetResponse = await fetchImpl(`${config.appBaseUrl}/today`, {
      headers: { cookie, ...mismatchedTargetProof, "x-ascent-request-target": mismatchedTarget },
      redirect: "manual",
    });
    assert.equal(mismatchedTargetResponse.status, 403, "a valid proof for another server-rendered route cannot be relabeled onto Today");
    assert.deepEqual(await persistedState(run), beforeRejectedRequests, "a mismatched signed route target leaves persistence unchanged");

    const validGet = await run.fetch("/api/quests", { headers: { cookie } });
    assert.equal(validGet.status, 200, "the exact proof-bound GET remains usable");
    const afterValidGet = await persistedState(run);
    assert.ok(afterValidGet.quest_count > beforeRejectedRequests.quest_count, "the authorized side-effecting GET generated its normal persisted quests");
    assert.ok(afterValidGet.event_count > beforeRejectedRequests.event_count, "the authorized GET persisted its normal audit event");

    const validPage = await run.fetch("/today", { headers: { cookie } });
    assert.equal(validPage.status, 200, "the exact proof-bound page request remains usable");
    assert.ok(Number((await persistedState(run)).config_count) > Number(beforeRejectedRequests.config_count), "the authorized page performs normal default-config initialization");

    const normalBase = process.env.QA_NORMAL_APP_BASE_URL;
    if (normalBase) {
      const normalRequest = await fetch(`${normalBase}/api/prefs`, { headers: { cookie }, redirect: "error" });
      assert.equal(normalRequest.status, 200, "an ordinary authenticated request still works on the normal app");
      const proof = await run.mutationHeaders("GET", "/api/prefs");
      const markedRequest = await fetch(`${normalBase}/api/prefs`, { headers: { cookie, ...proof }, redirect: "error" });
      assert.equal(markedRequest.status, 403, "the normal app rejects QA-marked traffic");
    }

    await verifyBrowserTransport(run, login.cookies);

    run.registerCleanup("discard external focus session only through its own run proof", async (context) => {
      if (!externalSession) return;
      assert.deepEqual(await context.runOwnedFocusSessionIds(), [], "the external start is absent from this run's persisted ownership set");
      const current = await context.query("SELECT id, status FROM public.focus_sessions WHERE user_id = $1 AND id = $2", [run.account.id, externalSession.id]);
      assert.equal(current.rowCount, 1, "the unrelated session still exists when this run cleans up");
      assert.equal(current.rows[0].status, "running", "the unrelated session remains active after this run aborts");
      const eventCount = await context.query("SELECT count(*)::int AS n FROM public.events WHERE user_id = $1 AND payload_json::jsonb ->> 'sessionId' = $2", [run.account.id, externalSession.id]);
      assert.equal(Number(eventCount.rows[0].n), Number(externalSnapshot.eventCount), "the refused transition and cleanup did not append an event for the unrelated session");
      const thisRunsPosts = requests.filter(({ method, url, runId: requestRunId }) => method === "POST" && url.pathname === "/api/focus" && requestRunId === config.runId);
      assert.equal(thisRunsPosts.length, 1, "cleanup made no focus transition request under the aborting run identity");

      const proof = proofHeaders({ method: "POST", pathname: "/api/focus", runId: externalRunId, processNonce: externalProcessNonce });
      const response = await fetchImpl(`${config.appBaseUrl}/api/focus`, {
        method: "POST",
        headers: { cookie: externalOwnerCookie, "x-csrf-token": externalOwnerCsrf, "content-type": "application/json", ...proof },
        body: JSON.stringify({ action: "discard", expectedSessionId: externalSession.id }),
        redirect: "error",
      });
      assert.equal(response.status, 200, "the owning external run can clean up its own session");
      const removed = await context.query("SELECT id FROM public.focus_sessions WHERE user_id = $1 AND id = $2", [run.account.id, externalSession.id]);
      assert.equal(removed.rowCount, 0, "the external owner cleanup restored the QA account to idle");
    });

    externalRunId = randomUUID();
    const currentProof = await run.mutationHeaders("POST", "/api/focus");
    externalProcessNonce = currentProof["x-ascent-qa-app-process-nonce"];
    const externalStartProof = proofHeaders({ method: "POST", pathname: "/api/focus", runId: externalRunId, processNonce: externalProcessNonce });
    const started = await fetchImpl(`${config.appBaseUrl}/api/focus`, {
      method: "POST",
      headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json", ...externalStartProof },
      body: JSON.stringify({ action: "start", kind: "video", clientRequestId: `external-${randomUUID()}` }),
      redirect: "error",
    });
    assert.equal(started.status, 200, "an independent run can create its own persisted focus session");
    externalSession = (await started.json()).session;
    assert.ok(externalSession?.id, "the external session has a server-persisted identity");

    const observed = await run.fetch(`/api/focus?sessionId=${encodeURIComponent(externalSession.id)}`, { headers: { cookie } });
    assert.equal(observed.status, 200, "the current run can observe the external session through GET");
    assert.equal((await observed.json()).session?.id, externalSession.id, "GET returns the external session identity as a non-authoritative hint");
    assert.equal(await run.isFocusSessionOwned(externalSession.id), false, "persisted focus.started evidence belongs to the external run");
    run.trackFocusSession(externalSession.id);

    const beforeTransition = await run.query("SELECT id, status FROM public.focus_sessions WHERE user_id = $1 AND id = $2", [run.account.id, externalSession.id]);
    const beforeEvents = await run.query("SELECT count(*)::int AS n FROM public.events WHERE user_id = $1 AND payload_json::jsonb ->> 'sessionId' = $2", [run.account.id, externalSession.id]);
    externalSnapshot = { status: beforeTransition.rows[0].status, eventCount: Number(beforeEvents.rows[0].n) };
    const refused = await run.fetch("/api/focus", {
      method: "POST",
      headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" },
      body: JSON.stringify({ action: "discard", expectedSessionId: externalSession.id }),
    });
    assert.equal(refused.status, 403, "a persisted session from another run cannot be discarded");
    const afterTransition = await run.query("SELECT id, status FROM public.focus_sessions WHERE user_id = $1 AND id = $2", [run.account.id, externalSession.id]);
    const afterEvents = await run.query("SELECT count(*)::int AS n FROM public.events WHERE user_id = $1 AND payload_json::jsonb ->> 'sessionId' = $2", [run.account.id, externalSession.id]);
    assert.equal(afterTransition.rows[0].status, externalSnapshot.status, "the refused transition leaves the external session state unchanged");
    assert.equal(Number(afterEvents.rows[0].n), externalSnapshot.eventCount, "the refused transition leaves persisted event counts unchanged");

    throw new Error("simulated abort after observing an external focus session");
  });
  assert.fail("the simulated abort should have escaped the QA run after its cleanup callbacks");
} catch (error) {
  if (!String(error?.message ?? error).includes("simulated abort after observing an external focus session")) throw error;
}

try {
  await withQaRun({ env: invocation.env, fetchImpl }, async (run) => {
    const login = await run.login();
    const cookie = login.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
    const requestId = `lost-start-${randomUUID()}`;
    run.registerCleanup("reconcile and remove a focus start whose response was lost", async (context) => {
      const ids = await context.runOwnedFocusSessionIds();
      assert.equal(ids.length, 1, "the committed start remains discoverable from its persisted run-owned event");
      const started = await context.query(`
        SELECT e.client_request_id, f.status
        FROM public.focus_sessions f
        JOIN public.events e ON e.user_id = f.user_id AND e.type = 'focus.started'
          AND e.payload_json::jsonb ->> 'sessionId' = f.id
        WHERE f.user_id = $1 AND f.id = $2
      `, [run.account.id, ids[0]]);
      assert.equal(started.rowCount, 1, "the lost-response session has persisted ownership evidence");
      assert.ok(started.rows[0].client_request_id.startsWith(`${config.runId}:`), "the persisted start request ID carries the exact run UUID");
      assert.equal(started.rows[0].status, "running", "the session remains active until its owning run cleans it up");
      const response = await context.fetch("/api/focus", {
        method: "POST",
        headers: { cookie, "x-csrf-token": login.csrf, "content-type": "application/json" },
        body: JSON.stringify({ action: "discard", expectedSessionId: ids[0] }),
      });
      assert.equal(response.status, 200, "the cleanup transition uses persisted ownership instead of the lost response");
      const remaining = await context.query("SELECT id FROM public.focus_sessions WHERE user_id = $1 AND id = $2", [run.account.id, ids[0]]);
      assert.equal(remaining.rowCount, 0, "lost-response cleanup returns the dedicated account to idle");
    });

    loseNextFocusStartResponse = true;
    await assert.rejects(run.fetch("/api/focus", {
      method: "POST",
      headers: { cookie, "x-csrf-token": login.csrf, "content-type": "application/json" },
      body: JSON.stringify({ action: "start", kind: "video", clientRequestId: requestId }),
    }), /response loss after the focus start committed/i);
    const recovered = await run.runOwnedFocusSessionIds();
    assert.equal(recovered.length, 1, "the lost HTTP response does not lose the persisted start identity");
    throw new Error("simulated abort after a committed focus start with a lost response");
  });
  assert.fail("the lost-response abort should escape after its cleanup callbacks");
} catch (error) {
  if (!String(error?.message ?? error).includes("simulated abort after a committed focus start with a lost response")) throw error;
}

console.log("PASS  QA GET/SSR write gates, authenticated control requests, transport-origin guard, and persisted run-bound focus ownership");

