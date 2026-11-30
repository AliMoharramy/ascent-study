// Reproducible, disposable-environment browser regressions for Today V2.
// Usage: npm run test:browser:today-v2 -- --case all
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { gameDayForAccount, seedTodayVisualFixtures } from "./today-v2-test-fixtures.mjs";
import { ensureTemporaryOnboarding, parseQaArgs, withQaRun } from "./qa-isolation.mjs";

const invocation = parseQaArgs();
const options = invocation.values;
await withQaRun({ env: invocation.env }, async (qaRun) => {
const base = invocation.config.appBaseUrl;
const testCase = options.case ?? "all";
const captureStates = options.capture_states ?? null;
const captureScenarios = options.capture_scenarios?.split(",").filter(Boolean) ?? null;
const captureOnly = options.capture_only ?? false;
const captureContextual = options.capture_contextual ?? false;
const browserPath = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
if (!(testCase === "all" || testCase === "focus-sync" || testCase === "interactions" || testCase === "state-matrix" || testCase === "contextual" || testCase === "concurrency")) {
  throw new Error("--case must be all, focus-sync, interactions, state-matrix, contextual, or concurrency.");
}
if (captureStates && !(captureStates === "before" || captureStates === "after")) {
  throw new Error("--capture-states must be before or after.");
}
if (captureOnly && (!captureStates || testCase !== "state-matrix")) {
  throw new Error("--capture-only requires --case state-matrix and --capture-states before|after.");
}

const pool = { query: (...args) => qaRun.query(...args), fixtures: qaRun.fixtures, end: async () => {} };
const account = qaRun.account;
await ensureTemporaryOnboarding(qaRun);
const originalRolloverHour = account.rollover_hour;
const localHour = Number(new Intl.DateTimeFormat("en", { timeZone: account.timezone, hour: "2-digit", hourCycle: "h23" }).format(new Date()));
// Keep disposable browser mutations on the account's current Game Day so task assertions see today's open quests.
const testRolloverHour = Math.max(0, localHour - 1);
const today = gameDayForAccount({ ...account, rollover_hour: testRolloverHour });
if (testCase === "all" || testCase === "state-matrix") {
  const openLoopDate = addDaysIso(today, -1);
  const openLoopFixtureId = `${qaRun.config.runId}-open-loop-${crypto.randomUUID()}`;
  await qaRun.fixtures.insertDayClose({ id: openLoopFixtureId, date: openLoopDate });
  qaRun.registerCleanup("remove run-owned Today V2 Open Loop fixture", async () => {
    await qaRun.fixtures.deleteDayClose(openLoopFixtureId);
  });
  await qaRun.fixtures.updateDayClose({
    id: openLoopFixtureId,
    expected: { missedCore: true, rulesActive: true },
    next: { missedCore: false, rulesActive: true },
  });
}
let restoreRestDay = async () => {};
let restoreCore = async () => {};
let restoreQueues = async () => {};
let restoreOpenLoop = async () => {};
let restoreRollover = async () => { await qaRun.fixtures.restoreRolloverHour(originalRolloverHour, testRolloverHour); };
let originalTheme = null;

qaRun.registerCleanup("restore Today V2 fixture snapshots", async () => {
  await restoreQueues();
  await restoreCore();
  await restoreOpenLoop();
  await restoreRestDay();
});
qaRun.registerCleanup("restore QA account rollover", restoreRollover);
await qaRun.fixtures.setRolloverHour(originalRolloverHour, testRolloverHour);
account.rollover_hour = testRolloverHour;
await seedTodayVisualFixtures(pool, account.id, today, { runId: qaRun.config.runId, registerCleanup: qaRun.registerCleanup });

function addDaysIso(day, offset) {
  const date = new Date(`${day}T12:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

let cookies = [];
let csrf = null;
let browser = null;
let first = null;
let secondContext = null;
let second = null;
try {
  const login = await qaRun.login();
  cookies = login.cookies;
  csrf = login.csrf;
  const preparedToday = await qaRun.fetch("/api/quests", { headers: { cookie: cookies.map(({ name, value }) => `${name}=${value}`).join("; ") } });
  if (!preparedToday.ok) throw new Error(`Could not prepare the QA account's Today projection (HTTP ${preparedToday.status}).`);
  browser = await puppeteer.launch({
    executablePath: browserPath,
    headless: "new",
    args: ["--no-sandbox", "--force-device-scale-factor=1"],
  });
  first = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  secondContext = await browser.createBrowserContext();
  second = await secondContext.newPage();
  await qaRun.installBrowserGuard(first);
  await qaRun.installBrowserGuard(second);
} catch (error) {
  await secondContext?.close().catch(() => undefined);
  await browser?.close().catch(() => undefined);
  throw error;
}

const cookieHeader = () => cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
const qaProofHeaders = (request) => Object.fromEntries(
  Object.entries(request.headers()).filter(([name]) => name.toLowerCase().startsWith("x-ascent-qa-")),
);
qaRun.registerCleanup("clean up run-owned focus sessions and receipts", async (context) => {
  const runPrefix = `${qaRun.config.runId}:`;
  const started = await context.query(
    "SELECT f.id FROM focus_sessions f JOIN events e ON e.user_id = f.user_id AND e.type = 'focus.started' AND e.payload_json::jsonb ->> 'sessionId' = f.id AND left(e.client_request_id, length($2)) = $2 WHERE f.user_id = $1",
    [account.id, runPrefix],
  );
  const ids = [...new Set(started.rows.map((row) => row.id).filter(Boolean))];
  const manual = await context.query(`
    SELECT e.id
    FROM events e
    WHERE e.user_id = $1 AND e.type = 'focus.manual' AND left(e.client_request_id, length($2)) = $2
      AND NOT EXISTS (
        SELECT 1 FROM events undone
        WHERE undone.user_id = e.user_id AND undone.type = 'event.undone'
          AND undone.payload_json::jsonb ->> 'targetId' = e.id
      )
  `, [account.id, runPrefix]);
  for (const event of manual.rows) {
    if (!(await context.isEventOwned(event.id))) throw new Error(`Manual focus receipt ${event.id} no longer has run-owned evidence.`);
    const response = await context.fetch("/api/undo", {
      method: "POST",
      headers: { cookie: cookieHeader(), "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ eventId: event.id }),
    });
    if (!response.ok) throw new Error(`Could not undo run-owned manual focus receipt ${event.id} (HTTP ${response.status}).`);
  }
  if (!ids.length) return;
  const sessions = await context.query(
    "SELECT id, status FROM focus_sessions WHERE user_id = $1 AND id = ANY($2::text[])",
    [account.id, ids],
  );
  for (const session of sessions.rows.filter((row) => ["running", "paused"].includes(row.status))) {
    if (!(await context.isFocusSessionOwned(session.id))) throw new Error(`Focus session ${session.id} no longer has run-owned evidence.`);
    const response = await context.fetch("/api/focus", {
      method: "POST",
      headers: { cookie: cookieHeader(), "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ action: "discard", expectedSessionId: session.id }),
    });
    if (!response.ok) throw new Error(`Could not discard owned focus session ${session.id} (HTTP ${response.status}).`);
  }
  const stopped = await context.query(`
    SELECT e.id
    FROM events e
    WHERE e.user_id = $1
      AND e.type IN ('focus.stopped', 'focus.manual')
      AND e.payload_json::jsonb ->> 'sessionId' = ANY($2::text[])
      AND NOT EXISTS (
        SELECT 1 FROM events undone
        WHERE undone.user_id = e.user_id AND undone.type = 'event.undone'
          AND undone.payload_json::jsonb ->> 'targetId' = e.id
      )
  `, [account.id, ids]);
  for (const event of stopped.rows) {
    if (!(await context.isEventOwned(event.id))) throw new Error(`Focus receipt ${event.id} no longer has run-owned evidence.`);
    const response = await context.fetch("/api/undo", {
      method: "POST",
      headers: { cookie: cookieHeader(), "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ eventId: event.id }),
    });
    if (!response.ok) throw new Error(`Could not undo run-owned focus receipt ${event.id} (HTTP ${response.status}).`);
  }
});
qaRun.registerCleanup("restore QA account theme", async (context) => {
  if (!originalTheme?.theme) return;
  const response = await context.fetch("/api/prefs", {
    method: "PATCH",
    headers: { cookie: cookieHeader(), "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify({ theme: originalTheme.theme }),
  });
  if (!response.ok) throw new Error(`Could not restore the QA account theme (HTTP ${response.status}).`);
});

let rscRequests = 0;
let focusGetRequests = 0;
let focusPostRequests = 0;
let latestFocusPostResponse = null;
first.on("request", (request) => {
  if (new URL(request.url()).searchParams.has("_rsc")) rscRequests += 1;
  if (request.method() === "GET" && new URL(request.url()).pathname === "/api/focus") focusGetRequests += 1;
  if (request.method() === "POST" && new URL(request.url()).pathname === "/api/focus") focusPostRequests += 1;
});
first.on("response", async (response) => {
  const request = response.request();
  if (request.method() !== "POST" || new URL(request.url()).pathname !== "/api/focus") return;
  let payload = null;
  try { payload = await response.json(); } catch { /* Preserve status if the API does not return JSON. */ }
  let action = null;
  try { action = JSON.parse(request.postData() ?? "{}").action ?? null; } catch { /* Keep response diagnostics bounded. */ }
  latestFocusPostResponse = {
    status: response.status(),
    action,
    errorCode: payload?.error?.code ?? null,
    errorMessage: payload?.error?.message ?? null,
    sessionStatus: payload?.session?.status ?? null,
  };
});

async function request(page, path, body) {
  let requestBody = body;
  if (path === "/api/focus" && body?.action && body.action !== "start") {
    const current = await page.evaluate(async () => {
      const response = await fetch("/api/focus", { credentials: "same-origin" });
      return response.ok ? response.json() : null;
    });
    const sessionId = body.expectedSessionId ?? body.sessionId ?? current?.session?.id;
    if (sessionId && !(await qaRun.isFocusSessionOwned(sessionId))) {
      const evidence = await qaRun.query(`
        SELECT f.id IS NOT NULL AS session_exists,
               e.id IS NOT NULL AS start_event_exists,
               left(e.client_request_id, length($2)) = $2 AS run_scoped
        FROM public.focus_sessions f
        LEFT JOIN public.events e ON e.user_id = f.user_id AND e.type = 'focus.started'
          AND e.payload_json::jsonb ->> 'sessionId' = f.id
        WHERE f.user_id = $1 AND f.id = $3
        LIMIT 1
      `, [account.id, `${qaRun.config.runId}:`, sessionId]);
      const state = evidence.rows[0] ?? { session_exists: false, start_event_exists: false, run_scoped: false };
      throw new Error(`Refusing to mutate a focus session without persisted ownership evidence (action=${body.action}; session=${Boolean(state.session_exists)}; startEvent=${Boolean(state.start_event_exists)}; runScoped=${Boolean(state.run_scoped)}).`);
    }
    if (["pause", "resume", "stop", "discard", "idle"].includes(body.action) && !sessionId) throw new Error("Refusing a focus mutation without an expected session ID.");
    if (["pause", "resume", "stop", "discard", "idle"].includes(body.action)) requestBody = { ...body, expectedSessionId: sessionId };
    if (body.action === "complete-block" && !(await qaRun.isFocusSessionOwned(body.sessionId))) throw new Error("Refusing to complete a focus session without persisted ownership evidence.");
  }
  const result = await page.evaluate(async ({ path, body, csrfToken }) => {
    const response = await fetch(path, {
      method: body ? "POST" : "GET",
      credentials: "same-origin",
      headers: body ? { "content-type": "application/json", "x-csrf-token": csrfToken } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { ok: response.ok, status: response.status, payload: await response.json() };
  }, { path, body: requestBody, csrfToken: csrf });
  return result;
}

const focusState = async (page) => (await request(page, "/api/focus")).payload;
const pressOnBody = async (page, key) => {
  await page.evaluate(() => { document.body.tabIndex = -1; document.body.focus(); });
  await page.keyboard.press(key);
};

async function captureState(name) {
  if (!captureStates || (captureScenarios && !captureScenarios.includes(name))) return;
  const dir = path.resolve("docs/screenshots/today-v2/r1", captureStates, "scenarios");
  fs.mkdirSync(dir, { recursive: true });
  await first.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
  await first.evaluate(() => window.scrollTo(0, 0));
  await first.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true, type: "png" });
}

async function captureContextualState(name) {
  if (!captureContextual) return;
  const dir = path.resolve("docs/screenshots/today-v2/r2/contextual");
  fs.mkdirSync(dir, { recursive: true });
  await first.evaluate(() => window.scrollTo(0, 0));
  await first.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true, type: "png" });
}

function verifyState(condition, message) {
  if (!captureOnly) assert.ok(condition, message);
}

async function verifyFocusSync() {
  const idle = await focusState(second);
  assert.equal(idle.session, null, "use an idle disposable QA account for this regression");
  const readOverview = async () => Number((await first.$eval(".today-overview", (element) => element.innerText)).match(/RECORDED FOCUS\s*\/\s*GOAL\s*(\d+)/i)?.[1]);
  const readCoreProgress = async () => {
    const text = await first.$eval(".today-core", (element) => element.innerText);
    const match = text.match(/Core progress\s*(\d+(?:\.\d+)?)\s*\//i);
    assert.ok(match, `Core progress is present in the Today projection: ${text}`);
    return Number(match[1]);
  };
  const readDatabaseProjection = async () => {
    const recorded = await pool.query(
      "SELECT COALESCE(sum(minutes), 0)::int AS minutes FROM focus_sessions WHERE user_id = $1 AND game_day = $2 AND status = 'ended'",
      [account.id, today],
    );
    const core = await pool.query("SELECT progress FROM quests WHERE user_id = $1 AND date = $2 AND kind = 'core' LIMIT 1", [account.id, today]);
    return { recorded: Number(recorded.rows[0].minutes), core: Number(core.rows[0]?.progress) };
  };
  const readWeek = async () => {
    const text = await first.$eval(".today-progress [aria-label='Weekly focus distribution']", (element) => element.innerText);
    const match = text.match(/(\d+) active days?\s*·\s*(\d+) recorded min/i);
    assert.ok(match, `weekly chart exposes its recorded total and active days: ${text}`);
    return { activeDays: Number(match[1]), minutes: Number(match[2]) };
  };
  const readRecordedWeekFromDatabase = async () => {
    const weekStart = addDaysIso(today, -((new Date(`${today}T12:00:00Z`).getUTCDay() + 1) % 7));
    const rows = await pool.query(
      "SELECT game_day, sum(minutes)::int AS minutes FROM focus_sessions WHERE user_id = $1 AND game_day BETWEEN $2 AND $3 AND status = 'ended' GROUP BY game_day",
      [account.id, weekStart, addDaysIso(weekStart, 6)],
    );
    const days = rows.rows.filter((row) => Number(row.minutes) > 0).length;
    return { activeDays: days, minutes: rows.rows.reduce((sum, row) => sum + Number(row.minutes), 0) };
  };
  const waitForRscCount = async (count) => {
    const deadline = Date.now() + 12_000;
    while (rscRequests <= count && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(rscRequests > count, "recorded focus changes refresh the server-owned projections");
  };
  const waitForFocusGet = async (count) => {
    const deadline = Date.now() + 5_000;
    while (focusGetRequests <= count && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(focusGetRequests > count, "visibility synchronization polls the server-owned session");
    await new Promise((resolve) => setTimeout(resolve, 300));
  };
  const waitForProjectionValue = async (label, selector, pattern, expected) => {
    try {
      await first.waitForFunction(({ target, expression, value }) => {
        const match = (document.querySelector(target)?.innerText ?? "").match(new RegExp(expression, "i"));
        return match !== null && Number(match[1]) === value;
      }, { timeout: 12_000 }, { target: selector, expression: pattern, value: expected });
    } catch {
      const state = await first.evaluate(async ({ target, expression }) => {
        const element = document.querySelector(target);
        const match = (document.querySelector(target)?.innerText ?? "").match(new RegExp(expression, "i"));
        let apiStatus = null;
        try { apiStatus = (await fetch("/api/quests", { credentials: "same-origin" })).status; } catch { /* Keep diagnostics bounded to rendered status. */ }
        return {
          observed: match ? Number(match[1]) : null,
          selectorPresent: Boolean(element),
          mainPresent: Boolean(document.querySelector("main")),
          notFound: /not found|404|sign in|not signed in/i.test(document.body?.innerText ?? ""),
          apiStatus,
        };
      }, { target: selector, expression: pattern }).catch(() => null);
      throw new Error(`${label} projection did not refresh: expected ${expected}, state ${JSON.stringify(state)}, page ${first.url()}.`);
    }
  };

  async function finishExternalBlock(label) {
    const started = await request(second, "/api/focus", { action: "start", kind: "video", clientRequestId: `today-v2-r2-${label}-${crypto.randomUUID()}` });
    assert.equal(started.ok, true, `second browser starts an external focus session (HTTP ${started.status})`);
    const sessionId = started.payload.session?.id;
    assert.ok(sessionId, "the external browser receives the server-owned session ID");
    const backdated = await qaRun.fixtures.backdateFocusSession(sessionId, 26);
    assert.equal(backdated.rowCount, 1, "the local fixture contains the new running session");
    const stopped = await request(second, "/api/focus", { action: "stop" });
    assert.equal(stopped.ok, true, `second browser completes the focus session (HTTP ${stopped.status})`);
    assert.equal(stopped.payload.session?.status, "ended");
    return await focusState(second);
  }

  for (const followup of ["idle", "running", "paused"]) {
    const beforeRecorded = await readOverview();
    const beforeCore = await readCoreProgress();
    const beforeRsc = rscRequests;
    await finishExternalBlock(followup);
    let nextSession = null;
    if (followup !== "idle") {
      const next = await request(second, "/api/focus", {
        action: "start",
        kind: "tests",
        taskSource: "Courses",
        taskId: `r2-next-${followup}`,
        taskTitle: `Next session ${followup}`,
        clientRequestId: `today-v2-r2-next-${followup}-${crypto.randomUUID()}`,
      });
      assert.equal(next.ok, true, `a following ${followup} session starts (HTTP ${next.status})`);
      nextSession = next.payload.session;
      assert.ok(nextSession?.id, "the following session keeps a server-owned identity");
      await qaRun.fixtures.backdateFocusSession(nextSession.id, 8);
      if (followup === "paused") {
        const paused = await request(second, "/api/focus", { action: "pause" });
        assert.equal(paused.payload.session?.status, "paused");
      }
    }
    const expected = await readDatabaseProjection();
    const expectedWeek = await readRecordedWeekFromDatabase();
    await first.bringToFront();
    await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await waitForRscCount(beforeRsc);
    await waitForProjectionValue("Daily Overview", ".today-overview", "RECORDED FOCUS\\s*\\/\\s*GOAL\\s*(\\d+)", expected.recorded);
    await waitForProjectionValue("Core Mission", ".today-core", "Core progress\\s*(\\d+(?:\\.\\d+)?)\\s*\\/", expected.core);
    assert.equal(await readOverview(), expected.recorded, "Daily Overview equals persisted completed-session minutes");
    assert.equal(await readCoreProgress(), expected.core, "Core Mission equals the server's refreshed quest progress");
    assert.deepEqual(await readWeek(), expectedWeek, "weekly totals and active days equal completed sessions only");
    assert.ok(expected.recorded > beforeRecorded, "completed external focus advances persisted recorded progress");
    assert.ok(expected.core > beforeCore,
      `completed external focus advances the server-owned Core projection (${beforeCore} → ${expected.core}; recorded ${beforeRecorded} → ${expected.recorded}; day ${today})`);

    if (nextSession) {
      const visibleFocus = await first.$eval(".today-focus", (element) => element.innerText);
      assert.ok(visibleFocus.includes(nextSession.taskTitle), "sync preserves the active session task association");
      const synced = await focusState(first);
      assert.equal(synced.session?.id, nextSession.id, "sync preserves the newer server-owned session identity");
      assert.equal(synced.session?.status, followup, "sync preserves running and paused status");
      assert.ok(synced.todayMinutes > synced.todayRecordedMinutes, "the existing todayMinutes field retains its live-inclusive contract");
      const unchangedRsc = rscRequests;
      const unchangedPoll = focusGetRequests;
      await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await waitForFocusGet(unchangedPoll);
      assert.equal(rscRequests, unchangedRsc, "polls with unchanged recorded progress do not refresh an active session");
      await request(second, "/api/focus", { action: "discard" });
      await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    }

    const afterRefresh = rscRequests;
    await new Promise((resolve) => setTimeout(resolve, 1_800));
    assert.equal(rscRequests, afterRefresh, "unchanged active-session polls do not trigger refresh storms");
    console.log(`PASS F01 external completion → ${followup}: ${beforeRecorded} → ${expected.recorded} recorded minutes; Core ${beforeCore} → ${expected.core}.`);
  }

  // Hold one old idle response, start through the Today control, then release it after the POST applied.
  let heldRequest;
  let holdNextGet = true;
  let signalHeld;
  const held = new Promise((resolve) => { signalHeld = resolve; });
  await first.setRequestInterception(true);
  const interceptor = async (intercepted) => {
    if (holdNextGet && intercepted.method() === "GET" && new URL(intercepted.url()).pathname === "/api/focus") {
      holdNextGet = false;
      heldRequest = intercepted;
      signalHeld();
      return;
    }
    await intercepted.continue();
  };
  first.on("request", interceptor);
  await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await Promise.race([held, new Promise((_, reject) => setTimeout(() => reject(new Error("poll request was not intercepted")), 3_000))]);
  await first.click(".today-focus button.btn-primary");
  await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });
  const latest = await focusState(second);
  assert.ok(latest.session?.id, "the local start creates the newer session");
  const recent = await first.$eval(".today-focus", (element) => element.innerText);
  assert.ok(recent.includes("Running"), "the latest POST response applied the running state");
  await heldRequest.respond({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ session: null, todayMinutes: latest.todayMinutes, todayRecordedMinutes: latest.todayRecordedMinutes, serverNow: new Date().toISOString() }),
  });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.match(await first.$eval(".today-focus", (element) => element.innerText), /Running/, "a delayed stale poll cannot erase the newer session state");
  first.off("request", interceptor);
  await first.setRequestInterception(false);
  await request(second, "/api/focus", { action: "discard" });
  await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await first.waitForSelector(".today-focus details > summary", { timeout: 5_000 });
  console.log("PASS F01 delayed poll cannot overwrite a newer local session action.");
}

async function verifySessionMutationIdentity() {
  assert.equal((await focusState(second)).session, null, "session-identity checks start with no open session");
  for (const operation of ["pause", "resume", "stop", "discard", "idle"]) {
    const staleStart = await request(second, "/api/focus", {
      action: "start",
      kind: "video",
      clientRequestId: `today-v2-stale-${operation}-${crypto.randomUUID()}`,
    });
    assert.equal(staleStart.ok, true, `session A starts before stale ${operation}`);
    const staleSessionId = staleStart.payload.session.id;
    const discardOld = await request(second, "/api/focus", {
      action: "discard",
      expectedSessionId: staleSessionId,
    });
    assert.equal(discardOld.ok, true, `session A is removed before stale ${operation}`);

    const replacementStart = await request(second, "/api/focus", {
      action: "start",
      kind: "tests",
      taskSource: "Courses",
      taskId: `today-v2-replacement-${operation}`,
      taskTitle: `Replacement for ${operation}`,
      clientRequestId: `today-v2-replacement-${operation}-${crypto.randomUUID()}`,
    });
    assert.equal(replacementStart.ok, true, `replacement session B starts before stale ${operation}`);
    const replacementId = replacementStart.payload.session.id;
    let expectedStatus = "running";
    if (operation === "resume") {
      const paused = await request(second, "/api/focus", {
        action: "pause",
        expectedSessionId: replacementId,
      });
      assert.equal(paused.payload.session?.status, "paused", "replacement B is paused for the stale resume check");
      expectedStatus = "paused";
    }

    const stale = await request(first, "/api/focus", {
      action: operation,
      expectedSessionId: staleSessionId,
    });
    assert.equal(stale.status, 409, `stale ${operation} fails with a session conflict`);
    assert.equal(stale.payload.error?.code, "conflict", `stale ${operation} exposes a clear conflict code`);
    const current = await focusState(first);
    assert.equal(current.session?.id, replacementId, `stale ${operation} leaves replacement B open`);
    assert.equal(current.session?.status, expectedStatus, `stale ${operation} leaves B's ${expectedStatus} state unchanged`);
    assert.equal(current.session?.taskTitle, `Replacement for ${operation}`, `stale ${operation} preserves B's task association`);

    const cleanup = await request(second, "/api/focus", {
      action: "discard",
      expectedSessionId: replacementId,
    });
    assert.equal(cleanup.ok, true, `replacement B is cleaned up after stale ${operation}`);
  }
  console.log("PASS F02 pause, resume, stop, discard and idle mutations are atomically bound to the expected session ID.");
}

async function verifyIdleSessionLifecycle() {
  for (const mode of ["today", "focus"]) {
    await first.goto(`${base}/${mode}`, { waitUntil: "networkidle0" });
    assert.equal((await focusState(second)).session, null, `${mode} idle lifecycle starts without an open session`);
    if (mode === "focus") await first.click("main button.btn-primary");
    else await first.click("#focus-start");
    await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });
    const sessionA = (await focusState(second)).session;
    assert.ok(sessionA?.id, `${mode} idle warning belongs to a persisted session A`);

    await first.evaluate(() => {
      const originalDateNow = Date.now;
      let offset = 0;
      Date.now = () => originalDateNow() + offset;
      window.__r2IdleClock = {
        advance: (milliseconds) => { offset += milliseconds; },
        restore: () => { Date.now = originalDateNow; delete window.__r2IdleClock; },
      };
    });

    let sessionBId = null;
    try {
      await first.evaluate(() => window.__r2IdleClock.advance(300_001));
      await first.waitForSelector('[role="alertdialog"][aria-label="Still there?"]', { timeout: 8_000 });

      const endedA = await request(second, "/api/focus", {
        action: "stop",
        expectedSessionId: sessionA.id,
      });
      assert.equal(endedA.ok, true, `${mode} second client ends A before the old idle timeout expires`);
      const replacement = await request(second, "/api/focus", {
        action: "start",
        kind: "review",
        taskTitle: `R2 ${mode} replacement session B`,
        clientRequestId: `today-v2-r2-idle-${mode}-${crypto.randomUUID()}`,
      });
      assert.equal(replacement.ok, true, `${mode} second client starts B without the first client observing an idle state`);
      sessionBId = replacement.payload.session.id;

      await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      const surface = mode === "focus" ? "main" : ".today-focus";
      await first.waitForFunction(({ surface, title }) =>
        document.querySelector(surface)?.innerText.includes(title),
      { timeout: 8_000 }, { surface, title: `R2 ${mode} replacement session B` });
      assert.equal(await first.$('[role="alertdialog"][aria-label="Still there?"]'), null, `${mode} B does not inherit A's idle warning`);
      const renderedB = await first.$eval(surface, (element) => element.innerText);
      assert.match(renderedB, mode === "focus" ? /Live/ : /Running/, `${mode} renders B as running after synchronization`);
      assert.ok(renderedB.includes(`R2 ${mode} replacement session B`), `${mode} renders B's task association`);
      assert.equal((await focusState(second)).session?.id, sessionBId, `${mode} server still owns B`);

      // Let A's former warning age past its 60-second timeout. B has only been idle for that interval.
      await first.evaluate(() => window.__r2IdleClock.advance(61_001));
      await new Promise((resolve) => setTimeout(resolve, 5_500));
      const afterStaleTimeout = (await focusState(second)).session;
      assert.equal(afterStaleTimeout?.id, sessionBId, `${mode} stale A work cannot retarget B`);
      assert.equal(afterStaleTimeout?.status, "running", `${mode} B stays running until its own five-minute inactivity threshold`);
      assert.equal(afterStaleTimeout?.taskTitle, `R2 ${mode} replacement session B`, `${mode} stale idle work preserves B's task association`);
      assert.equal(await first.$('[role="alertdialog"][aria-label="Still there?"]'), null, `${mode} B does not inherit A's inactivity duration`);

      // B's own inactivity still follows the existing five-minute warning plus one-minute pause thresholds.
      await first.evaluate(() => window.__r2IdleClock.advance(240_001));
      await first.waitForSelector('[role="alertdialog"][aria-label="Still there?"]', { timeout: 8_000 });
      assert.equal((await focusState(second)).session?.status, "running", `${mode} B remains running while its own warning is open`);
      await first.evaluate(() => window.__r2IdleClock.advance(60_001));
      await first.waitForFunction(async (sessionId) => {
        const current = (await (await fetch("/api/focus")).json()).session;
        return current?.id === sessionId && current.status === "paused";
      }, { timeout: 8_000 }, sessionBId);
      const pausedB = (await focusState(second)).session;
      assert.equal(pausedB?.id, sessionBId, `${mode} genuine inactivity pauses B itself`);
      assert.equal(pausedB?.status, "paused", `${mode} genuine inactivity is persisted as paused`);
      assert.equal(pausedB?.taskTitle, `R2 ${mode} replacement session B`, `${mode} genuine idle pause preserves B's task association`);
      assert.equal(await first.$('[role="alertdialog"][aria-label="Still there?"]'), null, `${mode} warning clears after B is paused`);
      const pausedSurface = await first.$eval(surface, (element) => element.innerText);
      assert.ok(pausedSurface.includes(`R2 ${mode} replacement session B`), `${mode} paused UI still identifies B`);
    } finally {
      await first.evaluate(() => window.__r2IdleClock?.restore()).catch(() => undefined);
      const current = await focusState(second).catch(() => null);
      if (current?.session) {
        await request(second, "/api/focus", {
          action: "discard",
          expectedSessionId: current.session.id,
        }).catch(() => null);
      }
      await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))).catch(() => undefined);
    }
  }
  console.log("PASS R2-F01 A→B idle warning reset and genuine inactivity pause in Today and Fullscreen Focus.");
}

