import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";

const OUT = path.resolve(process.env.VISUAL_EVIDENCE_DIR ?? "visual-baseline-reconciliation");
const BASE_SHA = process.env.VISUAL_BASE_SHA ?? "";
const HEAD_SHA = process.env.VISUAL_HEAD_SHA ?? "";
const FIXED_NOW = process.env.VISUAL_FIXED_NOW ?? "";
const FIXED_NOW_MS = Date.parse(FIXED_NOW);
const APPROVED_BASE_SHA = "99ad72ed147d59cf1264988cdb47bec81b6a7cff";
const BASE_URLS = {
  main: process.env.VISUAL_MAIN_URL ?? "",
  pr: process.env.VISUAL_PR_URL ?? "",
};
const ACCOUNT = {
  username: process.env.VISUAL_ACCOUNT_USERNAME ?? "",
  password: process.env.VISUAL_ACCOUNT_PASSWORD ?? "",
};
const CHROME = process.env.CHROME_PATH;
const TIMEZONE = "Asia/Tehran";
const LOCALE = "en-US";
const MAX_DIFF_RATIO = 0.005;
const PAGES = ["/today", "/map", "/arena", "/review", "/settings"];
const THEMES = ["night", "cream"];
const NAMES = THEMES.flatMap((theme) => PAGES.map((route) => theme + route.replaceAll("/", "-") + ".png"));
const BASELINE_REVIEW = {
  "night-today.png": { classification: "APPROVED_HISTORICAL_UI_CHANGE", region: "The full Today page: the V1 headline/content is replaced by the Today V2 overview, focus, and agenda cards.", reason: "Approved base and PR show the same accepted Today V2 redesign; the committed image is the older V1 page.", proposal: "Propose this current capture as a replacement after reviewer approval." },
  "cream-today.png": { classification: "APPROVED_HISTORICAL_UI_CHANGE", region: "The full Today page: the V1 headline/content is replaced by the Today V2 overview, focus, and agenda cards.", reason: "Approved base and PR show the same accepted Today V2 redesign; the committed image is the older V1 page.", proposal: "Propose this current capture as a replacement after reviewer approval." },
  "night-map.png": { classification: "FIXTURE_STATE_DIFFERENCE", region: "Day/progress header and cleared-node progress badges.", reason: "Current synthetic data shows day 12/167 and three cleared nodes; the old image shows day 6/175 with no cleared nodes. Main and PR match.", proposal: "Propose the current capture only if this synthetic demo fixture is approved as the canonical baseline state." },
  "cream-map.png": { classification: "FIXTURE_STATE_DIFFERENCE", region: "Day/progress header and cleared-node progress badges.", reason: "Current synthetic data shows day 12/167 and three cleared nodes; the old image shows day 6/175 with no cleared nodes. Main and PR match.", proposal: "Propose the current capture only if this synthetic demo fixture is approved as the canonical baseline state." },
  "night-arena.png": { classification: "FIXTURE_STATE_DIFFERENCE", region: "Day/week status, duel and boss counters, reward balance, and weekly duel summary.", reason: "Current synthetic data has a settled week-two duel and different progress from the old day-six fixture. Main and PR agree after identical disposable arena warm-up.", proposal: "Propose the normalized post-settlement capture only if this synthetic demo fixture is approved as the canonical baseline state." },
  "cream-arena.png": { classification: "FIXTURE_STATE_DIFFERENCE", region: "Day/week status, duel and boss counters, reward balance, and weekly duel summary.", reason: "Current synthetic data has a settled week-two duel and different progress from the old day-six fixture. Main and PR agree after identical disposable arena warm-up.", proposal: "Propose the normalized post-settlement capture only if this synthetic demo fixture is approved as the canonical baseline state." },
  "night-review.png": { classification: "FIXTURE_STATE_DIFFERENCE", region: "Review queue, active quest card, preparation checklist, and target progress.", reason: "The current synthetic fixture shows a discrete-math quest, phone/desk prep, and 50/120 progress; the old image shows a different quest, bag/water prep, and 0/120. Main and PR match.", proposal: "Propose this current capture only if this synthetic demo fixture is approved as the canonical baseline state." },
  "cream-review.png": { classification: "FIXTURE_STATE_DIFFERENCE", region: "Review queue, active quest card, preparation checklist, and target progress.", reason: "The current synthetic fixture shows a discrete-math quest, phone/desk prep, and 50/120 progress; the old image shows a different quest, bag/water prep, and 0/120. Main and PR match.", proposal: "Propose this current capture only if this synthetic demo fixture is approved as the canonical baseline state." },
  "night-settings.png": { classification: "APPROVED_HISTORICAL_UI_CHANGE", region: "Nightly backup/restore guidance and Move all data archive format and actions.", reason: "Current approved base and PR show encrypted backup guidance and verified JSON archive controls; the old image shows older backup and .db transfer copy.", proposal: "Propose this current capture as a replacement after reviewer approval of the backup and transfer copy." },
  "cream-settings.png": { classification: "APPROVED_HISTORICAL_UI_CHANGE", region: "Nightly backup/restore guidance and Move all data archive format and actions.", reason: "Current approved base and PR show encrypted backup guidance and verified JSON archive controls; the old image shows older backup and .db transfer copy.", proposal: "Propose this current capture as a replacement after reviewer approval of the backup and transfer copy." },
};
const manifest = {
  schemaVersion: 1,
  comparedCommits: { approvedBase: BASE_SHA, prHead: HEAD_SHA, baselineSource: "852e7980773aa9817dd14aa9af54aae4f635388c" },
  environment: {
    os: os.platform(),
    osRelease: os.release(),
    osArchitecture: os.arch(),
    osDescription: os.platform() === "linux" && fs.existsSync("/etc/os-release")
      ? (fs.readFileSync("/etc/os-release", "utf8").match(/^PRETTY_NAME="?(.+?)"?$/m) ?? [])[1] ?? null
      : null,
    node: process.version,
    browser: null,
    locale: LOCALE,
    timezone: TIMEZONE,
    viewport: { width: 1280, height: 900, deviceScaleFactor: 1 },
    fixedNow: process.env.VISUAL_FIXED_NOW ?? null,
    postgresImage: process.env.VISUAL_POSTGRES_IMAGE ?? null,
    fixtureId: "demo-seed-mulberry32-1405",
    fixtureSha256: process.env.VISUAL_FIXTURE_SHA256 ?? null,
    account: "synthetic demo account; credentials excluded",
    themes: THEMES,
    routes: PAGES,
    pixelmatch: { threshold: 0.12, maxDiffRatio: MAX_DIFF_RATIO },
    fonts: [],
  },
  captures: [],
  comparisons: [],
  error: null,
};

