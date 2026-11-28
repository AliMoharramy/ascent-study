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
const captureOnly = args.includes("--capture-only");
const user = process.env.QA_USER ?? "demo";
const password = process.env.QA_PASSWORD ?? "demo-password-123";
const browserPath = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const host = new URL(base).hostname;
if (!(host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost"))) {
  throw new Error(`Refusing to mutate a non-local account at ${host}.`);
}
if (!(testCase === "all" || testCase === "focus-sync" || testCase === "interactions" || testCase === "state-matrix")) {
  throw new Error("--case must be all, focus-sync, interactions, or state-matrix.");
}
if (captureStates && !(captureStates === "before" || captureStates === "after")) {
  throw new Error("--capture-states must be before or after.");
}
if (captureOnly && (!captureStates || testCase !== "state-matrix")) {
  throw new Error("--capture-only requires --case state-matrix and --capture-states before|after.");
}

const pool = connectLocalAppDb();
const account = await localAccount(pool, user);
const today = gameDayForAccount(account);
const cleanupFixtures = await seedTodayVisualFixtures(pool, account.id, today);
let restoreRestDay = async () => {};
let restoreCore = async () => {};
let restoreQueues = async () => {};
let restoreOpenLoop = async () => {};
let originalTheme = null;

function addDaysIso(day, offset) {
  const date = new Date(`${day}T12:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

const login = await fetch(`${base}/api/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ username: user, password }),
});
if (!login.ok) throw new Error(`Login failed (${login.status}); seed a disposable local QA account first.`);
const cookies = login.headers.getSetCookie().map((cookie) => {
  const [pair] = cookie.split(";");
  const split = pair.indexOf("=");
  return { name: pair.slice(0, split), value: pair.slice(split + 1), url: base };
});
const csrf = cookies.find(({ name }) => name === "ascent_csrf")?.value;
const browser = await puppeteer.launch({
  executablePath: browserPath,
  headless: "new",
  args: ["--no-sandbox", "--force-device-scale-factor=1"],
});
const first = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const secondContext = await browser.createBrowserContext();
const second = await secondContext.newPage();
let rscRequests = 0;
first.on("request", (request) => {
  if (new URL(request.url()).searchParams.has("_rsc")) rscRequests += 1;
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
  if (!captureStates) return;
  const dir = path.resolve("docs/screenshots/today-v2/r1", captureStates, "scenarios");
  fs.mkdirSync(dir, { recursive: true });
  await first.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
  await first.evaluate(() => window.scrollTo(0, 0));
  await first.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true, type: "png" });
}

function verifyState(condition, message) {
  if (!captureOnly) assert.ok(condition, message);
}