async function verifyTodayMutationSerialization() {
  const cookieHeader = cookies.map(({ name, value }) => `${name}=${name === "ascent_csrf" ? csrf : value}`).join("; ");

  const holdFocusAction = async (action, reconciliationSessionId = null) => {
    let mutationClaimed = false;
    let reconciliationClaimed = false;
    let heldMutation = null;
    let heldReconciliation = null;
    let resolveMutation;
    let resolveReconciliation;
    const mutationReady = new Promise((resolve) => { resolveMutation = resolve; });
    const reconciliationReady = reconciliationSessionId
      ? new Promise((resolve) => { resolveReconciliation = resolve; })
      : Promise.resolve();
    await first.setRequestInterception(true);
    const interceptor = async (intercepted) => {
      const url = new URL(intercepted.url());
      if (intercepted.method() === "POST" && url.pathname === "/api/focus" && !mutationClaimed) {
        let payload;
        try { payload = JSON.parse(intercepted.postData() ?? "{}"); } catch { payload = {}; }
        if (payload.action === action) {
          mutationClaimed = true;
          const forwarded = await fetch(intercepted.url(), {
            method: "POST",
            headers: { ...qaProofHeaders(intercepted), cookie: cookieHeader, "x-csrf-token": csrf, "content-type": "application/json" },
            body: intercepted.postData(),
          });
          heldMutation = { intercepted, status: forwarded.status, body: await forwarded.text() };
          resolveMutation();
          return;
        }
      }
      if (
        reconciliationSessionId &&
        !reconciliationClaimed &&
        intercepted.method() === "GET" &&
        url.pathname === "/api/focus" &&
        url.searchParams.get("sessionId") === reconciliationSessionId
      ) {
        reconciliationClaimed = true;
        const forwarded = await fetch(intercepted.url(), { headers: { ...qaProofHeaders(intercepted), cookie: cookieHeader } });
        heldReconciliation = { intercepted, status: forwarded.status, body: await forwarded.text() };
        resolveReconciliation();
        return;
      }
      await intercepted.continue();
    };
    first.on("request", interceptor);
    return {
      mutationReady,
      reconciliationReady,
      mutation: () => heldMutation,
      reconciliation: () => heldReconciliation,
      releaseMutation: async () => heldMutation.intercepted.respond({
        status: heldMutation.status,
        contentType: "application/json",
        body: heldMutation.body,
      }),
      releaseReconciliation: async () => heldReconciliation.intercepted.respond({
        status: heldReconciliation.status,
        contentType: "application/json",
        body: heldReconciliation.body,
      }),
      cleanup: async () => {
        first.off("request", interceptor);
        if (heldMutation && !heldMutation.intercepted.isInterceptResolutionHandled()) await heldMutation.intercepted.abort().catch(() => undefined);
        if (heldReconciliation && !heldReconciliation.intercepted.isInterceptResolutionHandled()) await heldReconciliation.intercepted.abort().catch(() => undefined);
        await first.setRequestInterception(false).catch(() => undefined);
      },
    };
  };

  await first.goto(`${base}/today`, { waitUntil: "networkidle0" });
  assert.equal((await focusState(second)).session, null, "Today serialization checks start idle");

  // A held Start response leaves the UI visually idle. Repeated global Space events must still be serialized.
  const startHeld = await holdFocusAction("start");
  const beforeStart = focusPostRequests;
  try {
    await pressOnBody(first, "Space");
    await Promise.race([startHeld.mutationReady, new Promise((_, reject) => setTimeout(() => reject(new Error("delayed Today Start was not intercepted")), 5_000))]);
    const started = JSON.parse(startHeld.mutation().body);
    assert.equal(startHeld.mutation().status, 200, "the delayed Start is persisted once");
    await first.keyboard.press("Space");
    await first.keyboard.press("Space");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(focusPostRequests - beforeStart, 1, "rapid repeated Space cannot overlap a delayed Start");
    assert.equal((await focusState(second)).session?.id, started.session.id, "the server has exactly the first Start session");
    await startHeld.releaseMutation();
  } finally {
    await startHeld.cleanup();
  }
  await first.waitForFunction(() => document.querySelector(".today-focus")?.innerText.includes("Running"), { timeout: 5_000 });
  await first.waitForFunction(() => [...(document.querySelector(".today-focus")?.querySelectorAll("button") ?? [])]
    .some((button) => button.textContent.includes("Pause") && !button.disabled), { timeout: 5_000 });
  const repeatedStart = await repeatKeyActivation(first, "Space");
  assert.equal(repeatedStart.defaultPrevented, false, "Today ignores repeated Space before preventing its default");
  assert.equal(repeatedStart.postCount, 0, "a held Space cannot pause Today after Start has settled");
  assert.equal((await focusState(second)).session?.status, "running", "Today remains running after a repeated Space event");
  const sessionA = (await focusState(second)).session;
  assert.ok(sessionA?.id, "Today Start response reconciles to its persisted session");

  const mutateWithRepeatedSpace = async (action, expectedStatus) => {
    const held = await holdFocusAction(action);
    const before = focusPostRequests;
    try {
      await pressOnBody(first, "Space");
      await Promise.race([held.mutationReady, new Promise((_, reject) => setTimeout(() => reject(new Error(`Today ${action} was not intercepted`)), 5_000))]);
      const body = JSON.parse(held.mutation().body);
      assert.equal(body.session?.status, expectedStatus, `Today ${action} persists the intended state`);
      assert.equal(body.session?.id, sessionA.id, `Today ${action} stays on session A`);
      await first.keyboard.press("Space");
      await first.keyboard.press("Space");
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(focusPostRequests - before, 1, `repeated Space cannot overlap Today ${action}`);
      assert.equal((await focusState(second)).session?.status, expectedStatus, `Today ${action} persists only one state transition`);
      await held.releaseMutation();
    } finally {
      await held.cleanup();
    }
    await first.waitForFunction((status) => {
      const text = document.querySelector(".today-focus")?.innerText ?? "";
      return status === "running" ? /Running/.test(text) : /Paused/.test(text);
    }, { timeout: 5_000 }, expectedStatus);
  };
  await mutateWithRepeatedSpace("pause", "paused");
  await mutateWithRepeatedSpace("resume", "running");

  // Duplicate Finish activations are blocked, and the guard remains held during exact receipt reconciliation.
  const stopHeld = await holdFocusAction("stop", sessionA.id);
  const beforeStop = focusPostRequests;
  try {
    await first.evaluate(() => {
      const finish = [...document.querySelectorAll(".today-focus section[aria-label='Focus session'] button")]
        .find((button) => button.textContent.trim().startsWith("Finish"));
      if (!finish) throw new Error("Today Finish control is missing");
      finish.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      finish.disabled = false;
      finish.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await Promise.race([stopHeld.mutationReady, new Promise((_, reject) => setTimeout(() => reject(new Error("Today Finish was not intercepted")), 5_000))]);
    assert.equal(stopHeld.mutation().status, 200, "Finish persists before its response is held");
    await stopHeld.releaseMutation();
    await Promise.race([stopHeld.reconciliationReady, new Promise((_, reject) => setTimeout(() => reject(new Error("Today receipt reconciliation was not intercepted")), 5_000))]);
    const receipt = JSON.parse(stopHeld.reconciliation().body).completion;
    assert.equal(receipt?.sessionId, sessionA.id, "Finish reconciles the exact persisted completion receipt");
    await pressOnBody(first, "Space");
    await first.keyboard.press("Space");
    assert.equal(focusPostRequests - beforeStop, 1, "Today stays locked while the exact completion receipt is delayed");
    await stopHeld.releaseReconciliation();
  } finally {
    await stopHeld.cleanup();
  }
  try {
    await first.waitForSelector('.today-focus [data-reason-code="confirmed-focus-completion"]', { timeout: 5_000 });
  } catch {
    const state = await first.evaluate(async (sessionId) => {
      let reconciliation = null;
      let current = null;
      try { reconciliation = await (await fetch(`/api/focus?sessionId=${encodeURIComponent(sessionId)}`)).json(); } catch { /* Report the rendered state when the API is unavailable. */ }
      try { current = await (await fetch("/api/focus")).json(); } catch { /* Report the rendered state when the API is unavailable. */ }
      const focus = document.querySelector(".today-focus");
      return {
        recommendationReason: focus?.querySelector("[data-reason-code]")?.getAttribute("data-reason-code") ?? null,
        recommendationAction: focus?.querySelector("[data-action-id]")?.getAttribute("data-action-id") ?? null,
        text: (focus?.innerText ?? "").slice(0, 500),
        completion: reconciliation?.completion ?? null,
        currentSession: current?.session ? { id: current.session.id, status: current.session.status } : null,
      };
    }, sessionA.id).catch(() => null);
    throw new Error(`Today Finish completion receipt did not render: ${JSON.stringify(state)}`);
  }
  assert.equal((await focusState(second)).session, null, "Finish reconciliation leaves no open session");

  // Discard also uses a synchronous guard even when both clicks land before React disables the button.
  await first.waitForSelector("#focus-start:not(:disabled)", { timeout: 5_000 });
  await first.evaluate(() => {
    window.__r2OriginalConfirm = window.confirm;
    window.confirm = () => true;
  });
  try {
    const beforeDiscardStart = focusPostRequests;
    await first.click("#focus-start");
    try {
      await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });
    } catch {
      const state = await first.evaluate(async () => {
        let current = null;
        let status = null;
        try {
          const response = await fetch("/api/focus");
          status = response.status;
          current = await response.json();
        } catch { /* Include the rendered UI even when the API request fails. */ }
        const start = document.querySelector("#focus-start");
        return {
          start: start ? { disabled: start.disabled, text: start.innerText, connected: start.isConnected } : null,
          focusText: document.querySelector(".today-focus")?.innerText.slice(0, 500) ?? null,
          alerts: [...document.querySelectorAll('[role="alert"]')].map((item) => item.textContent?.trim()).filter(Boolean),
          apiStatus: status,
          session: current?.session ? { id: current.session.id, status: current.session.status } : null,
        };
      }).catch((error) => ({ evaluationError: String(error).slice(0, 240) }));
      const serverState = await focusState(second).catch((error) => ({ diagnosticError: String(error).slice(0, 240) }));
      throw new Error(`Today post-Finish Start did not reach running state: ${JSON.stringify({ postCount: focusPostRequests - beforeDiscardStart, postResponse: latestFocusPostResponse, serverState, pageUrl: first.url(), state })}`);
    }
    const discardedSession = (await focusState(second)).session;
    const discardHeld = await holdFocusAction("discard", discardedSession.id);
    const beforeDiscard = focusPostRequests;
    try {
      await first.evaluate(() => {
        const discard = document.querySelector('.today-focus button[title="Discard session"]');
        if (!discard) throw new Error("Today Discard control is missing");
        discard.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        discard.disabled = false;
        discard.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      await Promise.race([discardHeld.mutationReady, new Promise((_, reject) => setTimeout(() => reject(new Error("Today Discard was not intercepted")), 5_000))]);
      assert.equal(discardHeld.mutation().status, 200, "Discard persists before its response is held");
      await discardHeld.releaseMutation();
      await Promise.race([discardHeld.reconciliationReady, new Promise((_, reject) => setTimeout(() => reject(new Error("Today Discard reconciliation was not intercepted")), 5_000))]);
      await first.evaluate(() => {
        const discard = document.querySelector('.today-focus button[title="Discard session"]');
        if (discard) {
          discard.disabled = false;
          discard.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        }
      });
      assert.equal(focusPostRequests - beforeDiscard, 1, "repeated Discard cannot overlap while exact reconciliation is pending");
      await discardHeld.releaseReconciliation();
    } finally {
      await discardHeld.cleanup();
    }
    await first.waitForSelector("#focus-start", { timeout: 5_000 });
    assert.equal((await focusState(second)).session, null, "Discard reconciliation leaves no open session");
  } finally {
    await first.evaluate(() => { window.confirm = window.__r2OriginalConfirm; delete window.__r2OriginalConfirm; });
  }

  // A failed mutation must release the guard so a later Start can recover.
  for (const failure of ["conflict", "rejection", "network"]) {
    await first.goto(`${base}/today`, { waitUntil: "networkidle0" });
    assert.equal((await focusState(second)).session, null, `Today ${failure} recovery starts idle`);
    let interceptor;
    let resolveAttempt;
    const attemptReady = new Promise((resolve) => { resolveAttempt = resolve; });
    await first.setRequestInterception(true);
    interceptor = async (intercepted) => {
      const url = new URL(intercepted.url());
      if (intercepted.method() === "POST" && url.pathname === "/api/focus") {
        let payload;
        try { payload = JSON.parse(intercepted.postData() ?? "{}"); } catch { payload = {}; }
        if (payload.action === "start") {
          if (failure === "conflict") {
            const response = await fetch(intercepted.url(), {
              method: "POST",
              headers: { ...qaProofHeaders(intercepted), cookie: cookieHeader, "x-csrf-token": csrf, "content-type": "application/json" },
              body: intercepted.postData(),
            });
            resolveAttempt({ request: intercepted, status: response.status, body: await response.text() });
          } else if (failure === "rejection") {
            resolveAttempt({ request: intercepted });
            await intercepted.respond({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "qa-rejection", message: "Simulated rejected Start" } }) });
          } else {
            await intercepted.abort("failed").catch(() => undefined);
            resolveAttempt({ request: intercepted });
          }
          return;
        }
      }
      await intercepted.continue();
    };
    first.on("request", interceptor);
    const before = focusPostRequests;
    let externalSession = null;
    try {
      if (failure === "conflict") {
        const replacement = await request(second, "/api/focus", {
          action: "start",
          kind: "review",
          taskTitle: "R2 externally started replacement B",
          clientRequestId: `today-v2-r2-start-conflict-${crypto.randomUUID()}`,
        });
        assert.equal(replacement.ok, true, "the external client creates replacement B before the stale Today Start is sent");
        externalSession = replacement.payload.session;
      }
      await first.click("#focus-start");
      const failed = await Promise.race([attemptReady, new Promise((_, reject) => setTimeout(() => reject(new Error(`Today ${failure} Start was not intercepted`)), 5_000))]);
      if (failure === "conflict") assert.equal(failed.status, 409, "stale Today Start receives a server conflict");
      if (failure === "conflict") await failed.request.respond({
        status: failed.status,
        contentType: "application/json",
        body: failed.body,
      });
      first.off("request", interceptor);
      await first.setRequestInterception(false);

      if (externalSession) {
        await first.waitForFunction((taskTitle) => document.querySelector(".today-focus")?.innerText.includes(taskTitle), { timeout: 5_000 }, externalSession.taskTitle);
        assert.equal((await focusState(second)).session?.id, externalSession.id, "conflict recovery synchronizes the externally started replacement");
        await request(second, "/api/focus", { action: "discard", expectedSessionId: externalSession.id });
        await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await first.waitForSelector("#focus-start", { timeout: 5_000 });
      } else {
        await first.waitForSelector("#focus-start:not(:disabled)", { timeout: 5_000 });
        assert.equal((await focusState(second)).session, null, `${failure} leaves no persisted session to recover from`);
      }

      const retryBefore = focusPostRequests;
      await first.click("#focus-start");
      await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });
      assert.equal(focusPostRequests - retryBefore, 1, `Today Start succeeds after ${failure} releases the guard`);
      const recovered = (await focusState(second)).session;
      await request(second, "/api/focus", { action: "discard", expectedSessionId: recovered.id });
    } finally {
      first.off("request", interceptor);
      await first.setRequestInterception(false).catch(() => undefined);
      const current = await focusState(second).catch(() => null);
      if (current?.session) await request(second, "/api/focus", { action: "discard", expectedSessionId: current.session.id }).catch(() => null);
    }
    assert.equal(focusPostRequests - before, 2, `${failure} recovery records one failed Start and one successful retry`);
  }

  await first.goto(`${base}/today`, { waitUntil: "networkidle0" });
  await first.waitForSelector("#focus-start", { timeout: 5_000 });
  assert.equal((await focusState(first)).session, null, "Today serialization cleanup leaves the shared browser idle for later regressions");

  console.log("PASS R2-F02 Today Start/Pause/Resume/Finish serialization, repeated Discard, held receipt reconciliation, and failure recovery.");
}