function validateLoopbackBase(label, value, expectedPort) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(label + " must be an explicit loopback URL.");
  }
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || parsed.port !== String(expectedPort) ||
      parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password || value.trim() !== value) {
    throw new Error(label + " must use its dedicated 127.0.0.1 port.");
  }
  return parsed;
}

function safeError(error) {
  let message = error instanceof Error ? error.message : "Visual revision capture failed.";
  for (const secret of [ACCOUNT.password, BASE_URLS.main, BASE_URLS.pr]) {
    if (secret) message = message.replaceAll(secret, "[redacted]");
  }
  return message.slice(0, 500);
}

function mkdirFor(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
}

function writePng(relativePath, buffer) {
  const fullPath = path.join(OUT, relativePath);
  mkdirFor(fullPath);
  fs.writeFileSync(fullPath, buffer);
  return relativePath;
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function readPng(relativePath) {
  return PNG.sync.read(fs.readFileSync(path.join(OUT, relativePath)));
}

function compareFiles(label, leftPath, rightPath, diffPath) {
  const left = readPng(leftPath);
  const right = readPng(rightPath);
  if (left.width !== right.width || left.height !== right.height) {
    return { label: label, left: leftPath, right: rightPath, diff: null, dimensionsMatch: false, ratio: null, diffPixels: null };
  }
  const diff = new PNG({ width: left.width, height: left.height });
  const changed = pixelmatch(left.data, right.data, diff.data, left.width, left.height, { threshold: 0.12 });
  const output = PNG.sync.write(diff);
  writePng(diffPath, output);
  return {
    label: label,
    left: leftPath,
    right: rightPath,
    diff: diffPath,
    dimensionsMatch: true,
    diffPixels: changed,
    totalPixels: left.width * left.height,
    ratio: changed / (left.width * left.height),
  };
}

async function signIn(base) {
  const response = await fetch(new URL("/api/auth/login", base.origin), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(ACCOUNT),
    redirect: "error",
  });
  if (!response.ok) throw new Error("Synthetic account sign-in failed (HTTP " + response.status + ").");
  const cookies = response.headers.getSetCookie().map((entry) => {
    const pair = entry.split(";", 1)[0];
    const separator = pair.indexOf("=");
    return { name: pair.slice(0, separator), value: pair.slice(separator + 1), url: base.origin };
  });
  const csrf = cookies.find((cookie) => cookie.name === "ascent_csrf")?.value;
  if (!csrf || !cookies.some((cookie) => cookie.name === "ascent_session")) {
    throw new Error("Synthetic account sign-in did not return the expected session cookies.");
  }
  return { cookies: cookies, csrf: csrf, cookieHeader: cookies.map((cookie) => cookie.name + "=" + cookie.value).join("; ") };
}

