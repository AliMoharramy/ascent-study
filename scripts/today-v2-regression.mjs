// Reproducible, local-only browser regressions for Today V2.
// Usage: npm run test:browser:today-v2 -- --case all
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { connectLocalAppDb, gameDayForAccount, localAccount, seedTodayVisualFixtures } from "./today-v2-test-fixtures.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const base = flag("--base", process.env.QA_BASE ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const testCase = flag("--case", "all");
const captureStates = flag("--capture-states", null);
const captureScenarios = flag("--capture-scenarios", null)?.split(",").filter(Boolean) ?? null;
const captureOnly = args.includes("--capture-only");
const captureContextual = args.includes("--capture-contextual");
const user = process.env.QA_USER ?? "demo";
const password = process.env.QA_PASSWORD ?? "demo-password-123";
const browserPath = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const host = new URL(base).hostname;
if (!(host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost"))) {
  throw new Error(`Refusing to mutate a non-local account at ${host}.`);
}
if (!(testCase === "all" || testCase === "focus-sync" || testCase === "interactions" || testCase === "state-matrix" || testCase === "contextual")) {
  throw new Error("--case must be all, focus-sync, interactions, state-matrix, or contextual.");
}
if (captureStates && !(captureStates === "before" || captureStates === "after")) {
  throw new Error("--capture-states must be before or after.");
}
if (captureOnly && (!captureStates || testCase !== "state-matrix")) {
  throw new Error("--capture-only requires --case state-matrix and --capture-states before|after.");
}

const pool = connectLocalAppDb();
const account = await localAccount(pool, user);
const originalRolloverHour = account.rollover_hour;
const localHour = Number(new Intl.DateTimeFormat("en", { timeZone: account.timezone, hour: "2-digit", hourCycle: "h23" }).format(new Date()));
const testRolloverHour = (localHour + 16) % 24;
await pool.query("UPDATE users SET rollover_hour = $2 WHERE id = $1", [account.id, testRolloverHour]);
account.rollover_hour = testRolloverHour;
const today = gameDayForAccount(account);
const cleanupFixtures = await seedTodayVisualFixtures(pool, account.id, today);
let restoreRestDay = async () => {};
let restoreCore = async () => {};
let restoreQueues = async () => {};
let restoreOpenLoop = async () => {};
let restoreRollover = async () => { await pool.query("UPDATE users SET rollover_hour = $2 WHERE id = $1", [account.id, originalRolloverHour]); };
let originalTheme = null;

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
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: user, password }),
  });
  if (!login.ok) throw new Error(`Login failed (${login.status}); seed a disposable local QA account first.`);
  cookies = login.headers.getSetCookie().map((cookie) => {
    const [pair] = cookie.split(";");
    const split = pair.indexOf("=");
    return { name: pair.slice(0, split), value: pair.slice(split + 1), url: base };
  });
  csrf = cookies.find(({ name }) => name === "ascent_csrf")?.value;
  browser = await puppeteer.launch({
    executablePath: browserPath,
    headless: "new",
    args: ["--no-sandbox", "--force-device-scale-factor=1"],
  });
  first = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  secondContext = await browser.createBrowserContext();
  second = await secondContext.newPage();
} catch (error) {
  await restoreRollover();
  await cleanupFixtures();
  await secondContext?.close().catch(() => undefined);
  await browser?.close().catch(() => undefined);
  await pool.end();
  throw error;
}
let rscRequests = 0;
let focusGetRequests = 0;
first.on("request", (request) => {
  if (new URL(request.url()).searchParams.has("_rsc")) rscRequests += 1;
  if (request.method() === "GET" && new URL(request.url()).pathname === "/api/focus") focusGetRequests += 1;
});