async function verifyDelayedReconciliationAndHandoff() {
  const cookieHeader = cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
  const visit = async (mode) => {
    await first.goto(`${base}/${mode === "focus" ? "focus" : "today"}`, { waitUntil: "networkidle0" });
    assert.equal((await focusState(first)).session, null, `${mode} reconciliation starts idle`);
    if (mode === "focus") await first.click("main button.btn-primary");
    else await first.click("#focus-start");
    await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });
    const sessionA = (await focusState(first)).session;
    assert.ok(sessionA?.id, `${mode} session A has a persisted identity`);

    let heldReconcile = null;
    let heldReconcileBody = null;
    let resolveHeld;
    const held = new Promise((resolve) => { resolveHeld = resolve; });
    let forwardedStopCount = 0;
    await first.setRequestInterception(true);
    const interceptor = async (intercepted) => {
      const url = new URL(intercepted.url());
      if (intercepted.method() === "POST" && url.pathname === "/api/focus") {
        let payload;
        try { payload = JSON.parse(intercepted.postData() ?? "{}"); } catch { payload = {}; }
        if (payload.action === "stop" && forwardedStopCount === 0) {
          forwardedStopCount += 1;
          assert.equal(payload.expectedSessionId, sessionA.id, `${mode} stop binds to session A`);
          const forwarded = await fetch(`${base}/api/focus`, {
            method: "POST",
            headers: { ...qaProofHeaders(intercepted), cookie: cookieHeader, "x-csrf-token": csrf, "content-type": "application/json" },
            body: intercepted.postData(),
          });
          assert.equal(forwarded.status, 200, `${mode} stop reaches the server once`);
          const forwardedResult = await forwarded.json();
          assert.equal(forwardedResult.completion?.sessionId, sessionA.id, `${mode} server mutation persists A before its response is lost`);
          await intercepted.respond({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ error: { code: "ambiguous-response", message: "Simulated lost stop response" } }),
          });
          return;
        }
      }
      if (
        intercepted.method() === "GET" &&
        url.pathname === "/api/focus" &&
        url.searchParams.get("sessionId") === sessionA.id
      ) {
        const response = await fetch(intercepted.url(), { headers: { ...qaProofHeaders(intercepted), cookie: cookieHeader } });
        heldReconcileBody = await response.text();
        heldReconcile = intercepted;
        resolveHeld();
        return;
      }
      await intercepted.continue();
    };
    first.on("request", interceptor);
    try {
      if (mode === "focus") await first.click("main button.btn-ghost");
      else await first.click('.today-focus section[aria-label="Focus session"] button.btn-ghost');
      await Promise.race([held, new Promise((_, reject) => setTimeout(() => reject(new Error(`${mode} exact-session reconciliation was not intercepted`)), 5_000))]);
      assert.ok(heldReconcile && heldReconcileBody, `${mode} holds an exact-session response created before replacement B`);

      const replacement = await request(second, "/api/focus", {
        action: "start",
        kind: "review",
        taskSource: "Courses",
        taskId: `today-v2-${mode}-replacement`,
        taskTitle: `${mode} replacement session B`,
        clientRequestId: `today-v2-${mode}-replacement-${crypto.randomUUID()}`,
      });
      assert.equal(replacement.ok, true, `${mode} replacement B starts while A's reconciliation is delayed`);
      const replacementId = replacement.payload.session.id;
      await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await first.waitForFunction((mode) => {
        const text = mode === "focus"
          ? document.querySelector("main")?.innerText ?? ""
          : document.querySelector(".today-focus")?.innerText ?? "";
        return text.includes(`${mode} replacement session B`);
      }, { timeout: 8_000 }, mode);

      await heldReconcile.respond({ status: 200, contentType: "application/json", body: heldReconcileBody });
      await new Promise((resolve) => setTimeout(resolve, 400));
      const rendered = mode === "focus"
        ? await first.$eval("main", (element) => element.innerText)
        : await first.$eval(".today-focus", (element) => element.innerText);
      assert.ok(rendered.includes(`${mode} replacement session B`), `${mode} delayed A receipt cannot replace B in the rendered timer`);
      assert.equal(
        await first.$('[data-reason-code="confirmed-focus-completion"]'),
        null,
        `${mode} delayed A receipt cannot open completion guidance over B`,
      );
      assert.equal(forwardedStopCount, 1, `${mode} ambiguous stop is not automatically replayed`);
      assert.equal((await focusState(first)).session?.id, replacementId, `${mode} server still owns B after stale reconciliation`);
      await request(second, "/api/focus", { action: "discard", expectedSessionId: replacementId });
    } finally {
      first.off("request", interceptor);
      await first.setRequestInterception(false).catch(() => undefined);
    }
  };

  await visit("focus");
  await visit("today");

  await first.goto(`${base}/focus`, { waitUntil: "networkidle0" });
  await first.click("main button.btn-primary");
  await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });
  let heldTodayRoute = null;
  let resolveTodayRoute;
  const todayRouteHeld = new Promise((resolve) => { resolveTodayRoute = resolve; });
  await first.setRequestInterception(true);
  const routeInterceptor = async (intercepted) => {
    const url = new URL(intercepted.url());
    if (intercepted.method() === "GET" && url.pathname === "/today" && url.searchParams.has("_rsc")) {
      heldTodayRoute = intercepted;
      resolveTodayRoute();
      return;
    }
    await intercepted.continue();
  };
  first.on("request", routeInterceptor);
  try {
    await first.click("main button.btn-ghost");
    await Promise.race([todayRouteHeld, new Promise((_, reject) => setTimeout(() => reject(new Error("fullscreen Today hydration was not intercepted")), 5_000))]);
    const replacement = await request(second, "/api/focus", {
      action: "start",
      kind: "tests",
      taskSource: "Courses",
      taskId: "today-v2-handoff-replacement",
      taskTitle: "Hydrated replacement session B",
      clientRequestId: `today-v2-handoff-replacement-${crypto.randomUUID()}`,
    });
    assert.equal(replacement.ok, true, "replacement B starts before the fullscreen receipt destination hydrates");
    await heldTodayRoute.continue();
    await first.waitForFunction(async () =>
      location.pathname === "/today" &&
      (await (await fetch("/api/focus")).json()).session?.taskTitle === "Hydrated replacement session B",
    { timeout: 10_000 });
    await first.waitForFunction(() =>
      document.querySelector(".today-focus")?.innerText.includes("Hydrated replacement session B"),
    { timeout: 5_000 });
    assert.equal(await first.$('.today-focus [data-reason-code="confirmed-focus-completion"]'), null, "handoff receipt A is ignored during Today hydration with active B");
    assert.equal((await focusState(first)).session?.id, replacement.payload.session.id, "Today hydration preserves B's server-owned identity");
    await request(second, "/api/focus", { action: "discard", expectedSessionId: replacement.payload.session.id });
  } finally {
    first.off("request", routeInterceptor);
    await first.setRequestInterception(false).catch(() => undefined);
  }
  console.log("PASS F01 controlled exact-session delays in Today and FocusMode, ambiguous stop without replay, and fullscreen handoff during replacement-session hydration.");
}