async function setTheme(base, session, theme) {
  const response = await fetch(new URL("/api/prefs", base.origin), {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      "x-csrf-token": session.csrf,
      cookie: session.cookieHeader,
    },
    body: JSON.stringify({ theme: theme }),
    redirect: "error",
  });
  if (!response.ok) throw new Error("Could not set " + theme + " theme (HTTP " + response.status + ").");
}

async function warmUpArena(base, session, revision) {
  const response = await fetch(new URL("/arena", base.origin), {
    headers: { cookie: session.cookieHeader },
    redirect: "error",
  });
  if (!response.ok) throw new Error(revision + " synthetic arena fixture warm-up failed (HTTP " + response.status + ").");
  return { revision: revision, status: response.status };
}

async function waitForStableRenderedPixels(page, label) {
  let previous = null;
  for (let sample = 1; sample <= 8; sample += 1) {
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const buffer = await page.screenshot({ type: "png" });
    const current = PNG.sync.read(buffer);
    if (previous) {
      if (current.width !== previous.width || current.height !== previous.height) {
        throw new Error(label + " changed screenshot dimensions while rendering.");
      }
      const diff = new PNG({ width: current.width, height: current.height });
      const changed = pixelmatch(previous.data, current.data, diff.data, current.width, current.height, {
        threshold: 0,
        includeAA: true,
      });
      if (changed === 0) {
        return { buffer: buffer, stableSamples: 2, sampleCount: sample };
      }
    }
    previous = current;
  }
  throw new Error(label + " rendered pixels did not stabilize after 8 samples.");
}

async function capture(browser, revision, attempt, base, session, route, theme) {
  const name = theme + route.replaceAll("/", "-") + ".png";
  const page = await browser.newPage();
  const blocked = [];
  await page.setBypassServiceWorker(true);
  await page.setRequestInterception(true);
  const origin = base.origin;
  page.on("request", async (request) => {
    try {
      const url = new URL(request.url());
      const inlineSvg = url.protocol === "data:" && request.resourceType() === "image" &&
        /^data:image\/svg\+xml;base64,/i.test(request.url()) && request.redirectChain().length === 0;
      if (!inlineSvg && (url.origin !== origin || request.redirectChain().length > 0)) {
        blocked.push(url.protocol + "//" + url.host + url.pathname);
        await request.abort("blockedbyclient");
        return;
      }
      await request.continue();
    } catch {
      blocked.push("unparseable browser request");
      await request.abort("blockedbyclient").catch(() => undefined);
    }
  });
  await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
  await page.emulateTimezone(TIMEZONE);
  const localeSession = await page.target().createCDPSession();
  await localeSession.send("Emulation.setLocaleOverride", { locale: LOCALE });
  await page.setExtraHTTPHeaders({ "Accept-Language": "en-US,en;q=0.9" });
  await page.setCookie(...session.cookies);
  await page.evaluateOnNewDocument((fixedNowMs) => {
    const NativeDate = Date;
    class FixedDate extends NativeDate {
      constructor(...args) {
        super(...(args.length === 0 ? [fixedNowMs] : args));
      }
      static now() { return fixedNowMs; }
    }
    Object.defineProperty(globalThis, "Date", { configurable: true, writable: true, value: FixedDate });
  }, FIXED_NOW_MS);
  await page.evaluateOnNewDocument(() => {
    const style = document.createElement("style");
    style.textContent = "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}";
    document.addEventListener("DOMContentLoaded", () => document.head.appendChild(style));
  });
  const response = await page.goto(new URL(route, origin).href, { waitUntil: "domcontentloaded", timeout: 30_000 });
  if (!response || !response.ok()) throw new Error(revision + " " + route + " navigation failed.");
  await page.waitForFunction(() => {
    const main = document.querySelector("main");
    const rect = main?.getBoundingClientRect();
    const images = [...document.images].filter((image) => {
      const bounds = image.getBoundingClientRect();
      return bounds.width > 0 && bounds.height > 0;
    });
    return document.readyState === "complete" &&
      document.fonts.status === "loaded" &&
      Boolean(main && rect && rect.width > 0 && rect.height > 0) &&
      Boolean(document.body?.innerText.trim()) &&
      images.every((image) => image.complete && image.naturalWidth > 0);
  }, { timeout: 30_000 });
  const pageMetadata = await page.evaluate(async () => {
    await document.fonts.ready;
    return {
      faces: [...document.fonts].map((font) => ({ family: font.family, weight: font.weight, style: font.style, status: font.status })),
      language: navigator.language,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      fontsReady: document.fonts.status === "loaded",
      documentReady: document.readyState === "complete",
    };
  });
  if (new URL(page.url()).origin !== origin) throw new Error(revision + " browser navigation left its loopback app origin.");
  const stable = await waitForStableRenderedPixels(page, revision + " " + route + " " + theme);
  const buffer = stable.buffer;
  const folder = attempt === 1 ? "first" : "repeat";
  const relative = writePng("actual/" + revision + "/" + folder + "/" + name, buffer);
  manifest.captures.push({
    revision: revision,
    attempt: attempt,
    name: name,
    path: relative,
    sha256: sha256(buffer),
    blockedRequests: blocked,
    fonts: pageMetadata.faces,
    locale: pageMetadata.language,
    timezone: pageMetadata.timezone,
    renderedReadiness: { documentReady: pageMetadata.documentReady, fontsReady: pageMetadata.fontsReady, stableSamples: stable.stableSamples, sampleCount: stable.sampleCount },
  });
  if (blocked.length) throw new Error(revision + " capture attempted a non-local browser request.");
  await page.close();
  return relative;
}

