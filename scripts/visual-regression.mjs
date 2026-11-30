// Visual regression (#108, F-CORE-12): screenshots of the main pages in both themes, compared
// against committed baselines with pixelmatch. Requires explicit QA isolation configuration:
//   node scripts/visual-regression.mjs [--base http://127.0.0.1:3103] [--update]
// Env: QA_* isolation values and CHROME_PATH (defaults to the standard Windows Chrome install).
import fs from "node:fs";
import path from "node:path";
import puppeteer from "puppeteer-core";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { ensureTemporaryOnboarding, parseQaArgs, withQaRun } from "./qa-isolation.mjs";

const invocation = parseQaArgs();
const options = invocation.values;
await withQaRun({ env: invocation.env }, async (qaRun) => {
const base = invocation.config.appBaseUrl;
const update = options.update ?? false;
const chrome = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PAGES = ["/today", "/map", "/arena", "/review", "/settings"];
const THEMES = ["night", "cream"];
const DIR = path.join("tests", "visual");
const MAX_DIFF_RATIO = 0.005; // 0.5 % of pixels — fonts/AA hinting tolerance

const login = await qaRun.login();
await ensureTemporaryOnboarding(qaRun);
const cookies = login.cookies;
const csrf = login.csrf ?? "";
const cookieHeader = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
const currentPrefs = await qaRun.fetch("/api/prefs", { headers: { cookie: cookieHeader } });
if (!currentPrefs.ok) throw new Error(`Could not read the original QA theme preference (HTTP ${currentPrefs.status}).`);
const originalTheme = (await currentPrefs.json()).theme;
qaRun.registerCleanup("restore visual-regression theme", async (context) => {
  const restored = await context.fetch("/api/prefs", {
    method: "PATCH",
    headers: { "content-type": "application/json", "x-csrf-token": csrf, cookie: cookieHeader },
    body: JSON.stringify({ theme: originalTheme }),
  });
  if (!restored.ok) throw new Error(`Could not restore the original QA theme (HTTP ${restored.status}).`);
});

const browser = await puppeteer.launch({ executablePath: chrome, headless: "new", args: ["--no-sandbox", "--force-device-scale-factor=1"] });
const page = await browser.newPage();
await qaRun.installBrowserGuard(page);
await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
await page.setCookie(...cookies);
// deterministic frames: no animations, no caret blink
await page.evaluateOnNewDocument(() => {
  const style = document.createElement("style");
  style.textContent = "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}";
  document.addEventListener("DOMContentLoaded", () => document.head.appendChild(style));
});

let failures = 0;
try {
  for (const theme of THEMES) {
    const prefs = await qaRun.fetch("/api/prefs", { method: "PATCH", headers: { "content-type": "application/json", "x-csrf-token": csrf, cookie: cookieHeader }, body: JSON.stringify({ theme }) });
    if (!prefs.ok) throw new Error(`theme switch failed: ${prefs.status}`);
    for (const p of PAGES) {
      await page.goto(`${base}${p}`, { waitUntil: "networkidle0", timeout: 30_000 });
      await new Promise((r) => setTimeout(r, 400));
      const shot = PNG.sync.read(await page.screenshot({ type: "png" }));
      const name = `${theme}${p.replaceAll("/", "-")}.png`;
      const baselinePath = path.join(DIR, name);
      if (update) {
        fs.mkdirSync(DIR, { recursive: true });
        fs.writeFileSync(baselinePath, PNG.sync.write(shot));
        console.log(`updated baseline ${name}`);
        continue;
      }
      if (!fs.existsSync(baselinePath)) {
        console.error(`FAIL ${name}: baseline is missing; review and run with --update explicitly`);
        failures++;
        continue;
      }
      const baseline = PNG.sync.read(fs.readFileSync(baselinePath));
      if (baseline.width !== shot.width || baseline.height !== shot.height) {
        console.error(`FAIL ${name}: size changed (${baseline.width}x${baseline.height} → ${shot.width}x${shot.height})`);
        failures++;
        continue;
      }
      const diff = new PNG({ width: shot.width, height: shot.height });
      const n = pixelmatch(baseline.data, shot.data, diff.data, shot.width, shot.height, { threshold: 0.12 });
      const ratio = n / (shot.width * shot.height);
      if (ratio > MAX_DIFF_RATIO) {
        fs.mkdirSync(path.join(DIR, "diff"), { recursive: true });
        fs.writeFileSync(path.join(DIR, "diff", name), PNG.sync.write(diff));
        console.error(`FAIL ${name}: ${(ratio * 100).toFixed(2)}% pixels differ (limit ${MAX_DIFF_RATIO * 100}%) — diff saved`);
        failures++;
      } else {
        console.log(`ok   ${name} (${(ratio * 100).toFixed(3)}% diff)`);
      }
    }
  }
} finally {
  await browser.close();
  await qaRun.checkBrowserGuards();
}
if (failures > 0) {
  console.error(`${failures} visual regression failure(s). Re-run with --update only after reviewing the diffs.`);
  process.exit(1);
}
console.log("Visual regression passed");
});