async function verifyPrimaryTaskProjection() {
  const original = await pool.query(
    "SELECT id, tier_done FROM quests WHERE user_id = $1 AND date = $2 AND status = 'open'",
    [account.id, today],
  );
  assert.ok(original.rowCount > 0, "the local Today fixture includes open primary quests");
  try {
    for (const row of original.rows) {
      await qaRun.fixtures.setQuestTier({ id: row.id, expected: row.tier_done, next: "standard", status: "open" });
    }
    await first.goto(`${base}/today`, { waitUntil: "networkidle0" });
    await first.$eval(".today-close", (element) => { element.open = true; });
    const count = await first.$eval(".today-close dl", (list) => {
      const row = [...list.querySelectorAll("div")].find((element) => element.querySelector("dt")?.textContent.trim() === "Primary tasks remaining");
      return Number(row?.querySelector("dd")?.textContent.trim());
    });
    assert.equal(count, 0, "Standard-achieved work is excluded from the remaining primary-task count");
    assert.match(await first.$eval(".today-close", (element) => element.innerText), /Primary tasks remaining\s+0/);
    await first.$eval(".today-core details", (element) => { element.open = true; }).catch(() => undefined);
    const coreStatus = await first.$eval(".today-core", (element) => element.innerText);
    if (!/No Core mission today/i.test(coreStatus)) {
      assert.match(coreStatus, /Standard primary target achieved/, "Core Standard is labeled as the primary target");
      assert.match(coreStatus, /Stretch is an optional bonus/, "Core Stretch is labeled as optional bonus work");
    }
  } finally {
    for (const row of original.rows) {
      await qaRun.fixtures.restoreQuestTier({ id: row.id, original: row.tier_done, expectedCurrent: "standard", status: "open" });
    }
    await first.goto(`${base}/today`, { waitUntil: "networkidle0" });
  }
  console.log("PASS F04 Today projection labels the primary target and excludes Standard-complete work from remaining tasks.");
}