function htmlEscape(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;");
}

function writeReport() {
  let html = "<!doctype html><meta charset=\"utf-8\"><title>A0.1-R1 visual baseline evidence</title>";
  html += "<style>body{font:15px system-ui;margin:24px;background:#111827;color:#e5e7eb}h1,h2{color:#fff}table{border-collapse:collapse;width:100%;margin-bottom:20px}td,th{border:1px solid #475569;padding:8px;vertical-align:top}img{max-width:100%;height:auto;background:#fff}.grid{display:grid;grid-template-columns:repeat(3,minmax(240px,1fr));gap:12px}figure{margin:0}figcaption{font-weight:600;margin:6px 0}.unresolved{color:#fbbf24}</style>";
  html += "<h1>A0.1-R1 visual baseline evidence</h1>";
  html += "<p>Base " + htmlEscape(BASE_SHA) + " · PR " + htmlEscape(HEAD_SHA) + " · Baseline source 852e7980773aa9817dd14aa9af54aae4f635388c</p>";
  html += "<table><thead><tr><th>Image</th><th>Baseline → main</th><th>Baseline → PR</th><th>Main → PR</th><th>Classification</th><th>Affected region</th><th>Reason</th><th>Baseline proposal</th></tr></thead><tbody>";
  for (const entry of manifest.comparisons) {
    html += "<tr><td>" + htmlEscape(entry.name) + "</td><td>" + htmlEscape(formatRatio(entry.baselineToMain?.ratio)) +
      "</td><td>" + htmlEscape(formatRatio(entry.baselineToPr?.ratio)) + "</td><td>" + htmlEscape(formatRatio(entry.mainToPr?.ratio)) +
      "</td><td class=\"unresolved\">" + htmlEscape(entry.classification ?? "CAPTURE_INCOMPLETE") + "</td><td>" + htmlEscape(entry.affectedRegion ?? "") + "</td><td>" + htmlEscape(entry.reason ?? "") + "</td><td>" + htmlEscape(entry.baselineProposal ?? "") + "</td></tr>";
  }
  html += "</tbody></table>";
  for (const entry of manifest.comparisons) {
    html += "<h2>" + htmlEscape(entry.name) + " — " + htmlEscape(entry.classification ?? "CAPTURE_INCOMPLETE") + "</h2><div class=\"grid\">";
    const images = [
      ["Committed baseline", entry.baselinePath],
      ["Main first capture", entry.mainFirst],
      ["PR first capture", entry.prFirst],
      ["Baseline → main diff", entry.baselineToMain?.diff],
      ["Baseline → PR diff", entry.baselineToPr?.diff],
      ["Main → PR diff", entry.mainToPr?.diff],
      ["Main repeat diff", entry.mainRepeat?.diff],
      ["PR repeat diff", entry.prRepeat?.diff],
    ];
    for (const [label, relative] of images) {
      if (!relative) continue;
      html += "<figure><figcaption>" + htmlEscape(label) + "</figcaption><img loading=\"lazy\" src=\"" + htmlEscape(relative) + "\"></figure>";
    }
    html += "</div>";
  }
  fs.writeFileSync(path.join(OUT, "index.html"), html);
}

