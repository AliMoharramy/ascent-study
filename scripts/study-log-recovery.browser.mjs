// Browser regression for the study-log lost-response recovery path.
// Requires the explicit QA isolation environment described in docs/qa-browser-isolation.md.
import { existsSync } from "node:fs";
import puppeteer from "puppeteer-core";
import { ensureTemporaryOnboarding, parseQaArgs, withQaRun } from "./qa-isolation.mjs";

const invocation = parseQaArgs();
await withQaRun({ env: invocation.env }, async (qaRun) => {
const base = invocation.config.appBaseUrl;

const executablePath =
  process.env.CHROME_PATH ??
  [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].find(existsSync);
if (!executablePath || !existsSync(executablePath))
  throw new Error("Set CHROME_PATH to a local Chrome or Edge executable");

const login = await qaRun.login();
await ensureTemporaryOnboarding(qaRun);
const cookies = login.cookies;
qaRun.registerCleanup("remove run-owned study-log browser fixtures", async (context) => {
  const removed = await context.fixtures.cleanupRunStudyLogs();
  if (removed < 1) throw new Error("The browser recovery run had no persisted Study Log fixtures to clean up.");
  const remaining = await context.query(
    "SELECT count(*)::int AS n FROM study_logs WHERE user_id = $1 AND left(client_request_id, length($2)) = $2",
    [qaRun.account.id, `${qaRun.config.runId}:`],
  );
  if (Number(remaining.rows[0]?.n) !== 0) throw new Error("Run-owned Study Log rows remained after cleanup.");
});

const browser = await puppeteer.launch({
  headless: true,
  executablePath,
  args: ["--no-sandbox", "--disable-setuid-sandbox"],
});
try {
  const page = await browser.newPage();
  await qaRun.installBrowserGuard(page);
  await page.setCookie(...cookies);
  await page.evaluateOnNewDocument(() => {
    const nativeFetch = window.fetch.bind(window);
    const storagePrefix = "study-log-recovery-browser-v1:";
    let state = {
      lostSubmissionResponse: false,
      lostFirstReconciliation: false,
      requestId: "",
      originalSubmissionStatus: 0,
      submissionRequestIds: [],
      submissionLogIds: [],
      delayNextReconciliation: false,
      reconciliationDelayStarted: false,
      reconciliationDelayCompleted: false,
      retryRequestId: "",
      retryLogPath: "",
      retryPostAttempted: false,
      retryDetailStatus: "",
    };
    try {
      if (window.name.startsWith(storagePrefix)) {
        state = { ...state, ...JSON.parse(window.name.slice(storagePrefix.length)) };
      }
    } catch {
      // A malformed test marker should behave like a fresh browser run.
    }
    const persistState = () => {
      window.name = `${storagePrefix}${JSON.stringify(state)}`;
    };
    Object.assign(window, {
      __studyLogRecoveryTest: state,
      __studyLogRecoveryPersistTest: persistState,
    });
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url, window.location.origin);
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      if (url.pathname === "/api/study-logs" && method === "POST") {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
        const committedResponse = await nativeFetch(input, init);
        const committedBody = await committedResponse
          .clone()
          .json()
          .catch(() => ({}));
        state.submissionRequestIds.push(body.clientRequestId ?? "");
        state.submissionLogIds.push(committedBody?.log?.id ?? "");
        if (!state.lostSubmissionResponse) {
          state.requestId = body.clientRequestId ?? "";
          state.originalSubmissionStatus = committedResponse.status;
          state.lostSubmissionResponse = true;
        }
        persistState();
        if (!committedResponse.ok) return committedResponse;
        if (state.submissionRequestIds.length === 1) {
          return new Response(
            JSON.stringify({ error: { code: "simulated_lost_response", message: "simulated" } }),
            {
              status: 503,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return committedResponse;
      }
      if (
        url.pathname === "/api/study-logs" &&
        method === "GET" &&
        url.searchParams.has("requestIds") &&
        !state.lostFirstReconciliation
      ) {
        state.lostFirstReconciliation = true;
        persistState();
        return new Response(
          JSON.stringify({ error: { code: "simulated_reconciliation_outage", message: "simulated" } }),
          {
            status: 503,
            headers: { "content-type": "application/json" },
          },
        );
      }
      if (
        url.pathname === "/api/study-logs" &&
        method === "GET" &&
        url.searchParams.has("requestIds") &&
        state.delayNextReconciliation
      ) {
        state.delayNextReconciliation = false;
        state.reconciliationDelayStarted = true;
        persistState();
        await new Promise((resolve) => setTimeout(resolve, 5000));
        state.reconciliationDelayCompleted = true;
        persistState();
      }
      if (method === "POST" && /^\/api\/study-logs\/[^/]+\/retry$/.test(url.pathname)) {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
        state.retryRequestId = body.clientRequestId ?? "";
        state.retryLogPath = url.pathname.replace(/\/retry$/, "");
        state.retryPostAttempted = true;
        persistState();
        return new Response(
          JSON.stringify({ error: { code: "simulated_lost_retry_response", message: "simulated" } }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }
      const response = await nativeFetch(input, init);
      if (state.retryPostAttempted && method === "GET" && url.pathname === state.retryLogPath) {
        const detail = await response
          .clone()
          .json()
          .catch(() => ({}));
        state.retryDetailStatus = detail?.log?.status ?? "";
        persistState();
      }
      return response;
    };
  });

  await page.goto(`${base}/study-log`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => {
    const recoveryPending = [...document.querySelectorAll('[role="status"]')].some((node) =>
      node.textContent?.includes("Checking for an unconfirmed study-log request before enabling submission."),
    );
    return !recoveryPending &&
      document.querySelector('input[placeholder="e.g. Breadth-first search"]') &&
      document.querySelector("textarea") &&
      document.querySelector('input[type="date"]') &&
      document.querySelector('input[type="checkbox"]');
  });
  console.log("PASS Study Log recovery form rendered and recovery initialized.");

  const topic = `Recovery browser ${qaRun.config.runId.slice(0, 8)}-${Date.now()}`;
  const sourceText =
    "BROWSER_PRIVATE_SOURCE_MARKER: a stable request identity survives reload without storing these notes.";
  const studiedOn = await page.evaluate(() => document.querySelector('input[type="date"]')?.value ?? "");
  await page.locator('input[placeholder="e.g. Breadth-first search"]').fill(topic);
  console.log("PASS Study Log recovery topic field filled.");
  const notesField = page.locator("form textarea");
  await notesField.click();
  await page.keyboard.type(sourceText);
  try {
    await page.waitForFunction((expected) => {
      const notes = document.querySelector("form textarea");
      const renderedCount = notes?.nextElementSibling?.textContent?.split("/")[0]?.trim().replaceAll(",", "");
      return notes instanceof HTMLTextAreaElement &&
        notes.value === expected &&
        renderedCount === String(expected.length);
    }, {}, sourceText);
  } catch (cause) {
    const diagnostics = await page.evaluate(() => {
      const notes = document.querySelector("form textarea");
      return {
        topicLength: document.querySelector('input[placeholder="e.g. Breadth-first search"]')?.value?.length ?? -1,
        notesLength: notes?.value?.length ?? -1,
        renderedCount: notes?.nextElementSibling?.textContent?.split("/")[0]?.trim() ?? null,
        notesDisabled: notes instanceof HTMLTextAreaElement ? notes.disabled : null,
      };
    });
    throw new Error("Study Log notes did not reach rendered state: " + JSON.stringify(diagnostics), { cause });
  }
  console.log("PASS Study Log recovery notes field filled and rendered.");
  await page.locator('form input[type="checkbox"]').click();
  console.log("PASS Study Log recovery consent selected.");
  try {
    await page.waitForFunction(() => {
      const save = document.querySelector("form button");
      return save instanceof HTMLButtonElement && !save.disabled;
    });
  } catch (cause) {
    const diagnostics = await page.evaluate(() => {
      const state = window.__studyLogRecoveryTest;
      const topicInput = document.querySelector('input[placeholder="e.g. Breadth-first search"]');
      const notesInput = document.querySelector("form textarea");
      const consent = document.querySelector('form input[type="checkbox"]');
      const save = document.querySelector("form button");
      const recoveryPending = [...document.querySelectorAll('[role="status"]')].some((node) =>
        node.textContent?.includes("Checking for an unconfirmed study-log request before enabling submission."),
      );
      return {
        path: location.pathname,
        topicLength: topicInput?.value?.length ?? -1,
        notesLength: notesInput?.value?.length ?? -1,
        consentSelected: consent?.checked ?? false,
        saveDisabled: save instanceof HTMLButtonElement ? save.disabled : null,
        recoveryPending,
        submissionCount: state?.submissionRequestIds?.length ?? 0,
      };
    });
    throw new Error(`Study Log Save control did not become enabled: ${JSON.stringify(diagnostics)}`, { cause });
  }
  console.log("PASS Study Log recovery submit control is enabled.");
  await page.locator("form button").click();
  try {
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('[role="alert"]')].some((node) =>
          node.textContent?.includes("connection ended before the save was confirmed"),
        ),
      { timeout: 30_000 },
    );
  } catch (cause) {
    const diagnostics = await page.evaluate(() => {
      const state = window.__studyLogRecoveryTest;
      return {
        path: location.pathname,
        submissionCount: state?.submissionRequestIds?.length ?? 0,
        originalSubmissionStatus: state?.originalSubmissionStatus ?? 0,
        lostSubmissionResponse: state?.lostSubmissionResponse ?? false,
        lostFirstReconciliation: state?.lostFirstReconciliation ?? false,
        alert: document.querySelector('[role="alert"]')?.textContent ?? null,
      };
    });
    throw new Error(`Study Log recovery did not render the expected lost-response state: ${JSON.stringify(diagnostics)}`, { cause });
  }
  console.log("PASS Study Log recovery browser observed the expected lost-response state.");

  await page.waitForFunction((expectedTopic) => {
    const history = document.querySelector('section[aria-labelledby="history-heading"]');
    return !!history && [...history.querySelectorAll("li button")].some((button) =>
      button.textContent?.includes(expectedTopic),
    );
  }, {}, topic);
  console.log("PASS Study Log rendered the committed entry before reload.");

  const beforeReload = await page.evaluate(() => ({
    raw: sessionStorage.getItem("study-log.recovery.v1"),
    testState: window.__studyLogRecoveryTest,
  })).catch((cause) => {
    throw new Error("Study Log could not read recovery state before reload", { cause });
  });
  if (!beforeReload.raw || beforeReload.raw.includes(sourceText) || beforeReload.raw.includes("sourceText"))
    throw new Error("Recovery storage contains private study material or no request marker");
  const marker = JSON.parse(beforeReload.raw);
  if (
    marker.length !== 1 ||
    marker[0]?.kind !== "submission" ||
    marker[0]?.clientRequestId !== beforeReload.testState?.requestId
  ) {
    throw new Error("The browser did not persist the original submission identity");
  }
  if (!beforeReload.testState?.lostSubmissionResponse || !beforeReload.testState.lostFirstReconciliation) {
    throw new Error("The browser test did not simulate both lost responses");
  }
  if (beforeReload.testState.originalSubmissionStatus !== 200) {
    throw new Error(
      `The server did not confirm the original submission (${beforeReload.testState.originalSubmissionStatus})`,
    );
  }

  await page.evaluate(() => {
    window.__studyLogRecoveryTest.delayNextReconciliation = true;
    window.__studyLogRecoveryPersistTest();
  }).catch((cause) => {
    throw new Error("Study Log could not arm delayed reconciliation before reload", { cause });
  });
  const reloadEvents = [];
  const recordMainFrameRequest = (kind, request) => {
    try {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        const url = new URL(request.url());
        reloadEvents.push({ kind, method: request.method(), path: url.pathname });
      }
    } catch {
      reloadEvents.push({ kind, requestState: "unavailable" });
    }
  };
  const onRequest = (request) => recordMainFrameRequest("request", request);
  const onRequestFinished = (request) => {
    recordMainFrameRequest("finished", request);
    const last = reloadEvents.at(-1);
    if (last?.kind === "finished") last.status = request.response()?.status() ?? null;
  };
  const onRequestFailed = (request) => {
    recordMainFrameRequest("failed", request);
    const last = reloadEvents.at(-1);
    if (last?.kind === "failed") last.failure = request.failure()?.errorText ?? "unknown";
  };
  const onMainFrameNavigated = (frame) => {
    if (frame === page.mainFrame()) reloadEvents.push({ kind: "navigated", path: new URL(frame.url()).pathname });
  };
  const onDomContentLoaded = () => reloadEvents.push({ kind: "domcontentloaded" });
  page.on("request", onRequest);
  page.on("requestfinished", onRequestFinished);
  page.on("requestfailed", onRequestFailed);
  page.on("framenavigated", onMainFrameNavigated);
  page.on("domcontentloaded", onDomContentLoaded);
  try {
    await page.reload({ waitUntil: "domcontentloaded" });
  } catch (cause) {
    const documentState = await page.evaluate(() => ({
      path: location.pathname,
      readyState: document.readyState,
      instrumentationLoaded: !!window.__studyLogRecoveryTest,
      delayStarted: window.__studyLogRecoveryTest?.reconciliationDelayStarted ?? null,
    })).catch(() => null);
    throw new Error("Study Log document reload timed out: " + JSON.stringify({ reloadEvents, documentState }), { cause });
  } finally {
    page.off("request", onRequest);
    page.off("requestfinished", onRequestFinished);
    page.off("requestfailed", onRequestFailed);
    page.off("framenavigated", onMainFrameNavigated);
    page.off("domcontentloaded", onDomContentLoaded);
  }
  try {
    await page.waitForFunction(() => window.__studyLogRecoveryTest?.reconciliationDelayStarted, {
      timeout: 30_000,
    });
  } catch (cause) {
    const diagnostics = await page.evaluate(() => {
      const state = window.__studyLogRecoveryTest;
      let recoveryMarkers = null;
      try {
        recoveryMarkers = JSON.parse(sessionStorage.getItem("study-log.recovery.v1") ?? "[]");
      } catch {
        recoveryMarkers = null;
      }
      return {
        path: location.pathname,
        instrumentationLoaded: !!state,
        persistedWindowName: window.name.startsWith("study-log-recovery-browser-v1:"),
        delayRequested: state?.delayNextReconciliation ?? null,
        delayStarted: state?.reconciliationDelayStarted ?? null,
        delayCompleted: state?.reconciliationDelayCompleted ?? null,
        submissionCount: state?.submissionRequestIds?.length ?? 0,
        recoveryMarkerCount: Array.isArray(recoveryMarkers) ? recoveryMarkers.length : null,
        recoveryPending: [...document.querySelectorAll('[role="status"]')].some((node) =>
          node.textContent?.includes("Checking for an unconfirmed study-log request before enabling submission."),
        ),
      };
    }).catch(() => null);
    throw new Error("Study Log reload did not start delayed reconciliation: " + JSON.stringify(diagnostics), { cause });
  }
  console.log("PASS Study Log reload began delayed reconciliation.");
  await page.locator('input[placeholder="e.g. Breadth-first search"]').fill(topic);
  await page.locator("textarea").fill(sourceText);
  await page.locator('input[type="date"]').fill(studiedOn);
  await page.locator('input[type="checkbox"]').click();
  await page.locator("form button").click();
  await page.waitForFunction(
    () => {
      const state = window.__studyLogRecoveryTest;
      return state?.submissionRequestIds?.length === 2 && !state.reconciliationDelayCompleted;
    },
    { timeout: 30_000 },
  );
  const racedSubmission = await page.evaluate(() => window.__studyLogRecoveryTest);
  if (
    racedSubmission.submissionRequestIds[0] !== racedSubmission.submissionRequestIds[1] ||
    racedSubmission.submissionLogIds[0] !== racedSubmission.submissionLogIds[1]
  ) {
    throw new Error("Submitting while reload reconciliation was delayed created a second logical study log");
  }
  console.log("PASS Study Log resubmission reused the original request identity.");

  await page.waitForFunction(() => window.__studyLogRecoveryTest?.reconciliationDelayCompleted, {
    timeout: 30_000,
  });
  console.log("PASS Study Log delayed reconciliation completed.");
  await page.waitForFunction(
    (expectedSource) => {
      const details = [...document.querySelectorAll("pre")].some(
        (node) => node.textContent === expectedSource,
      );
      return sessionStorage.getItem("study-log.recovery.v1") === null && details;
    },
    { timeout: 30_000 },
    sourceText,
  );
  console.log("PASS Study Log recovery marker cleared and committed notes rendered.");

  const retryTextarea = page.locator('section[aria-labelledby="history-heading"] textarea');
  await retryTextarea.fill(sourceText);
  await page.locator('section[aria-labelledby="history-heading"] input[type="checkbox"]').click();
  await page.locator('section[aria-labelledby="history-heading"] li button.btn-accent').click();
  await page.waitForFunction(
    () =>
      window.__studyLogRecoveryTest?.retryPostAttempted && window.__studyLogRecoveryTest.retryDetailStatus,
    { timeout: 30_000 },
  );
  console.log("PASS Study Log ambiguous retry outcome and detail reconciliation rendered.");
  const ambiguousRetry = await page.evaluate(() => ({
    state: window.__studyLogRecoveryTest,
    recovery: sessionStorage.getItem("study-log.recovery.v1"),
  }));
  const retryMarker = JSON.parse(ambiguousRetry.recovery ?? "[]").find(
    (marker) =>
      marker.kind === "retry" && marker.studyLogId === ambiguousRetry.state.retryLogPath.split("/").at(-1),
  );
  if (
    !["retryable", "needs_material"].includes(ambiguousRetry.state.retryDetailStatus) ||
    retryMarker?.clientRequestId !== ambiguousRetry.state.retryRequestId ||
    ambiguousRetry.recovery?.includes(sourceText) ||
    ambiguousRetry.recovery?.includes("sourceText")
  ) {
    throw new Error(
      "A stale detail response cleared/replaced the retry identity or recovery storage contains private study text",
    );
  }

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll("button")].some((button) =>
        button.textContent?.includes("Retry with saved ID"),
      ),
    { timeout: 30_000 },
  );
  console.log("PASS Study Log retry action restored after the second reload.");
  const restoredRetryId = await page.evaluate(() => {
    const state = window.__studyLogRecoveryTest;
    const markers = JSON.parse(sessionStorage.getItem("study-log.recovery.v1") ?? "[]");
    return {
      expected: state.retryRequestId,
      marker: markers.find((item) => item.kind === "retry")?.clientRequestId,
    };
  });
  if (restoredRetryId.marker !== restoredRetryId.expected) {
    throw new Error("The ambiguous analysis retry identity did not survive a reload");
  }
  console.log(
    "PASS  delayed submission reconciliation reuses the original key; ambiguous retry identity survives stale detail and reload",
  );
} finally {
  await browser.close();
  await qaRun.checkBrowserGuards();
}
});