async function verifyDelayedAutomaticCompletion() {
  const cookieHeader = cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
  for (const mode of ["focus", "today"]) {
    await first.goto(`${base}/${mode === "focus" ? "focus" : "today"}`, { waitUntil: "networkidle0" });
    assert.equal((await focusState(first)).session, null, `${mode} automatic completion starts idle`);
    if (mode === "focus") await first.click("main button.btn-primary");
    else await first.click("#focus-start");
    await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });
    const sessionA = (await focusState(first)).session;
    await qaRun.fixtures.backdateFocusSession(sessionA.id, 26);
    let heldBlockResponse = null;
    let heldBlockBody = null;
    let resolveBlock;
    const blockHeld = new Promise((resolve) => { resolveBlock = resolve; });
    let blockRequestCount = 0;
    await first.setRequestInterception(true);
    const interceptor = async (intercepted) => {
      const url = new URL(intercepted.url());
      if (intercepted.method() === "POST" && url.pathname === "/api/focus") {
        let payload;
        try { payload = JSON.parse(intercepted.postData() ?? "{}"); } catch { payload = {}; }
        if (payload.action === "complete-block") {
          blockRequestCount += 1;
          assert.equal(payload.sessionId, sessionA.id, `${mode} automatic block completion targets session A`);
          const forwarded = await fetch(`${base}/api/focus`, {
            method: "POST",
            headers: { ...qaProofHeaders(intercepted), cookie: cookieHeader, "x-csrf-token": csrf, "content-type": "application/json" },
            body: intercepted.postData(),
          });
          assert.equal(forwarded.status, 200, `${mode} automatic block is persisted before its response is delayed`);
          heldBlockBody = await forwarded.text();
          assert.equal(JSON.parse(heldBlockBody).completion?.sessionId, sessionA.id, `${mode} response carries A's authoritative receipt`);
          heldBlockResponse = intercepted;
          resolveBlock();
          return;
        }
      }
      await intercepted.continue();
    };
    first.on("request", interceptor);
    try {
      await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await Promise.race([blockHeld, new Promise((_, reject) => setTimeout(() => reject(new Error(`${mode} automatic block request was not intercepted`)), 8_000))]);
      const replacement = await request(second, "/api/focus", {
        action: "start",
        kind: "review",
        taskTitle: `${mode} replacement after block completion`,
        clientRequestId: `today-v2-${mode}-block-replacement-${crypto.randomUUID()}`,
      });
      assert.equal(replacement.ok, true, `${mode} replacement B starts after A is persisted complete`);
      const replacementId = replacement.payload.session.id;
      await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await first.waitForFunction((mode) => {
        const text = mode === "focus"
          ? document.querySelector("main")?.innerText ?? ""
          : document.querySelector(".today-focus")?.innerText ?? "";
        return text.includes(`${mode} replacement after block completion`);
      }, { timeout: 8_000 }, mode);

      await heldBlockResponse.respond({ status: 200, contentType: "application/json", body: heldBlockBody });
      await new Promise((resolve) => setTimeout(resolve, 400));
      const rendered = mode === "focus"
        ? await first.$eval("main", (element) => element.innerText)
        : await first.$eval(".today-focus", (element) => element.innerText);
      assert.ok(rendered.includes(`${mode} replacement after block completion`), `${mode} delayed completion response preserves B in the rendered timer`);
      assert.equal(await first.$('[data-reason-code="confirmed-focus-completion"]'), null, `${mode} delayed completion receipt cannot replace B`);
      assert.equal(blockRequestCount, 1, `${mode} sends the automatic completion mutation once`);
      assert.equal((await focusState(first)).session?.id, replacementId, `${mode} persisted B remains active`);
      await request(second, "/api/focus", { action: "discard", expectedSessionId: replacementId });
    } finally {
      first.off("request", interceptor);
      await first.setRequestInterception(false).catch(() => undefined);
    }
  }
  console.log("PASS F01 delayed automatic block-completion receipts cannot overwrite replacement sessions in Today or FocusMode.");
}

async function verifyLongBilingualTextStress() {
  await first.goto(`${base}/today`, { waitUntil: "networkidle0" });
  if (!originalTheme) originalTheme = await first.evaluate(async () => (await fetch("/api/prefs")).json());
  const reloadWithRunningFocus = async () => {
    // The running session keeps polling, so networkidle0 cannot settle while this case is active.
    await first.reload({ waitUntil: "domcontentloaded" });
    await first.waitForFunction(() =>
      [...(document.querySelector(".today-focus")?.querySelectorAll("button") ?? [])]
        .some((button) => button.textContent.includes("Pause")),
    { timeout: 10_000 });
  };
  const longTitle = "مرور آزمون‌های مهم و برنامه‌ریزی جلسه مطالعه برای فردا · English assessment preparation, review strategy, and a carefully planned focus session across several demanding topics.";
  assert.ok(longTitle.length <= 200, "bilingual text stays within the persisted task-title limit");
  const started = await request(second, "/api/focus", {
    action: "start",
    kind: "video",
    taskTitle: longTitle,
    clientRequestId: `today-v2-bilingual-${crypto.randomUUID()}`,
  });
  assert.equal(started.ok, true, "the bilingual focus task starts on the dedicated QA account");
  const sessionId = started.payload.session.id;
  try {
    for (const theme of ["cream", "night"]) {
      const themeResult = await first.evaluate(async ({ csrfToken, theme }) => {
        const response = await fetch("/api/prefs", {
          method: "PATCH",
          headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
          body: JSON.stringify({ theme }),
        });
        return response.ok;
      }, { csrfToken: csrf, theme });
      assert.equal(themeResult, true, `${theme} theme is applied for the text stress case`);
      for (const width of [360, 390]) {
        await first.setViewport({ width, height: 844, deviceScaleFactor: 1 });
        await reloadWithRunningFocus();
        const layout = await first.evaluate(() => {
          const focus = document.querySelector(".today-focus");
          const title = focus?.querySelector('section[aria-label="Focus session"] p[dir="auto"]');
          const pause = [...(focus?.querySelectorAll("button") ?? [])].find((button) => button.textContent.includes("Pause"));
          return {
            noOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
            taskText: title?.innerText ?? "",
            pauseExists: !!pause,
            pauseWidth: pause?.getBoundingClientRect().width ?? 0,
          };
        });
        assert.equal(layout.noOverflow, true, `${theme} has no horizontal overflow at ${width}px`);
        assert.ok(layout.taskText.includes("English assessment preparation"), `${theme} preserves long bilingual task text at ${width}px`);
        assert.equal(layout.pauseExists, true, `${theme} keeps the focus action available at ${width}px`);
        assert.ok(layout.pauseWidth > 0, `${theme} renders the Pause action at ${width}px`);
      }
    }
  } finally {
    await request(second, "/api/focus", { action: "discard", expectedSessionId: sessionId });
    await first.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
    await first.goto(`${base}/today`, { waitUntil: "networkidle0" });
  }
  console.log("PASS F04 bilingual Persian/English task text in Cream and Night at 360px and 390px.");
}