async function request(page, path, body) {
  return await page.evaluate(async ({ path, body, csrfToken }) => {
    const response = await fetch(path, {
      method: body ? "POST" : "GET",
      credentials: "same-origin",
      headers: body ? { "content-type": "application/json", "x-csrf-token": csrfToken } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { ok: response.ok, status: response.status, payload: await response.json() };
  }, { path, body, csrfToken: csrf });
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
  const readCoreProgress = async () => Number((await first.$eval(".today-core", (element) => element.innerText)).match(/Core progress\s*(\d+(?:\.\d+)?)\s*\//i)?.[1]);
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

  async function finishExternalBlock(label) {
    const started = await request(second, "/api/focus", { action: "start", kind: "video", clientRequestId: `today-v2-r2-${label}-${crypto.randomUUID()}` });
    assert.equal(started.ok, true, `second browser starts an external focus session (HTTP ${started.status})`);
    const sessionId = started.payload.session?.id;
    assert.ok(sessionId, "the external browser receives the server-owned session ID");
    const backdated = await pool.query(
      "UPDATE focus_sessions SET started_at = NOW() - INTERVAL '26 minutes' WHERE id = $1 AND user_id = $2 AND status = 'running'",
      [sessionId, account.id],
    );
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
      await pool.query("UPDATE focus_sessions SET started_at = NOW() - INTERVAL '8 minutes' WHERE id = $1 AND user_id = $2", [nextSession.id, account.id]);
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
    await first.waitForFunction((value) => {
      const text = document.querySelector(".today-overview")?.innerText ?? "";
      return Number(text.match(/RECORDED FOCUS\s*\/\s*GOAL\s*(\d+)/i)?.[1]) === value;
    }, { timeout: 12_000 }, expected.recorded);
    await first.waitForFunction((value) => {
      const text = document.querySelector(".today-core")?.innerText ?? "";
      return Number(text.match(/Core progress\s*(\d+(?:\.\d+)?)\s*\//i)?.[1]) === value;
    }, { timeout: 12_000 }, expected.core);
    assert.equal(await readOverview(), expected.recorded, "Daily Overview equals persisted completed-session minutes");
    assert.equal(await readCoreProgress(), expected.core, "Core Mission equals the server's refreshed quest progress");
    assert.deepEqual(await readWeek(), expectedWeek, "weekly totals and active days equal completed sessions only");
    assert.ok(expected.recorded > beforeRecorded, "completed external focus advances persisted recorded progress");
    assert.ok(expected.core > beforeCore, "completed external focus advances the server-owned Core projection");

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

async function verifyContextualRecommendations() {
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
    await first.evaluate((selectedKind) => {
      const details = document.querySelector(".today-focus details");
      if (details) details.open = true;
      const option = [...document.querySelectorAll(".today-focus details button[aria-pressed]")]
        .find((button) => button.textContent.trim().toLowerCase() === selectedKind);
      option?.click();
    }, kind);
    await first.click("#focus-start");
    await first.waitForFunction(async () => (await (await fetch("/api/focus")).json()).session?.status === "running", { timeout: 5_000 });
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
    await startFromToday(kind);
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
      assert.match(actionText, /session was saved/i, "the suggestion follows a persisted completion receipt");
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
  await pool.query("UPDATE focus_sessions SET started_at = NOW() - INTERVAL '26 minutes' WHERE id = $1 AND user_id = $2", [autoCompleted.id, account.id]);
  await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await first.waitForSelector(".today-focus [data-action-id='post-learning']", { timeout: 10_000 });
  const exactReceipt = await request(first, `/api/focus?sessionId=${encodeURIComponent(autoCompleted.id)}`);
  assert.equal(exactReceipt.payload.completion?.sessionId, autoCompleted.id, "the automatic 25-minute block has an exact persisted completion receipt");
  assert.equal((await first.$$('.today-focus [data-action-id="post-learning"]')).length, 1, "automatic completion retries do not duplicate the suggestion");
  await dismissRecommendation();

  const discardCompleted = await startFromToday("tests");
  await pool.query("UPDATE focus_sessions SET started_at = NOW() - INTERVAL '26 minutes' WHERE id = $1 AND user_id = $2", [discardCompleted.id, account.id]);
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
    await pool.query("UPDATE day_closes SET missed_core = TRUE, rules_active = TRUE WHERE id = $1", [previousClose.rows[0].id]);
    restoreOpenLoop = async () => {
      await pool.query("UPDATE day_closes SET missed_core = $2, rules_active = $3 WHERE id = $1", [previousClose.rows[0].id, previousClose.rows[0].missed_core, previousClose.rows[0].rules_active]);
    };
  } else {
    const id = `today-v2-r1-open-loop-${crypto.randomUUID()}`;
    await pool.query(
      `INSERT INTO day_closes (id, user_id, date, core_tier, penalty_total, standard_day, seed_day, missed_core, shield_used, life_event, rules_active, json, created_at)
       VALUES ($1, $2, $3, NULL, 0, FALSE, FALSE, TRUE, FALSE, FALSE, TRUE, '{}', NOW())`,
      [id, account.id, yesterday],
    );
    restoreOpenLoop = async () => { await pool.query("DELETE FROM day_closes WHERE id = $1", [id]); };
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

  const priorRest = await pool.query("SELECT json FROM kv WHERE user_id = $1 AND key = 'rest.days'", [account.id]);
  await pool.query(
    `INSERT INTO kv (user_id, key, json, updated_at) VALUES ($1, 'rest.days', $2, NOW())
     ON CONFLICT (user_id, key) DO UPDATE SET json = EXCLUDED.json, updated_at = NOW()`,
    [account.id, JSON.stringify([today])],
  );
  restoreRestDay = async () => {
    if (priorRest.rows[0]) {
      await pool.query("UPDATE kv SET json = $2, updated_at = NOW() WHERE user_id = $1 AND key = 'rest.days'", [account.id, priorRest.rows[0].json]);
    } else {
      await pool.query("DELETE FROM kv WHERE user_id = $1 AND key = 'rest.days'", [account.id]);
    }
  };
  await first.reload({ waitUntil: "networkidle0" });
  verifyState(/Rest Day/.test(await first.$eval(".today-mode", (element) => element.innerText)), "Rest Day is shown");
  await captureState("rest-day");
  await restoreRestDay();
  restoreRestDay = async () => {};

  const changedCore = await pool.query("UPDATE quests SET kind = 'side' WHERE user_id = $1 AND date = $2 AND kind = 'core' RETURNING id", [account.id, today]);
  assert.ok(changedCore.rowCount > 0, "the populated local QA account starts with a Core quest");
  restoreCore = async () => {
    await pool.query("UPDATE quests SET kind = 'core' WHERE id = ANY($1::text[])", [changedCore.rows.map((row) => row.id)]);
  };
  await first.reload({ waitUntil: "networkidle0" });
  verifyState(/No Core mission today/i.test(await first.$eval(".today-core", (element) => element.innerText)), "no-Core state is shown");
  await captureState("no-core");
  await restoreCore();
  restoreCore = async () => {};

  const adaptive = await pool.query("SELECT id, due_on FROM review_cards WHERE user_id = $1 AND due_on <= $2", [account.id, today]);
  await pool.query("UPDATE review_cards SET due_on = $3 WHERE user_id = $1 AND due_on <= $2", [account.id, today, "2999-01-01"]);
  const fixed = await pool.query("UPDATE study_log_reviews SET status = 'canceled' WHERE user_id = $1 AND status = 'pending' AND due_on <= $2 RETURNING id", [account.id, today]);
  restoreQueues = async () => {
    for (const row of adaptive.rows) {
      const dueOn = row.due_on instanceof Date ? row.due_on.toISOString().slice(0, 10) : String(row.due_on).slice(0, 10);
      await pool.query("UPDATE review_cards SET due_on = $2 WHERE id = $1", [row.id, dueOn]);
    }
    for (const row of fixed.rows) await pool.query("UPDATE study_log_reviews SET status = 'pending' WHERE id = $1", [row.id]);
  };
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
  await pool.query("UPDATE focus_sessions SET started_at = NOW() - INTERVAL '8 minutes' WHERE id = $1 AND user_id = $2", [started.payload.session.id, account.id]);
  await first.reload({ waitUntil: "networkidle0" });
  verifyState(/Running/.test(await first.$eval(".today-focus", (element) => element.innerText)), "running focus is shown");
  verifyState(JSON.stringify(await weeklyFromPage()) === JSON.stringify(await weeklyFromDatabase()), "running elapsed time is excluded from the recorded weekly chart");
  await captureState("focus-running");
  const paused = await request(second, "/api/focus", { action: "pause" });
  verifyState(paused.ok, "the disposable account pauses the focus session");
  await first.reload({ waitUntil: "networkidle0" });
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
      };
    });
    verifyState(mobile.noOverflow, `390×${height} has no horizontal overflow`);
    verifyState(mobile.order, "mobile semantic order is focus, Core, then Quick Actions");
    verifyState(mobile.primaryVisible, `primary Start action is visible at 390×${height}`);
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
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM users")).rows[0].n, 1, "use the single-account disposable local demo database");
  await first.setCookie(...cookies);
  await second.setCookie(...cookies);
  await first.goto(`${base}/today`, { waitUntil: "networkidle0", timeout: 45_000 });
  await second.goto(`${base}/today`, { waitUntil: "networkidle0", timeout: 45_000 });
  assert.equal((await focusState(second)).session, null, "the disposable QA account must be idle at suite start");

  if (testCase === "all" || testCase === "focus-sync") await verifyFocusSync();
  if (testCase === "all" || testCase === "interactions") await verifyKeyboardAndQuickActions();
  if (testCase === "all" || testCase === "state-matrix") await verifyStateMatrix();
  if (testCase === "all" || testCase === "contextual") await verifyContextualRecommendations();
} finally {
  await restoreQueues();
  await restoreCore();
  await restoreOpenLoop();
  await restoreRestDay();
  await cleanupFixtures();
  await restoreRollover();
  if (originalTheme?.theme) {
    await first.evaluate(async ({ csrfToken, theme }) => {
      await fetch("/api/prefs", {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
        body: JSON.stringify({ theme }),
      });
    }, { csrfToken: csrf, theme: originalTheme.theme }).catch(() => undefined);
  }
  const open = await focusState(second).catch(() => null);
  if (open?.session) await request(second, "/api/focus", { action: "discard" }).catch(() => null);
  await secondContext.close();
  await browser.close();
  await pool.end();
}
