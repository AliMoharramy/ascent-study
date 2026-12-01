// Capture the Today command center in both themes at representative viewport widths.
// Requires the explicit QA isolation environment described in docs/qa-browser-isolation.md:
//   node scripts/today-v2-screenshots.mjs --base http://127.0.0.1:<explicit-port> --out tests/visual/today-v2 --tag after
import fs from "node:fs";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { gameDayForAccount, seedTodayVisualFixtures } from "./today-v2-test-fixtures.mjs";
import { ensureTemporaryOnboarding, parseQaArgs, withQaRun } from "./qa-isolation.mjs";

const invocation = parseQaArgs();
const options = invocation.values;
await withQaRun({ env: invocation.env }, async (qaRun) => {
const base = invocation.config.appBaseUrl;
const out = path.resolve(options.out ?? "tests/visual/today-v2");
const tag = options.tag ?? "after";
const browserPath = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const themes = ["cream", "night"];
const viewports = [
  { width: 390, height: 780 },
  { width: 390, height: 844 },
  { width: 390, height: 900 },
  { width: 768, height: 900 },
  { width: 1280, height: 900 },
];

const pool = { query: (...args) => qaRun.query(...args), fixtures: qaRun.fixtures };
const account = qaRun.account;
await seedTodayVisualFixtures(pool, account.id, gameDayForAccount(account), { runId: qaRun.config.runId, registerCleanup: qaRun.registerCleanup });
const login = await qaRun.login();
await ensureTemporaryOnboarding(qaRun);
const cookies = login.cookies;
const csrf = login.csrf ?? "";
const cookieHeader = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
const currentPrefs = await qaRun.fetch("/api/prefs", { headers: { cookie: cookieHeader } });
if (!currentPrefs.ok) throw new Error(`Could not read the original theme preference (HTTP ${currentPrefs.status}).`);
const originalTheme = (await currentPrefs.json()).theme;
qaRun.registerCleanup("restore QA screenshot theme", async (context) => {
  const restored = await context.fetch("/api/prefs", {
    method: "PATCH",
    headers: { "content-type": "application/json", "x-csrf-token": csrf, cookie: cookieHeader },
    body: JSON.stringify({ theme: originalTheme }),
  });
  if (!restored.ok) throw new Error(`Could not restore the original QA theme (HTTP ${restored.status}).`);
});

fs.mkdirSync(path.join(out, tag), { recursive: true });
const browser = await puppeteer.launch({ executablePath: browserPath, headless: "new", args: ["--no-sandbox", "--force-device-scale-factor=1"] });
const page = await browser.newPage();
await qaRun.installBrowserGuard(page);
await page.setCookie(...cookies);
await page.evaluateOnNewDocument(() => {
  const style = document.createElement("style");
  style.textContent = "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}";
  document.addEventListener("DOMContentLoaded", () => document.head.appendChild(style));
});

let failures = 0;
try {
  for (const theme of themes) {
    const preference = await qaRun.fetch("/api/prefs", {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-csrf-token": csrf, cookie: cookieHeader },
      body: JSON.stringify({ theme }),
    });
    if (!preference.ok) throw new Error(`Could not set ${theme} theme (${preference.status}).`);

    for (const viewport of viewports) {
      await page.setViewport({ ...viewport, deviceScaleFactor: 1 });
      await page.goto(`${base}/today`, { waitUntil: "networkidle0", timeout: 45_000 });
      await new Promise((resolve) => setTimeout(resolve, 250));
      const layout = await page.evaluate(() => ({
        viewport: document.documentElement.clientWidth,
        content: document.documentElement.scrollWidth,
        height: document.documentElement.scrollHeight,
      }));
      if (layout.content > layout.viewport) failures += 1;

      const file = path.join(out, tag, `today-${theme}-${viewport.width}x${viewport.height}.png`);
      await page.screenshot({ path: file, fullPage: true, type: "png" });
      const primary = await page.evaluate(() => {
        const button = document.querySelector(".today-focus button.btn-primary");
        if (!button || button.offsetParent === null) return { visible: false, label: "missing" };
        const rect = button.getBoundingClientRect();
        return { visible: rect.top >= 0 && rect.bottom <= window.innerHeight, label: button.innerText.trim() };
      });
      console.log(`${layout.content <= layout.viewport ? "ok" : "OVERFLOW"} ${primary.visible ? "CTA-visible" : "CTA-below-fold"} ${file} (${layout.viewport}×${viewport.height}, page ${layout.height}px)`);
      if (tag === "after" && viewport.width === 390 && !primary.visible) failures += 1;
    }
  }
} finally {
  await browser.close();
  await qaRun.checkBrowserGuards();
}

if (failures) throw new Error(`${failures} screenshot check(s) failed (overflow or theme restoration).`);
});