async function verifyContextualRecommendations() {
  if (captureContextual) {
    if (!originalTheme) originalTheme = await first.evaluate(async () => (await fetch("/api/prefs")).json());
    await first.evaluate(async (csrfToken) => {
      await fetch("/api/prefs", {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
        body: JSON.stringify({ theme: "cream" }),
      });
    }, csrf);
    await first.reload({ waitUntil: "networkidle0" });
  }
  const cases = [
    ["video", "post-learning"],
    ["tests", "post-tests"],
    ["review", "post-review"],
    ["analysis", "post-analysis"],
    ["forge", "post-forge"],
    ["other", "post-other"],
  ];
  const completionRecommendationId = async () => await first.$eval(
    ".today-focus [data-reason-code='confirmed-focus-completion']",
    (element) => element.getAttribute("data-action-id"),
  ).catch(() => null);
  const startFromToday = async (kind) => {
    await first.waitForSelector("#focus-start:not(:disabled)", { timeout: 5_000 });
    await first.evaluate((selectedKind) => {
      const details = document.querySelector(".today-focus details");
      if (details) details.open = true;
      const option = [...document.querySelectorAll(".today-focus details button[aria-pressed]")]
        .find((button) => button.textContent.trim().toLowerCase() === selectedKind);
      option?.click();
    }, kind);
    await first.click("#focus-start");
    try {
      await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });
    } catch (cause) {
      const diagnostic = await first.evaluate(async () => ({
        state: await (await fetch("/api/focus")).json(),
        text: document.querySelector(".today-focus")?.innerText,
        startDisabled: document.querySelector("#focus-start")?.disabled,
      }));
      throw new Error(`Today ${kind} Start did not persist: ${JSON.stringify(diagnostic)}`, { cause });
    }
    return (await focusState(first)).session;
  };
  const dismissRecommendation = async () => {
    await first.evaluate(() => {
      const button = [...document.querySelectorAll(".today-focus [aria-label='Archie recommendation'] button")]
        .find((candidate) => candidate.textContent.trim() === "Dismiss");
      button?.click();
    });
    await first.waitForFunction(() => !document.querySelector(".today-focus [data-reason-code='confirmed-focus-completion']"), { timeout: 3_000 });
  };

  assert.equal((await focusState(first)).session, null, "contextual completion checks start with an idle session");
  for (const [kind, expectedAction] of cases) {
    const started = await startFromToday(kind);
    await first.evaluate(() => {
      const button = [...document.querySelectorAll(".today-focus button")]
        .find((candidate) => candidate.textContent.trim().startsWith("Finish"));
      button?.click();
    });
    await first.waitForSelector(`.today-focus [data-action-id='${expectedAction}']`, { timeout: 5_000 });
    const session = (await focusState(first)).session;
    assert.equal(session, null, `${kind} completion leaves no open session`);
    assert.equal((await first.$$(`.today-focus [data-action-id='${expectedAction}']`)).length, 1, `${kind} completion is shown once`);
    if (kind === "video") {
      const actionText = await first.$eval(`.today-focus [data-action-id='${expectedAction}']`, (element) => element.textContent ?? "");
      const receipt = (await request(first, `/api/focus?sessionId=${encodeURIComponent(started.id)}`)).payload.completion;
      assert.equal(receipt?.sessionId, started.id, "the suggestion follows the exact persisted completion receipt");
      assert.ok(actionText.includes(`Recorded session: Video · ${receipt.minutes} min recorded.`), "the suggestion reports the persisted kind and duration");
      assert.equal(actionText.includes("Linked task marked complete."), receipt.taskAutoCompleted, "the suggestion reports linked-task completion only when persisted");
      await captureContextualState("completion-video-desktop");
      await first.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
      const mobileLayout = await first.evaluate(() => ({
        noOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        recommendationVisible: !!document.querySelector('.today-focus [data-action-id="post-learning"]'),
      }));
      assert.equal(mobileLayout.noOverflow, true, "the completion suggestion has no horizontal overflow on mobile");
      assert.equal(mobileLayout.recommendationVisible, true);
      await captureContextualState("completion-video-mobile-390x844");
      await first.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
    }
    await dismissRecommendation();
  }

  await startFromToday("other");
  const discardDialog = new Promise((resolve) => first.once("dialog", (dialog) => void dialog.accept().then(resolve)));
  await first.click('.today-focus button[title="Discard session"]');
  await discardDialog;
  await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session === null, { timeout: 5_000 });
  assert.equal(await completionRecommendationId(), null, "ordinary discard does not create a completion suggestion");

  const autoCompleted = await startFromToday("video");
  await qaRun.fixtures.backdateFocusSession(autoCompleted.id, 26);
  await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await first.waitForSelector(".today-focus [data-action-id='post-learning']", { timeout: 10_000 });
  const exactReceipt = await request(first, `/api/focus?sessionId=${encodeURIComponent(autoCompleted.id)}`);
  assert.equal(exactReceipt.payload.completion?.sessionId, autoCompleted.id, "the automatic 25-minute block has an exact persisted completion receipt");
  assert.equal((await first.$$('.today-focus [data-action-id="post-learning"]')).length, 1, "automatic completion retries do not duplicate the suggestion");
  await dismissRecommendation();

  const discardCompleted = await startFromToday("tests");
  await qaRun.fixtures.backdateFocusSession(discardCompleted.id, 26);
  const blockDiscardDialog = new Promise((resolve) => first.once("dialog", (dialog) => void dialog.accept().then(resolve)));
  await first.click('.today-focus button[title="Discard session"]');
  await blockDiscardDialog;
  await first.waitForSelector(".today-focus [data-action-id='post-tests']", { timeout: 5_000 });
  assert.equal((await focusState(first)).session, null, "discard at the completed-block boundary records and ends the block");

  const oldReceipt = await request(first, `/api/focus?sessionId=${encodeURIComponent(discardCompleted.id)}`);
  assert.equal(oldReceipt.payload.completion?.sessionId, discardCompleted.id, "a completed discard can be reconciled by its exact session ID");
  const newSession = await request(second, "/api/focus", { action: "start", kind: "review", clientRequestId: `today-v2-r2-replacement-${crypto.randomUUID()}` });
  assert.equal(newSession.ok, true);
  await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });
  await first.waitForFunction(() => {
    const recommendation = document.querySelector(".today-focus [aria-label='Archie recommendation']");
    return recommendation?.getAttribute("data-action-id") === "focus-running" &&
      recommendation?.getAttribute("data-reason-code") === "active-session";
  }, { timeout: 5_000 });
  assert.equal(await completionRecommendationId(), null, "a newer session suppresses the prior completion suggestion");
  await request(second, "/api/focus", { action: "discard" });
  await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session === null, { timeout: 5_000 });

  await startFromToday("video");
  const cleanupDialog = new Promise((resolve) => first.once("dialog", (dialog) => void dialog.accept().then(resolve)));
  await first.click('.today-focus button[title="Discard session"]');
  await cleanupDialog;
  await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session === null, { timeout: 5_000 });
  await first.reload({ waitUntil: "networkidle0" });
  assert.equal(await completionRecommendationId(), null, "a reload does not replay an old completion prompt");

  await first.goto(`${base}/focus`, { waitUntil: "networkidle0" });
  await first.click("main button.btn-primary");
  await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });
  await first.click("main button.btn-ghost");
  await first.waitForFunction(() => location.pathname === "/today", { timeout: 8_000 });
  await first.waitForSelector('.today-focus [data-action-id="post-learning"]', { timeout: 5_000 });
  console.log("PASS contextual focus guidance: six kinds, manual completion, ordinary discard, 25-minute completion, block discard, stale suppression, and fullscreen handoff.");
}

async function verifyKeyboardAndQuickActions() {
  const disclosures = [
    ".today-focus details > summary",
    ".today-core details > summary",
    ".today-rewards > summary",
    ".today-safety > summary",
    ".today-close > summary",
  ];
  for (const selector of disclosures) {
    await first.$eval(selector, (element) => element.focus());
    await first.keyboard.press("Space");
    await first.waitForFunction((sel) => document.querySelector(sel)?.parentElement.open === true, { timeout: 3_000 }, selector);
    assert.equal((await focusState(first)).session, null, `${selector} Space expands natively without starting focus`);
    await first.keyboard.press("Space");
    await first.waitForFunction((sel) => document.querySelector(sel)?.parentElement.open === false, { timeout: 3_000 }, selector);
  }

  await first.$eval(".today-focus button.btn-primary", (element) => element.focus());
  await first.keyboard.press("s");
  assert.equal((await focusState(first)).session, null, "a focused Start button suppresses the unrelated global S shortcut");
  await first.$eval('.today-focus a[href="/focus"]', (element) => element.focus());
  await first.keyboard.press("s");
  await first.keyboard.press("Space");
  assert.equal((await focusState(first)).session, null, "a focused link suppresses global S and timer Space shortcuts");

  await first.$eval(".today-focus details > summary", (element) => element.focus());
  await first.keyboard.press("Space");
  await first.waitForFunction(() => document.querySelector(".today-focus details")?.open === true, { timeout: 3_000 });
  await first.$eval('.today-focus details button[aria-pressed="true"]', (element) => element.focus());
  await first.keyboard.press("Space");
  assert.equal((await focusState(first)).session, null, "a native session-type button activates without starting a focus session");
  await first.$eval(".today-focus details > summary", (element) => element.focus());
  await first.keyboard.press("Space");
  await first.waitForFunction(() => document.querySelector(".today-focus details")?.open === false, { timeout: 3_000 });

  await first.evaluate(() => {
    const editor = document.createElement("div");
    editor.id = "r1-contenteditable";
    editor.contentEditable = "true";
    editor.tabIndex = 0;
    document.body.append(editor);
    editor.focus();
  });
  await first.keyboard.press("s");
  await first.keyboard.press("Space");
  assert.equal((await focusState(first)).session, null, "contenteditable suppresses global shortcuts and timer Space");
  await first.$eval("#r1-contenteditable", (element) => element.remove());

  await first.click('.today-actions button[aria-haspopup="dialog"]');
  await first.waitForSelector("dialog[open]");
  await first.$eval("dialog[open]", (dialog) => {
    const target = document.createElement("div");
    target.id = "r1-dialog-keyboard-target";
    target.tabIndex = -1;
    dialog.append(target);
    target.focus();
  });
  await first.keyboard.press("s");
  await first.keyboard.press("Space");
  assert.equal((await focusState(first)).session, null, "an open manual-entry dialog suppresses global shortcuts and timer Space");
  await first.keyboard.press("Escape");
  await first.waitForSelector("dialog[open]", { hidden: true });

  await pressOnBody(first, "t");
  await first.waitForFunction(() => document.querySelector('button[aria-controls="today-test-log"]')?.getAttribute("aria-expanded") === "true", { timeout: 3_000 });
  const correct = 'input[aria-label="Correct answers"]';
  const wrong = 'input[aria-label="Wrong answers"]';
  await first.waitForSelector(correct);
  await first.type(correct, "3");
  await first.type(wrong, "2");
  await first.click('button[aria-controls="today-test-log"]');
  await first.waitForFunction(() => document.querySelector("#today-test-log")?.hasAttribute("hidden"));
  await first.click('button[aria-controls="today-test-log"]');
  await first.waitForFunction(() => !document.querySelector("#today-test-log")?.hasAttribute("hidden"));
  assert.equal(await first.$eval(correct, (element) => element.value), "3", "test-log draft survives collapse and reopen");
  assert.equal(await first.$eval(wrong, (element) => element.value), "2", "all test-log draft fields survive collapse and reopen");

  await first.click('.today-actions button[aria-haspopup="dialog"]');
  await first.waitForSelector("dialog[open]");
  const manualMinutes = 'dialog[open] input[inputmode="numeric"]';
  await first.click(manualMinutes);
  await first.keyboard.down("Control");
  await first.keyboard.press("A");
  await first.keyboard.up("Control");
  await first.type(manualMinutes, "45");
  await first.select("dialog[open] select", "tests");
  await first.keyboard.press("Escape");
  await first.waitForSelector("dialog[open]", { hidden: true });
  await first.click('.today-actions button[aria-haspopup="dialog"]');
  await first.waitForSelector("dialog[open]");
  assert.equal(await first.$eval(manualMinutes, (element) => element.value), "45", "manual-entry draft survives closing and reopening the dialog");
  assert.equal(await first.$eval("dialog[open] select", (element) => element.value), "tests");
  await first.keyboard.press("Escape");
  await first.waitForSelector("dialog[open]", { hidden: true });

  await pressOnBody(first, "Space");
  await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });
  await new Promise((resolve) => setTimeout(resolve, 700));
  const activeRsc = rscRequests;
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  assert.equal(rscRequests, activeRsc, "local timer ticks do not refresh the server route");
  await pressOnBody(first, "Space");
  await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "paused", { timeout: 5_000 });
  await pressOnBody(first, "Space");
  await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });
  const discarded = await request(first, "/api/focus", { action: "discard" });
  assert.equal(discarded.ok, true, "the shortcut-created focus session is discardable without recording time");

  const week = await first.$eval(".today-progress [aria-label='Weekly focus distribution']", (element) => ({ text: element.innerText, days: element.querySelectorAll('[role="listitem"]').length }));
  assert.equal(week.days, 7, "Week progress renders all seven focus days");
  assert.match(week.text, /active day/);
  await first.evaluate(() => { document.body.tabIndex = -1; document.body.focus(); });
  await first.keyboard.press("Tab");
  assert.notEqual(await first.evaluate(() => document.activeElement?.tagName), "BODY", "Tab enters the page’s native keyboard focus order");
  console.log("PASS F02/F06/F07 keyboard disclosure, focus controls, Quick Actions, draft recovery, manual dialog and week detail.");
}

async function focusByText(page, selector, text) {
  const found = await page.evaluate(({ selector, text }) => {
    const element = [...document.querySelectorAll(selector)].find((candidate) => candidate.textContent.trim().toLowerCase() === text.toLowerCase());
    element?.focus();
    return !!element;
  }, { selector, text });
  assert.equal(found, true, `the ${text} control exists and receives keyboard focus`);
}

async function keyActivation(page, key) {
  await page.evaluate((code) => {
    window.__focusKeyPrevented = null;
    window.addEventListener("keydown", (event) => {
      if (event.code === code) window.__focusKeyPrevented = event.defaultPrevented;
    }, { once: true });
  }, key === "Space" ? "Space" : key);
  const before = focusPostRequests;
  await page.keyboard.press(key);
  await new Promise((resolve) => setTimeout(resolve, 150));
  return {
    defaultPrevented: await page.evaluate(() => window.__focusKeyPrevented),
    postCount: focusPostRequests - before,
  };
}

