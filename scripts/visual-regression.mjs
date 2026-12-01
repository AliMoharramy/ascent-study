// Visual regression screenshots of the main pages in both themes, compared against committed baselines.
// Requires the explicit QA isolation configuration documented in docs/qa-browser-isolation.md.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { ensureTemporaryOnboarding, parseQaArgs, withQaRun } from "./qa-isolation.mjs";

const invocation = parseQaArgs();
const options = invocation.values;
const base = invocation.config.appBaseUrl;
const update = options.update ?? false;
const chrome = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PAGES = ["/today", "/map", "/arena", "/review", "/settings"];
const THEMES = ["night", "cream"];
const DIR = path.join("tests", "visual");
const MAX_DIFF_RATIO = 0.005; // 0.5 percent of pixels, preserving the existing tolerance.
const EVIDENCE_DIR = process.env.VISUAL_EVIDENCE_DIR ? path.resolve(process.env.VISUAL_EVIDENCE_DIR) : null;
const BASELINE_COMMIT = process.env.VISUAL_BASELINE_SHA ?? "852e7980773aa9817dd14aa9af54aae4f635388c";

function currentBlob(name) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD:" + path.posix.join("tests/visual", name)], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function safeErrorMessage(error) {
  let message = error instanceof Error ? error.message : "Visual regression failed.";
  for (const secret of [invocation.config.password, invocation.config.databaseUrl, invocation.config.attestationKey]) {
    if (secret) message = message.replaceAll(secret, "[redacted]");
  }
  return message.slice(0, 500);
}

const manifest = {
  schemaVersion: 1,
  comparedCommits: {
    base: process.env.VISUAL_BASE_SHA ?? null,
    head: process.env.VISUAL_HEAD_SHA ?? null,
    testedCheckout: process.env.VISUAL_CHECKOUT_SHA ?? process.env.VISUAL_HEAD_SHA ?? null,
    baselineSource: BASELINE_COMMIT,
  },
  capture: {
    startedAt: new Date().toISOString(),
    platform: os.platform(),
    release: os.release(),
    architecture: os.arch(),
    node: process.version,
    browser: null,
    locale: "en-US",
    timezone: "Asia/Tehran",
    viewport: { width: 1280, height: 900, deviceScaleFactor: 1 },
    fixture: null,
    pixelmatch: { threshold: 0.12, maxDiffRatio: MAX_DIFF_RATIO },
  },
  comparisons: [],
  error: null,
};