async function verifyFocusSync() {
  const idle = await focusState(second);
  assert.equal(idle.session, null, "use an idle disposable QA account for this regression");
  const beforeOverview = await first.$eval(".today-overview", (element) => element.innerText);
  const beforeRecorded = Number(beforeOverview.match(/RECORDED FOCUS\s*\/\s*GOAL\s*(\d+)/i)?.[1]);
  assert.ok(Number.isFinite(beforeRecorded), "the initial Daily Overview exposes the recorded focus total");
  const beforeCore = await first.$eval(".today-core", (element) => element.innerText);
  const beforeRsc = rscRequests;

  const started = await request(second, "/api/focus", { action: "start", kind: "video", clientRequestId: `today-v2-r1-${crypto.randomUUID()}` });
  assert.equal(started.ok, true, `second browser starts a focus session (HTTP ${started.status})`);
  const sessionId = started.payload.session?.id;
  assert.ok(sessionId, "the external browser receives the server-owned session ID");

  // Backdate only the disposable local fixture to exercise a completed focus block without a 25-minute sleep.
  const backdated = await pool.query(
    "UPDATE focus_sessions SET started_at = NOW() - INTERVAL '26 minutes' WHERE id = $1 AND user_id = $2 AND status = 'running'",
    [sessionId, account.id],
  );
  assert.equal(backdated.rowCount, 1, "the local fixture contains the new running session");
  const stopped = await request(second, "/api/focus", { action: "stop" });
  assert.equal(stopped.ok, true, `second browser completes the focus session (HTTP ${stopped.status})`);
  assert.equal(stopped.payload.session?.status, "ended");
  const remote = await focusState(second);
  assert.ok(remote.todayMinutes > idle.todayMinutes, "the server recorded a completed external focus minute");

  await first.bringToFront();
  await first.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await first.waitForFunction((minutes) => {
    const text = document.querySelector(".today-overview")?.innerText ?? "";
    const recorded = Number(text.match(/RECORDED FOCUS\s*\/\s*GOAL\s*(\d+)/i)?.[1]);
    return Number.isFinite(recorded) && recorded >= minutes;
  }, { timeout: 12_000 }, remote.todayMinutes);
  const afterOverview = await first.$eval(".today-overview", (element) => element.innerText);
  const afterRecorded = Number(afterOverview.match(/RECORDED FOCUS\s*\/\s*GOAL\s*(\d+)/i)?.[1]);
  assert.ok(afterRecorded > beforeRecorded, "Daily Overview advances its server-owned recorded focus value");
  await first.waitForFunction((before) => document.querySelector(".today-core")?.innerText !== before, { timeout: 12_000 }, beforeCore);

  const afterCore = await first.$eval(".today-core", (element) => element.innerText);
  assert.notEqual(afterCore, beforeCore, "the time-based Core projection is refreshed with recorded focus");
  assert.ok(rscRequests > beforeRsc, "a server component refresh updates Daily Overview and Core Mission");
  const afterRefresh = rscRequests;
  await new Promise((resolve) => setTimeout(resolve, 1_800));
  assert.equal(rscRequests, afterRefresh, "unchanged 250 ms timer renders do not trigger refresh storms");
  console.log(`PASS F01 cross-browser completion: ${idle.todayMinutes} → ${remote.todayMinutes} minutes; overview, Core and one server projection refresh updated.`);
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
  const coachCopy = await first.$eval(".today-coach", (element) => element.textContent ?? "");
  const agendaCopy = await first.$eval(".today-agenda", (element) => element.textContent ?? "");
  const openLoop = "Yesterday's Core slipped. A small Comeback today closes the loop — never miss twice.";
  verifyState(coachCopy.includes(openLoop), "Archie remains the authoritative Open Loop recommendation");
  verifyState(!agendaCopy.includes(openLoop), "Daily Agenda does not repeat the Open Loop recommendation");
  verifyState((await first.$eval(".today-command-grid", (element) => element.textContent ?? "")).split(openLoop).length - 1 === 1, "Open Loop appears once");
  verifyState(Boolean(await first.$(".today-coach a[href='/run']")), "Mini-run access remains in Archie Coach");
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

  const started = await request(second, "/api/focus", { action: "start", kind: "video", clientRequestId: `today-v2-state-${crypto.randomUUID()}` });
  verifyState(started.ok, "the disposable account starts a focus session");
  await first.reload({ waitUntil: "networkidle0" });
  verifyState(/Running/.test(await first.$eval(".today-focus", (element) => element.innerText)), "running focus is shown");
  await captureState("focus-running");
  const paused = await request(second, "/api/focus", { action: "pause" });
  verifyState(paused.ok, "the disposable account pauses the focus session");
  await first.reload({ waitUntil: "networkidle0" });
  verifyState(/Paused/.test(await first.$eval(".today-focus", (element) => element.innerText)), "paused focus is shown");
  await captureState("focus-paused");
  const discarded = await request(second, "/api/focus", { action: "discard" });
  verifyState(discarded.ok, "the disposable account cleans up the focus session");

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
} finally {
  await restoreQueues();
  await restoreCore();
  await restoreOpenLoop();
  await restoreRestDay();
  await cleanupFixtures();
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
