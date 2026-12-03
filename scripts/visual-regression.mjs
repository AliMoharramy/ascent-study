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
import { Pool } from "pg";
import { ensureTemporaryOnboarding, parseQaArgs, scopeQaSessionCookiesToVerifiedCaptureOrigin, validateQaBrowserCaptureUrl, withQaRun } from "./qa-isolation.mjs";
import { verifyDisposableVisualCaptureBoundary } from "./visual-capture-boundary.mjs";
import { captureReadyVisualPage, installVisualPageOverrides } from "./visual-capture.mjs";
import { appendVisualFixtureSnapshot, captureVisualFixtureSnapshot } from "./visual-fixture-snapshot.mjs";

const invocation = parseQaArgs();
const options = invocation.values;
const base = invocation.config.appBaseUrl;
const captureBase = process.env.VISUAL_CAPTURE_BASE_URL ? validateQaBrowserCaptureUrl(process.env.VISUAL_CAPTURE_BASE_URL) : base;
const update = options.update ?? false;
const chrome = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PAGES = ["/today", "/map", "/arena", "/review", "/settings"];
const THEMES = ["night", "cream"];
const DIR = path.join("tests", "visual");
const MAX_DIFF_RATIO = 0.005; // 0.5 percent of pixels, preserving the existing tolerance.
const EVIDENCE_DIR = process.env.VISUAL_EVIDENCE_DIR ? path.resolve(process.env.VISUAL_EVIDENCE_DIR) : null;
function latestBaselineCommit() {
  try {
    return execFileSync("git", ["log", "-1", "--format=%H", "--", "tests/visual"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}
const BASELINE_COMMIT = latestBaselineCommit();

function currentBlob(name) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD:" + path.posix.join("tests/visual", name)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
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
    applicationOrigin: new URL(captureBase).origin,
    applicationMode: captureBase === base ? "qa-isolated-app" : "disposable-pr-build",
    locale: "en-US",
    timezone: "Asia/Tehran",
    viewport: { width: 1280, height: 900, deviceScaleFactor: 1 },
    fixture: null,
    fixedNow: process.env.VISUAL_FIXED_NOW ?? null,
    fixtureId: process.env.VISUAL_FIXTURE_ID ?? "demo-seed-mulberry32-1405",
    fixtureSha256: process.env.VISUAL_FIXTURE_SHA256 ?? null,
    pixelmatch: { threshold: 0.12, maxDiffRatio: MAX_DIFF_RATIO },
  },
  comparisons: [],
  error: null,
};

let terminalError = null;
let captureBoundary = null;
const snapshotFile = EVIDENCE_DIR ? path.join(EVIDENCE_DIR, "fixture-transitions.json") : null;
const snapshotPool = snapshotFile ? new Pool({ connectionString: invocation.config.databaseUrl, max: 1, connectionTimeoutMillis: 10_000 }) : null;
async function snapshotFixture(label) {
  if (!snapshotPool || !snapshotFile) return;
  const snapshot = await captureVisualFixtureSnapshot(snapshotPool, {
    environmentId: invocation.config.expectedEnvironmentId,
    username: invocation.config.username,
    label,
  });
  appendVisualFixtureSnapshot(snapshotFile, snapshot);
}
try {
  if (captureBase !== base) {
    const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    captureBoundary = verifyDisposableVisualCaptureBoundary({
      runId: invocation.config.runId,
      username: invocation.config.username,
      key: invocation.config.attestationKey,
      services: [{
        role: "pr",
        url: captureBase,
        revision,
        environmentId: invocation.config.expectedEnvironmentId,
        instanceId: process.env.VISUAL_CAPTURE_APP_INSTANCE_ID ?? "",
      }],
      qaApp: {
        url: base,
        revision,
        environmentId: invocation.config.expectedEnvironmentId,
        instanceId: invocation.config.appInstanceId,
        databaseUrl: invocation.config.databaseUrl,
      },
    });
    manifest.capture.boundary = {
      services: captureBoundary.services,
      qaApp: captureBoundary.qaApp,
      verifiedAt: captureBoundary.verifiedAt,
    };
  }
  if (EVIDENCE_DIR && !/^[0-9a-f]{40}$/i.test(BASELINE_COMMIT ?? "")) throw new Error("Could not derive the committed visual baseline source from Git history.");
  await withQaRun({ env: invocation.env }, async (qaRun) => {
    await snapshotFixture("before-qa-login");
    const login = await qaRun.login();
    await snapshotFixture("after-qa-login");
    await ensureTemporaryOnboarding(qaRun);
    await snapshotFixture("after-temporary-onboarding");
    const cookies = login.cookies;
    const browserCookies = captureBase === base ? cookies : scopeQaSessionCookiesToVerifiedCaptureOrigin(cookies, captureBase, captureBoundary);
    const cookieHeader = cookies.map((cookie) => cookie.name + "=" + cookie.value).join("; ");
    await snapshotFixture("before-live-arena-warmup");
    const arenaWarmup = await qaRun.fetch("/arena", { headers: { cookie: cookieHeader } });
    if (!arenaWarmup.ok) throw new Error("Canonical synthetic arena warm-up failed (HTTP " + arenaWarmup.status + ").");
    await snapshotFixture("after-live-arena-warmup");
    const csrf = login.csrf ?? "";
    manifest.capture.fixture = {
      id: process.env.VISUAL_FIXTURE_ID ?? "demo-seed-mulberry32-1405",
      sha256: process.env.VISUAL_FIXTURE_SHA256 ?? null,
      arenaWarmup: { status: arenaWarmup.status },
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
    await qaRun.installBrowserGuard(page, captureBase === base ? {} : { captureBaseUrl: captureBase, captureBoundary });
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
    await page.emulateTimezone("Asia/Tehran");
    const localeSession = await page.target().createCDPSession();
    await localeSession.send("Emulation.setLocaleOverride", { locale: "en-US" });
    await page.setExtraHTTPHeaders({ "Accept-Language": "en-US,en;q=0.9" });
    await page.setCookie(...browserCookies);
    await installVisualPageOverrides(page, process.env.VISUAL_FIXED_NOW ?? null);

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

          const response = await page.goto(captureBase + route, { waitUntil: "domcontentloaded", timeout: 30_000 });
          if (!response || !response.ok()) throw new Error(route + " navigation failed.");
          const captured = await captureReadyVisualPage(page, theme + " " + route);
          const shotBuffer = captured.buffer;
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
            fonts: captured.fonts,
            locale: captured.locale,
            timezone: captured.timezone,
            renderedReadiness: captured.readiness,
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
  await snapshotPool?.end();
  if (EVIDENCE_DIR) {
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    manifest.capture.finishedAt = new Date().toISOString();
    manifest.error = terminalError;
    fs.writeFileSync(path.join(EVIDENCE_DIR, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  }
}