async function repeatKeyActivation(page, key) {
  const before = focusPostRequests;
  await page.evaluate((code) => {
    const event = new KeyboardEvent("keydown", {
      key: code === "Space" ? " " : code,
      code,
      bubbles: true,
      cancelable: true,
      repeat: true,
    });
    document.body.dispatchEvent(event);
    window.__focusKeyPrevented = event.defaultPrevented;
  }, key);
  await new Promise((resolve) => setTimeout(resolve, 150));
  return {
    defaultPrevented: await page.evaluate(() => window.__focusKeyPrevented),
    postCount: focusPostRequests - before,
  };
}

async function verifyFullscreenKeyboard() {
  await first.goto(`${base}/focus`, { waitUntil: "networkidle0" });
  assert.equal((await focusState(first)).session, null, "fullscreen keyboard checks start idle");

  await focusByText(first, 'main [role="group"][aria-label="Session type"] button', "Tests");
  const selectedKind = await keyActivation(first, "Space");
  assert.equal(selectedKind.defaultPrevented, false, "the global Space shortcut leaves native session-kind activation available");
  assert.equal(selectedKind.postCount, 0, "selecting a focus kind does not start a session");
  assert.equal(await first.$eval('main [role="group"][aria-label="Session type"] button[aria-pressed="true"]', (element) => element.textContent.trim()), "Tests");
  assert.equal((await focusState(first)).session, null, "the Tests selector cannot trigger global Start");

  const start = await first.$eval("main button.btn-primary", (element) => { element.focus(); return element.textContent.trim(); });
  assert.match(start, /Start/);
  const started = await keyActivation(first, "Space");
  await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });
  assert.equal(started.defaultPrevented, false, "focused Start uses native Space activation");
  assert.equal(started.postCount, 1, "focused Start sends one focus mutation");
  await first.waitForSelector("main button.btn-primary:not(:disabled)", { timeout: 5_000 });
  const repeatedStart = await repeatKeyActivation(first, "Space");
  assert.equal(repeatedStart.defaultPrevented, false, "Fullscreen Focus ignores repeated Space before preventing its default");
  assert.equal(repeatedStart.postCount, 0, "a held Space cannot pause Fullscreen Focus after Start has settled");
  assert.equal((await focusState(first)).session?.status, "running", "Fullscreen Focus remains running after a repeated Space event");

  await focusByText(first, "main button.btn-primary", "Pause");
  const paused = await keyActivation(first, "Space");
  await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "paused", { timeout: 5_000 });
  assert.equal(paused.defaultPrevented, false, "focused Pause uses native Space activation");
  assert.equal(paused.postCount, 1, "focused Pause sends one focus mutation");

  await focusByText(first, "main button.btn-primary", "Resume");
  const resumed = await keyActivation(first, "Space");
  await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });
  assert.equal(resumed.defaultPrevented, false, "focused Resume uses native Space activation");
  assert.equal(resumed.postCount, 1, "focused Resume sends one focus mutation");

  let heldPause = null;
  let resolvePause;
  const pauseHeld = new Promise((resolve) => { resolvePause = resolve; });
  await first.setRequestInterception(true);
  const holdPause = async (intercepted) => {
    const url = new URL(intercepted.url());
    if (intercepted.method() === "POST" && url.pathname === "/api/focus") {
      let payload;
      try { payload = JSON.parse(intercepted.postData() ?? "{}"); } catch { payload = {}; }
      if (payload.action === "pause" && !heldPause) {
        heldPause = intercepted;
        resolvePause();
        return;
      }
    }
    await intercepted.continue();
  };
  first.on("request", holdPause);
  try {
    const beforeRepeatedSpace = focusPostRequests;
    await first.evaluate(() => { document.body.tabIndex = -1; document.body.focus(); });
    await first.keyboard.press("Space");
    await Promise.race([pauseHeld, new Promise((_, reject) => setTimeout(() => reject(new Error("the first global Space action was not held")), 3_000))]);
    await first.keyboard.press("Space");
    assert.equal(focusPostRequests - beforeRepeatedSpace, 1, "a repeated global Space cannot start an overlapping focus mutation");
    await heldPause.continue();
    await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "paused", { timeout: 5_000 });
  } finally {
    first.off("request", holdPause);
    await first.setRequestInterception(false).catch(() => undefined);
  }
  await focusByText(first, "main button.btn-primary", "Resume");
  await keyActivation(first, "Space");
  await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });

  await focusByText(first, "main button.btn-ghost", "Finish");
  const finished = await keyActivation(first, "Space");
  await first.waitForFunction(() => location.pathname === "/today", { timeout: 8_000 });
  await first.waitForSelector('.today-focus [data-reason-code="confirmed-focus-completion"]', { timeout: 5_000 });
  assert.equal(finished.defaultPrevented, false, "focused Finish uses native Space activation");
  assert.equal(finished.postCount, 1, "focused Finish sends one focus mutation");
  assert.equal((await focusState(first)).session, null, "Finish leaves the persisted session ended");

  await focusByText(first, '.today-focus [aria-label="Archie recommendation"] button', "Dismiss");
  const dismissed = await keyActivation(first, "Space");
  await first.waitForFunction(() => !document.querySelector('.today-focus [data-reason-code="confirmed-focus-completion"]'), { timeout: 3_000 });
  assert.equal(dismissed.defaultPrevented, false, "completion Dismiss uses native Space activation");
  assert.equal(dismissed.postCount, 0, "dismissing a completion does not mutate focus state");

  await first.goto(`${base}/focus`, { waitUntil: "networkidle0" });
  await first.evaluate(() => {
    const dialog = document.createElement("dialog");
    dialog.id = "r1-focus-keyboard-dialog";
    const button = document.createElement("button");
    button.textContent = "Dialog action";
    dialog.append(button);
    document.body.append(dialog);
    dialog.showModal();
    button.focus();
  });
  const dialogAction = await keyActivation(first, "Space");
  assert.equal(dialogAction.defaultPrevented, false, "the global shortcut yields to a focused native dialog button");
  assert.equal(dialogAction.postCount, 0, "a dialog button cannot start or change focus");
  await first.keyboard.press("Escape");
  await first.waitForFunction(() => !document.querySelector("#r1-focus-keyboard-dialog")?.open, { timeout: 3_000 });
  assert.equal(new URL(first.url()).pathname, "/focus", "Escape closes a native dialog before leaving fullscreen focus");
  await first.$eval("#r1-focus-keyboard-dialog", (element) => element.remove());
  await pressOnBody(first, "Escape");
  await first.waitForFunction(() => location.pathname === "/today", { timeout: 5_000 });
  assert.equal((await focusState(first)).session, null, "the intentional global Escape exits Focus without a session mutation");

  console.log("PASS F03 fullscreen native Start, Pause, Resume, Finish, kind selection, Dismiss, dialog activation, and Escape behavior.");
}

async function completeBlockInFullscreen(kind) {
  await first.goto(`${base}/focus`, { waitUntil: "networkidle0" });
  assert.equal((await focusState(first)).session, null, `fullscreen ${kind} block starts idle`);
  const optionLabel = kind[0].toUpperCase() + kind.slice(1);
  await focusByText(first, 'main [role="group"][aria-label="Session type"] button', optionLabel);
  const selection = await keyActivation(first, "Space");
  assert.equal(selection.defaultPrevented, false, `${kind} selector uses native Space activation`);
  assert.equal(selection.postCount, 0, `${kind} selector does not mutate a session`);

  await first.$eval("main button.btn-primary", (element) => element.focus());
  const started = await keyActivation(first, "Space");
  await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });
  assert.equal(started.defaultPrevented, false, `${kind} Start uses native Space activation`);
  assert.equal(started.postCount, 1, `${kind} Start sends one mutation`);
  const session = (await focusState(first)).session;
  assert.equal(session?.kind, kind, `${kind} selection is persisted on the server`);
  const backdated = await qaRun.fixtures.backdateFocusSession(session.id, 26);
  assert.equal(backdated.rowCount, 1, `${kind} fixture is backdated to the ordinary completed-block threshold`);
  await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await first.waitForSelector('main [data-reason-code="confirmed-focus-completion"]', { timeout: 10_000 });
  const feedback = await first.$eval('main [data-reason-code="confirmed-focus-completion"]', (element) => element.innerText);
  assert.match(feedback, new RegExp(`Recorded session: ${optionLabel} · 25 min recorded\\.`), `${kind} completion reports persisted type and duration`);
  assert.equal((await focusState(first)).session, null, `${kind} completion ends the exact server session`);
  return session;
}

async function verifyFullscreenCompletionKeyboardActions() {
  await completeBlockInFullscreen("tests");
  await focusByText(first, 'main [aria-label="Archie recommendation"] button', "Log tests");
  const logTests = await keyActivation(first, "Space");
  await first.waitForFunction(() => location.pathname === "/today" && location.hash === "#tests", { timeout: 8_000 });
  assert.equal(logTests.defaultPrevented, false, "Log Tests uses native Space activation");
  assert.equal(logTests.postCount, 0, "Log Tests navigation does not mutate focus state");

  await completeBlockInFullscreen("video");
  await focusByText(first, 'main [aria-label="Archie recommendation"] a[href="/study-log"]', "Open Study Log");
  const studyLog = await keyActivation(first, "Enter");
  await first.waitForFunction(() => location.pathname === "/study-log", { timeout: 8_000 });
  assert.equal(studyLog.defaultPrevented, false, "Study Log link uses native Enter activation");
  assert.equal(studyLog.postCount, 0, "Study Log navigation does not mutate focus state");

  await completeBlockInFullscreen("review");
  await focusByText(first, 'main [aria-label="Archie recommendation"] a[href="/forge?tab=review"]', "Open review queue");
  const forgeReview = await keyActivation(first, "Enter");
  await first.waitForFunction(() => location.pathname === "/forge" && new URLSearchParams(location.search).get("tab") === "review", { timeout: 8_000 });
  assert.equal(forgeReview.defaultPrevented, false, "Forge review link uses native Enter activation");
  assert.equal(forgeReview.postCount, 0, "Forge review navigation does not mutate focus state");

  await completeBlockInFullscreen("analysis");
  await focusByText(first, 'main [aria-label="Archie recommendation"] a[href="/forge?tab=errors"]', "Open error analysis");
  const forgeErrors = await keyActivation(first, "Enter");
  await first.waitForFunction(() => location.pathname === "/forge" && new URLSearchParams(location.search).get("tab") === "errors", { timeout: 8_000 });
  assert.equal(forgeErrors.defaultPrevented, false, "Forge error-analysis link uses native Enter activation");
  assert.equal(forgeErrors.postCount, 0, "Forge error-analysis navigation does not mutate focus state");

  await completeBlockInFullscreen("other");
  await focusByText(first, 'main [aria-label="Archie recommendation"] button', "Dismiss");
  const dismissed = await keyActivation(first, "Space");
  await first.waitForFunction(() => !document.querySelector('main [data-reason-code="confirmed-focus-completion"]'), { timeout: 3_000 });
  assert.equal(dismissed.defaultPrevented, false, "fullscreen Dismiss uses native Space activation");
  assert.equal(dismissed.postCount, 0, "fullscreen Dismiss does not start or change a session");

  await completeBlockInFullscreen("other");
  await focusByText(first, 'main [aria-label="Archie recommendation"] button', "Continue studying");
  const continued = await keyActivation(first, "Space");
  await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });
  assert.equal(continued.defaultPrevented, false, "Continue Studying uses native Space activation");
  assert.equal(continued.postCount, 1, "Continue Studying starts exactly one session");
  const continuedSession = (await focusState(first)).session;
  await request(first, "/api/focus", { action: "discard", expectedSessionId: continuedSession.id });
  await first.goto(`${base}/today`, { waitUntil: "networkidle0" });
  console.log("PASS F03 native Log Tests, Study Log and Forge links, Dismiss, and Continue Studying completion actions.");
}