function formatRatio(value) {
  return typeof value === "number" ? (value * 100).toFixed(3) + "%" : "not captured";
}

let browser = null;
let failure = null;
try {
  if (!Number.isFinite(FIXED_NOW_MS)) throw new Error("VISUAL_FIXED_NOW must be a valid fixed timestamp.");
  if (BASE_SHA !== APPROVED_BASE_SHA) throw new Error("The pull request base is not the approved base revision.");
  if (!/^[0-9a-f]{40}$/i.test(HEAD_SHA)) throw new Error("The PR head SHA is missing or invalid.");
  if (!CHROME) throw new Error("CHROME_PATH must be set to the pinned Chromium executable.");
  if (!ACCOUNT.username || !ACCOUNT.password) throw new Error("The synthetic demo credentials are not configured.");
  const mainBase = validateLoopbackBase("VISUAL_MAIN_URL", BASE_URLS.main, 3101);
  const prBase = validateLoopbackBase("VISUAL_PR_URL", BASE_URLS.pr, 3102);
  if (mainBase.origin === prBase.origin) throw new Error("Main and PR must use separate disposable application origins.");
  const checkedOutBase = execFileSync("git", ["-C", "../main", "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const checkedOutHead = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (checkedOutBase !== BASE_SHA) throw new Error("The checked out main SHA does not match the approved base.");
  if (checkedOutHead !== HEAD_SHA) throw new Error("The checked out PR SHA does not match the capture head.");

  fs.mkdirSync(OUT, { recursive: true });
  for (const name of NAMES) {
    const baseline = path.join("tests", "visual", name);
    const baselineFull = path.resolve(baseline);
    if (!fs.existsSync(baselineFull)) throw new Error("Committed baseline is missing: " + name);
    const bytes = fs.readFileSync(baselineFull);
    const relative = writePng("baseline/" + name, bytes);
    manifest.baselines ??= [];
    manifest.baselines.push({
      name: name,
      path: relative,
      sha256: sha256(bytes),
      gitBlobSha: execFileSync("git", ["rev-parse", "HEAD:" + baseline], { encoding: "utf8" }).trim(),
    });
  }

  browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: "new",
    args: ["--no-sandbox", "--force-device-scale-factor=1", "--lang=en-US"],
  });
  manifest.environment.browser = await browser.version();
  const sessions = {
    main: await signIn(mainBase),
    pr: await signIn(prBase),
  };
  const arenaWarmups = await Promise.all([
    warmUpArena(mainBase, sessions.main, "main"),
    warmUpArena(prBase, sessions.pr, "pr"),
  ]);
  manifest.fixturePreparation = {
    route: "GET /arena",
    reason: "Settle the seeded week-two duel once on each independently cloned synthetic database before repeated captures.",
    results: arenaWarmups,
  };
  const captures = { main: {}, pr: {} };
  for (const revision of ["main", "pr"]) {
    const base = revision === "main" ? mainBase : prBase;
    for (const theme of THEMES) {
      await setTheme(base, sessions[revision], theme);
      for (const route of PAGES) {
        const name = theme + route.replaceAll("/", "-") + ".png";
        captures[revision][name] = {};
        for (const attempt of [1, 2]) {
          captures[revision][name][attempt] = await capture(browser, revision, attempt, base, sessions[revision], route, theme);
        }
      }
    }
  }
  manifest.environment.fonts = [...new Set(manifest.captures.flatMap((capture) => capture.fonts.map((font) => font.family)))].sort();

  const regressions = [];
  let unresolved = 0;
  for (const name of NAMES) {
    const baselinePath = path.join("baseline", name);
    const mainFirst = captures.main[name][1];
    const prFirst = captures.pr[name][1];
    const comparisons = {
      baselineToMain: compareFiles("baseline-main", baselinePath, mainFirst, "diff/baseline-main/" + name),
      baselineToPr: compareFiles("baseline-pr", baselinePath, prFirst, "diff/baseline-pr/" + name),
      mainToPr: compareFiles("main-pr", mainFirst, prFirst, "diff/main-pr/" + name),
      mainRepeat: compareFiles("main-repeat", mainFirst, captures.main[name][2], "diff/main-repeat/" + name),
      prRepeat: compareFiles("pr-repeat", prFirst, captures.pr[name][2], "diff/pr-repeat/" + name),
    };
    const repeatedDrift = (comparisons.mainRepeat.ratio ?? 1) > 0 || (comparisons.prRepeat.ratio ?? 1) > 0;
    const baselineReview = BASELINE_REVIEW[name];
    let classification = null;
    let reason = "The baseline and both current revisions agree within the existing visual acceptance threshold.";
    let affectedRegion = null;
    let baselineProposal = "No replacement is required; the comparison is within the existing threshold.";
    if (repeatedDrift) {
      classification = "CAPTURE_ENVIRONMENT_DIFFERENCE";
      reason = "Repeated capture under the same frozen fixture changed pixels; capture stability is not established.";
      affectedRegion = baselineReview?.region ?? "The compared viewport; inspect the repeat-difference image.";
      baselineProposal = "Do not replace until capture stability is established.";
      regressions.push(name + " is not reproducible");
    } else if ((comparisons.mainToPr.ratio ?? 1) > MAX_DIFF_RATIO) {
      classification = "ACTUAL_PR_REGRESSION";
      reason = "Main and PR differ above the existing 0.5% acceptance limit.";
      affectedRegion = baselineReview?.region ?? "Main-versus-PR changed regions are shown in the paired diff.";
      baselineProposal = "Do not replace; investigate the PR-only difference.";
      regressions.push(name + " differs from main");
    } else if ((comparisons.baselineToMain.ratio ?? 1) > MAX_DIFF_RATIO ||
               (comparisons.baselineToPr.ratio ?? 1) > MAX_DIFF_RATIO ||
               !comparisons.mainToPr.dimensionsMatch) {
      if (baselineReview) {
        classification = baselineReview.classification;
        reason = baselineReview.reason;
        affectedRegion = baselineReview.region;
        baselineProposal = baselineReview.proposal;
      } else {
        classification = "UNRESOLVED";
        reason = "The historical baseline differs while current main and PR agree; visual review has not attributed the cause.";
        affectedRegion = "Inspect the baseline, current captures, and per-pixel diff.";
        baselineProposal = "No replacement proposed pending review.";
        unresolved += 1;
      }
    }
    const entry = {
      name: name,
      route: "/" + name.split("-").slice(1).join("/").replace(/\.png$/, ""),
      theme: name.startsWith("night-") ? "night" : "cream",
      baselinePath: baselinePath,
      mainFirst: mainFirst,
      mainRepeat: captures.main[name][2],
      prFirst: prFirst,
      prRepeat: captures.pr[name][2],
      ...comparisons,
      classification: classification,
      affectedRegion: affectedRegion,
      reason: reason,
      baselineProposal: baselineProposal,
    };
    manifest.comparisons.push(entry);
  }

  if (regressions.length) failure = new Error(regressions.join("; "));
  manifest.summary = {
    imageCount: manifest.comparisons.length,
    unresolvedCount: unresolved,
    regressions: regressions,
    baselineReplacementsProposed: manifest.comparisons.filter((entry) => ["APPROVED_HISTORICAL_UI_CHANGE", "FIXTURE_STATE_DIFFERENCE"].includes(entry.classification)).map((entry) => ({ name: entry.name, classification: entry.classification, proposal: entry.baselineProposal })),
    baselineApprovalRequired: true,
    baselinesModified: false,
  };
} catch (error) {
  failure = error;
  manifest.error = safeError(error);
} finally {
  if (browser) {
    try {
      await browser.close();
    } catch (error) {
      manifest.error = (manifest.error ? manifest.error + " " : "") + safeError(error);
      failure ??= error;
    }
  }
  manifest.capturedAt = new Date().toISOString();
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeReport();
}

if (failure) throw failure;