let terminalError = null;
try {
  await withQaRun({ env: invocation.env }, async (qaRun) => {
    const login = await qaRun.login();
    await ensureTemporaryOnboarding(qaRun);
    const cookies = login.cookies;
    const csrf = login.csrf ?? "";
    const cookieHeader = cookies.map((cookie) => cookie.name + "=" + cookie.value).join("; ");
    manifest.capture.fixture = {
      account: qaRun.account.username,
      timezone: qaRun.account.timezone,
      rolloverHour: qaRun.account.rolloverHour,
      onboarding: "temporarily marked complete; restored by QA cleanup",
      pages: PAGES,
      themes: THEMES,
    };

    const currentPrefs = await qaRun.fetch("/api/prefs", { headers: { cookie: cookieHeader } });
    if (!currentPrefs.ok) throw new Error("Could not read the original QA theme preference (HTTP " + currentPrefs.status + ").");
    const originalTheme = (await currentPrefs.json()).theme;
    qaRun.registerCleanup("restore visual-regression theme", async (context) => {
      const restored = await context.fetch("/api/prefs", {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-csrf-token": csrf, cookie: cookieHeader },
        body: JSON.stringify({ theme: originalTheme }),
      });
      if (!restored.ok) throw new Error("Could not restore the original QA theme (HTTP " + restored.status + ").");
    });

    const browser = await puppeteer.launch({
      executablePath: chrome,
      headless: "new",
      args: ["--no-sandbox", "--force-device-scale-factor=1", "--lang=en-US"],
    });
    manifest.capture.browser = await browser.version();
    const page = await browser.newPage();
    await qaRun.installBrowserGuard(page);
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
    await page.emulateTimezone("Asia/Tehran");
    const localeSession = await page.target().createCDPSession();
    await localeSession.send("Emulation.setLocaleOverride", { locale: "en-US" });
    await page.setExtraHTTPHeaders({ "Accept-Language": "en-US,en;q=0.9" });
    await page.setCookie(...cookies);
    await page.evaluateOnNewDocument(() => {
      const style = document.createElement("style");
      style.textContent = "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}";
      document.addEventListener("DOMContentLoaded", () => document.head.appendChild(style));
    });

    let failures = 0;
    const errors = [];
    try {
      for (const theme of THEMES) {
        const prefs = await qaRun.fetch("/api/prefs", {
          method: "PATCH",
          headers: { "content-type": "application/json", "x-csrf-token": csrf, cookie: cookieHeader },
          body: JSON.stringify({ theme: theme }),
        });
        if (!prefs.ok) throw new Error("theme switch failed: " + prefs.status);
        for (const route of PAGES) {
          const name = theme + route.replaceAll("/", "-") + ".png";
          const baselinePath = path.join(DIR, name);
          const baselineExists = fs.existsSync(baselinePath);
          const evidencePaths = EVIDENCE_DIR ? {
            baseline: path.join(EVIDENCE_DIR, "baseline", name),
            actual: path.join(EVIDENCE_DIR, "actual", name),
            diff: path.join(EVIDENCE_DIR, "diff", name),
          } : null;
          if (baselineExists && evidencePaths) {
            fs.mkdirSync(path.dirname(evidencePaths.baseline), { recursive: true });
            fs.copyFileSync(baselinePath, evidencePaths.baseline);
          }

          await page.goto(base + route, { waitUntil: "domcontentloaded", timeout: 30_000 });
          await page.evaluate(async () => { await document.fonts.ready; });
          await page.waitForFunction(() => {
            const main = document.querySelector("main");
            const rect = main?.getBoundingClientRect();
            const visibleImages = [...document.images].filter((image) => {
              const bounds = image.getBoundingClientRect();
              return bounds.width > 0 && bounds.height > 0;
            });
            return document.readyState === "complete" &&
              document.fonts.status === "loaded" &&
              Boolean(main && rect && rect.width > 0 && rect.height > 0) &&
              Boolean(document.body?.innerText.trim()) &&
              visibleImages.every((image) => image.complete && image.naturalWidth > 0);
          }, { timeout: 30_000 });
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const shotBuffer = await page.screenshot({ type: "png" });
          const shot = PNG.sync.read(shotBuffer);
          if (evidencePaths) {
            fs.mkdirSync(path.dirname(evidencePaths.actual), { recursive: true });
            fs.writeFileSync(evidencePaths.actual, shotBuffer);
          }

          const record = {
            name: name,
            route: route,
            theme: theme,
            baselineExists: baselineExists,
            baselineBlobSha: baselineExists ? currentBlob(name) : null,
            actualSha256: createHash("sha256").update(shotBuffer).digest("hex"),
            status: "unresolved",
            diffPixels: null,
            totalPixels: shot.width * shot.height,
            differenceRatio: null,
            paths: evidencePaths ? {
              baseline: path.relative(EVIDENCE_DIR, evidencePaths.baseline),
              actual: path.relative(EVIDENCE_DIR, evidencePaths.actual),
              diff: path.relative(EVIDENCE_DIR, evidencePaths.diff),
            } : null,
          };
          manifest.comparisons.push(record);

          if (update) {
            fs.mkdirSync(DIR, { recursive: true });
            fs.writeFileSync(baselinePath, shotBuffer);
            record.status = "baseline-updated-explicitly";
            console.log("updated baseline " + name);
            continue;
          }
          if (!baselineExists) {
            console.error("FAIL " + name + ": baseline is missing; review and run with --update explicitly");
            record.status = "missing-baseline";
            failures += 1;
            continue;
          }

          const baseline = PNG.sync.read(fs.readFileSync(baselinePath));
          if (baseline.width !== shot.width || baseline.height !== shot.height) {
            record.status = "dimension-mismatch";
            record.baselineDimensions = { width: baseline.width, height: baseline.height };
            console.error("FAIL " + name + ": size changed (" + baseline.width + "x" + baseline.height + " → " + shot.width + "x" + shot.height + ")");
            failures += 1;
            continue;
          }
          const diff = new PNG({ width: shot.width, height: shot.height });
          const diffPixels = pixelmatch(baseline.data, shot.data, diff.data, shot.width, shot.height, { threshold: 0.12 });
          const ratio = diffPixels / (shot.width * shot.height);
          const diffBuffer = PNG.sync.write(diff);
          record.diffPixels = diffPixels;
          record.differenceRatio = ratio;
          record.status = ratio > MAX_DIFF_RATIO ? "failed" : "passed";
          if (evidencePaths) {
            fs.mkdirSync(path.dirname(evidencePaths.diff), { recursive: true });
            fs.writeFileSync(evidencePaths.diff, diffBuffer);
          }
          if (ratio > MAX_DIFF_RATIO) {
            fs.mkdirSync(path.join(DIR, "diff"), { recursive: true });
            fs.writeFileSync(path.join(DIR, "diff", name), diffBuffer);
            console.error("FAIL " + name + ": " + (ratio * 100).toFixed(2) + "% pixels differ (limit " + (MAX_DIFF_RATIO * 100) + "%) — diff saved");
            failures += 1;
          } else {
            console.log("ok   " + name + " (" + (ratio * 100).toFixed(3) + "% diff)");
          }
        }
      }
    } catch (error) {
      errors.push(error);
      throw error;
    } finally {
      try {
        await browser.close();
      } catch (error) {
        errors.push(error);
      }
      try {
        await qaRun.checkBrowserGuards();
      } catch (error) {
        errors.push(error);
      }
      if (errors.length) throw new AggregateError(errors, "Visual capture or browser guard failed.");
    }

    if (failures > 0) {
      throw new Error(failures + " visual regression failure(s). Re-run with --update only after reviewing the diffs.");
    }
    console.log("Visual regression passed");
  });
} catch (error) {
  terminalError = safeErrorMessage(error);
  throw error;
} finally {
  if (EVIDENCE_DIR) {
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    manifest.capture.finishedAt = new Date().toISOString();
    manifest.error = terminalError;
    fs.writeFileSync(path.join(EVIDENCE_DIR, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  }
}