async function verifyStateMatrix() {
  if (captureStates) {
    originalTheme = await first.evaluate(async () => (await fetch("/api/prefs")).json());
    const theme = await first.evaluate(async (csrfToken) => {
      const response = await fetch("/api/prefs", {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
        body: JSON.stringify({ theme: "cream" }),
      });
      return response.ok;
    }, csrf);
    assert.equal(theme, true, "scenario screenshots use the Cream theme");
    await first.reload({ waitUntil: "networkidle0" });
  }
  const populated = await first.$eval(".today-command-grid", (root) => ({
    core: root.querySelector(".today-core")?.innerText ?? "",
    queue: root.querySelector(".today-queue")?.innerText ?? "",
    rewards: root.querySelector(".today-rewards")?.innerText ?? "",
  }));
  verifyState(!/No Core mission today/.test(populated.core), "the populated scenario includes Core Mission");
  verifyState(populated.queue.includes("R1 fixed review fixture"), "the populated scenario includes a fixed Study Log review");
  verifyState(populated.queue.includes("Forge cards"), "the populated scenario includes adaptive Forge reviews");
  verifyState(populated.rewards.includes("Board claimed"), "the populated scenario includes a claimed Board");
  verifyState(populated.rewards.includes("Vault ready"), "the populated scenario exposes Vault readiness independently");
  const initialAdaptiveCount = Number(populated.queue.match(/Adaptive review\s*·\s*(\d+) due/i)?.[1]);
  verifyState(Number.isFinite(initialAdaptiveCount), "the populated Learning Queue exposes its exact adaptive due count");
  await captureState("populated-fixed-review");

  const yesterday = addDaysIso(today, -1);
  const previousClose = await pool.query("SELECT id, missed_core, rules_active FROM day_closes WHERE user_id = $1 AND date = $2 LIMIT 1", [account.id, yesterday]);
  if (previousClose.rows[0]) {
    const original = { missedCore: previousClose.rows[0].missed_core, rulesActive: previousClose.rows[0].rules_active };
    const temporary = { missedCore: true, rulesActive: true };
    restoreOpenLoop = async () => {
      await qaRun.fixtures.restoreDayClose({ id: previousClose.rows[0].id, original, expectedCurrent: temporary });
    };
    await qaRun.fixtures.updateDayClose({ id: previousClose.rows[0].id, expected: original, next: temporary });
  } else {
    const id = `${qaRun.config.runId}-open-loop-${crypto.randomUUID()}`;
    restoreOpenLoop = async () => { await qaRun.fixtures.deleteDayClose(id); };
    await qaRun.fixtures.insertDayClose({ id, date: yesterday });
  }
  await first.reload({ waitUntil: "networkidle0" });
  const guidance = await first.$eval('.today-focus [aria-label="Archie recommendation"]', (element) => ({
    text: element.textContent ?? "",
    title: element.querySelector("h3")?.textContent?.trim() ?? "",
  }));
  const agendaCopy = await first.$eval(".today-agenda", (element) => element.textContent ?? "");
  verifyState(Boolean(guidance.title), "Archie exposes one contextual recommendation for the updated Open Loop state");
  verifyState(!agendaCopy.includes(guidance.title), "Daily Agenda does not repeat Archie’s recommendation");
  verifyState((await first.$eval(".today-command-grid", (element) => element.textContent ?? "")).split(guidance.title).length - 1 === 1, "the contextual recommendation appears once");
  verifyState(Boolean(await first.$(".today-coach a[href='/run']")), "Mini-run remains an optional activity outside the recommendation");
  await captureState("open-loop");
  await restoreOpenLoop();
  restoreOpenLoop = async () => {};

  const priorRest = await pool.query("SELECT json, updated_at::text AS updated_at FROM kv WHERE user_id = $1 AND key = 'rest.days'", [account.id]);
  const priorRestSnapshot = priorRest.rows[0] ?? null;
  const nextRestJson = JSON.stringify([today]);
  const nextRestUpdatedAt = new Date().toISOString();
  const expectedRest = { json: nextRestJson, updated_at: nextRestUpdatedAt };
  restoreRestDay = async () => {
    await qaRun.fixtures.restoreKv({ key: "rest.days", expectedCurrent: expectedRest, before: priorRestSnapshot });
  };
  await qaRun.fixtures.setKv({ key: "rest.days", expected: priorRestSnapshot, nextJson: nextRestJson, updatedAt: nextRestUpdatedAt });
  await first.reload({ waitUntil: "networkidle0" });
  verifyState(/Rest Day/.test(await first.$eval(".today-mode", (element) => element.innerText)), "Rest Day is shown");
  await captureState("rest-day");
  await restoreRestDay();
  restoreRestDay = async () => {};

  const changedCore = await pool.query("SELECT id, kind FROM quests WHERE user_id = $1 AND date = $2 AND kind = 'core'", [account.id, today]);
  assert.ok(changedCore.rows.length > 0, "the populated local QA account starts with a Core quest");
  restoreCore = async () => {
    for (const row of changedCore.rows) await qaRun.fixtures.restoreQuestKind({ id: row.id, original: row.kind, expectedCurrent: "side" });
  };
  for (const row of changedCore.rows) await qaRun.fixtures.setQuestKind({ id: row.id, expected: row.kind, next: "side" });
  await first.reload({ waitUntil: "networkidle0" });
  verifyState(/No Core mission today/i.test(await first.$eval(".today-core", (element) => element.innerText)), "no-Core state is shown");
  await captureState("no-core");
  await restoreCore();
  restoreCore = async () => {};

  const adaptive = await pool.query("SELECT id, due_on FROM review_cards WHERE user_id = $1 AND due_on <= $2", [account.id, today]);
  const fixed = await pool.query("SELECT id, status FROM study_log_reviews WHERE user_id = $1 AND status = 'pending' AND due_on <= $2", [account.id, today]);
  restoreQueues = async () => {
    for (const row of adaptive.rows) {
      const dueOn = row.due_on instanceof Date ? row.due_on.toISOString().slice(0, 10) : String(row.due_on).slice(0, 10);
      await qaRun.fixtures.restoreReviewCardDueOn({ id: row.id, original: dueOn, expectedCurrent: "2999-01-01" });
    }
    for (const row of fixed.rows) await qaRun.fixtures.restoreStudyLogReviewStatus({ id: row.id, original: row.status, expectedCurrent: "canceled" });
  };
  for (const row of adaptive.rows) {
    const dueOn = row.due_on instanceof Date ? row.due_on.toISOString().slice(0, 10) : String(row.due_on).slice(0, 10);
    await qaRun.fixtures.setReviewCardDueOn({ id: row.id, expected: dueOn, next: "2999-01-01" });
  }
  for (const row of fixed.rows) await qaRun.fixtures.setStudyLogReviewStatus({ id: row.id, expected: row.status, next: "canceled" });
  await first.reload({ waitUntil: "networkidle0" });
  const emptyQueue = await first.$eval(".today-queue", (element) => element.innerText);
  verifyState(/No adaptive cards are due/.test(emptyQueue), "the empty queue shows no adaptive cards due");
  verifyState(/No Study Log reviews due/.test(emptyQueue), "the empty queue shows no fixed reviews due");
  await captureState("empty-queues");
  await restoreQueues();
  restoreQueues = async () => {};
  await first.reload({ waitUntil: "networkidle0" });
  const restoredAdaptiveCount = Number((await first.$eval(".today-queue", (element) => element.innerText)).match(/Adaptive review\s*·\s*(\d+) due/i)?.[1]);
  verifyState(restoredAdaptiveCount === initialAdaptiveCount, "the state fixture restores the original adaptive queue dates");

  const weekStart = addDaysIso(today, -((new Date(`${today}T12:00:00Z`).getUTCDay() + 1) % 7));
  const weeklyFromDatabase = async () => {
    const rows = await pool.query(
      "SELECT game_day, sum(minutes)::int AS minutes FROM focus_sessions WHERE user_id = $1 AND game_day BETWEEN $2 AND $3 AND status = 'ended' GROUP BY game_day",
      [account.id, weekStart, addDaysIso(weekStart, 6)],
    );
    return { activeDays: rows.rows.filter((row) => Number(row.minutes) > 0).length, minutes: rows.rows.reduce((sum, row) => sum + Number(row.minutes), 0) };
  };
  const weeklyFromPage = async () => {
    const text = await first.$eval(".today-progress [aria-label='Weekly focus distribution']", (element) => element.innerText);
    const match = text.match(/(\d+) active days?\s*·\s*(\d+) recorded min/i);
    return match && { activeDays: Number(match[1]), minutes: Number(match[2]) };
  };
  const started = await request(second, "/api/focus", { action: "start", kind: "video", clientRequestId: `today-v2-state-${crypto.randomUUID()}` });
  verifyState(started.ok, "the disposable account starts a focus session");
  await qaRun.fixtures.backdateFocusSession(started.payload.session.id, 8);
  // Running and paused focus pages poll for session updates, so networkidle0 is not a stable
  // navigation condition. Wait for the server-rendered status instead.
  await first.reload({ waitUntil: "domcontentloaded" });
  await first.waitForFunction(() => document.querySelector(".today-focus")?.innerText.includes("Running"), { timeout: 10_000 });
  verifyState(/Running/.test(await first.$eval(".today-focus", (element) => element.innerText)), "running focus is shown");
  verifyState(JSON.stringify(await weeklyFromPage()) === JSON.stringify(await weeklyFromDatabase()), "running elapsed time is excluded from the recorded weekly chart");
  await captureState("focus-running");
  const paused = await request(second, "/api/focus", { action: "pause" });
  verifyState(paused.ok, "the disposable account pauses the focus session");
  await first.reload({ waitUntil: "domcontentloaded" });
  await first.waitForFunction(() => document.querySelector(".today-focus")?.innerText.includes("Paused"), { timeout: 10_000 });
  verifyState(/Paused/.test(await first.$eval(".today-focus", (element) => element.innerText)), "paused focus is shown");
  verifyState(JSON.stringify(await weeklyFromPage()) === JSON.stringify(await weeklyFromDatabase()), "paused elapsed time is excluded from the recorded weekly chart");
  await captureState("focus-paused");
  const discarded = await request(second, "/api/focus", { action: "discard" });
  verifyState(discarded.ok, "the disposable account cleans up the focus session");
  await first.reload({ waitUntil: "networkidle0" });
  verifyState(JSON.stringify(await weeklyFromPage()) === JSON.stringify(await weeklyFromDatabase()), "discarded focus cannot inflate weekly recorded minutes or active days");

  for (const height of [780, 844, 900]) {
    await first.setViewport({ width: 390, height, deviceScaleFactor: 1 });
    await first.reload({ waitUntil: "networkidle0" });
    await first.evaluate(() => window.scrollTo(0, 0));
    const mobile = await first.evaluate(() => {
      const focus = document.querySelector(".today-focus");
      const core = document.querySelector(".today-core");
      const actions = document.querySelector(".today-actions");
      const button = document.querySelector(".today-focus button.btn-primary");
      const rect = button?.getBoundingClientRect();
      return {
        noOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        order: focus.compareDocumentPosition(core) & Node.DOCUMENT_POSITION_FOLLOWING && core.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING,
        primaryVisible: !!rect && rect.top >= 0 && rect.bottom <= window.innerHeight,
        primaryLabel: button?.innerText.trim(),
        primaryBounds: rect ? { top: rect.top, bottom: rect.bottom } : null,
        viewportHeight: window.innerHeight,
      };
    });
    verifyState(mobile.noOverflow, `390×${height} has no horizontal overflow`);
    verifyState(mobile.order, "mobile semantic order is focus, Core, then Quick Actions");
    verifyState(mobile.primaryVisible, `primary Start action is visible at 390×${height} (${mobile.primaryLabel}; bounds ${JSON.stringify(mobile.primaryBounds)}; viewport ${mobile.viewportHeight}px)`);
  }

  await first.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
  await first.reload({ waitUntil: "networkidle0" });
  const desktopGap = await first.evaluate(() => {
    const actions = document.querySelector(".today-actions").getBoundingClientRect();
    const queue = document.querySelector(".today-queue").getBoundingClientRect();
    return queue.top - actions.bottom;
  });
  verifyState(desktopGap >= 0 && desktopGap < 48, `desktop Quick Actions has no tall queue-created gap (measured ${Math.round(desktopGap)} px)`);
  console.log(`${captureOnly ? "CAPTURED" : "PASS"} F03/F04/F08 populated, empty, Rest Day, no-Core, running/paused and responsive state matrix.`);
}

try {
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM users")).rows[0].n, 1, "the disposable database contains only the dedicated QA account");
  await first.setCookie(...cookies);
  await second.setCookie(...cookies);
  await first.goto(`${base}/today`, { waitUntil: "networkidle0", timeout: 45_000 });
  await second.goto(`${base}/today`, { waitUntil: "networkidle0", timeout: 45_000 });
  assert.equal((await focusState(second)).session, null, "the disposable QA account must be idle at suite start");

  if (testCase === "all" || testCase === "focus-sync") {
    await verifyFocusSync();
    await verifySessionMutationIdentity();
  }
  if (testCase === "all" || testCase === "concurrency") {
    await verifyIdleSessionLifecycle();
    await verifyTodayMutationSerialization();
  }
  if (testCase === "all" || testCase === "interactions") {
    await verifyKeyboardAndQuickActions();
    await verifyFullscreenKeyboard();
    await verifyFullscreenCompletionKeyboardActions();
  }
  if (testCase === "all" || testCase === "state-matrix") await verifyStateMatrix();
  if (testCase === "all" || testCase === "contextual") {
    await verifyDelayedReconciliationAndHandoff();
    await verifyDelayedAutomaticCompletion();
    await verifyPrimaryTaskProjection();
    await verifyLongBilingualTextStress();
    await verifyContextualRecommendations();
  }
} finally {
  try { await qaRun.checkBrowserGuards(); }
  finally {
    await secondContext?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
  }
}
});
