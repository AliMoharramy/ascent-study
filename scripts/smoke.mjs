// HTTP smoke test against an explicitly attested disposable QA environment.
import { parseQaArgs, withQaRun } from "./qa-isolation.mjs";

const invocation = parseQaArgs();
await withQaRun({ env: invocation.env }, async (qaRun) => {
const base = invocation.config.appBaseUrl;
const login = await qaRun.login();
const jar = new Map(login.cookies.map(({ name, value }) => [name, value]));
const clientIds = {
  test: `qa-smoke-test-${qaRun.config.runId}`,
  study: `qa-smoke-study-${qaRun.config.runId}`,
};
let failures = 0;

function remember(res) {
  for (const line of res.headers.getSetCookie?.() ?? []) {
    const [pair] = line.split(";");
    const i = pair.indexOf("=");
    jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

async function call(path, init = {}) {
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers({ cookie: cookieHeader(), ...(init.headers ?? {}) });
  if (method !== "GET" && method !== "HEAD") {
    if (jar.has("ascent_csrf")) headers.set("x-csrf-token", decodeURIComponent(jar.get("ascent_csrf")));
    const proof = await qaRun.mutationHeaders(method, new URL(path, base).pathname);
    for (const [name, value] of Object.entries(proof)) headers.set(name, value);
  }
  const res = await fetch(base + path, { redirect: "manual", ...init, method, headers, signal: AbortSignal.timeout(90_000) });
  remember(res);
  return res;
}
const json = (path, body) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

qaRun.registerCleanup("undo QA smoke test event", async (context) => {
  const rows = await context.query("SELECT id FROM events WHERE user_id = $1 AND client_request_id = $2 AND type = 'test.logged'", [qaRun.account.id, clientIds.test]);
  for (const row of rows.rows) {
    const response = await context.fetch("/api/undo", {
      method: "POST",
      headers: { cookie: cookieHeader(), "x-csrf-token": jar.get("ascent_csrf") },
      body: JSON.stringify({ eventId: row.id }),
    });
    if (!response.ok) throw new Error(`Could not undo QA smoke test record (HTTP ${response.status}).`);
  }
});
qaRun.registerCleanup("remove QA smoke study-log records", async (context) => {
  const rows = await context.query("SELECT id FROM study_logs WHERE user_id = $1 AND client_request_id = $2", [qaRun.account.id, clientIds.study]);
  const ids = rows.rows.map((row) => row.id);
  if (!ids.length) return;
  await context.query("DELETE FROM study_log_reviews WHERE user_id = $1 AND study_log_id = ANY($2::text[])", [qaRun.account.id, ids]);
  await context.query("DELETE FROM study_logs WHERE user_id = $1 AND id = ANY($2::text[])", [qaRun.account.id, ids]);
});

function check(name, ok, detail = "") {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

// Provisioning is excluded; page checks need onboarding complete, so preserve and restore this profile key.
check("QA login", login.cookies.some(({ name }) => name === "ascent_session"), "verified account and environment");
const onboardingRows = await qaRun.query("SELECT json, updated_at FROM kv WHERE user_id = $1 AND key = $2", [qaRun.account.id, "onboarding"]);
const onboardingBefore = onboardingRows.rows[0] ?? null;
let onboardingValue = { done: null, runs: 0 };
try {
  const parsed = onboardingBefore ? JSON.parse(onboardingBefore.json) : null;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) onboardingValue = parsed;
} catch {
  // Match the application's fallback for malformed profile JSON, then restore the raw original row.
}
if (!onboardingValue.done) {
  qaRun.registerCleanup("restore QA smoke onboarding profile", async (context) => {
    if (onboardingBefore) {
      await context.query("UPDATE kv SET json = $3, updated_at = $4 WHERE user_id = $1 AND key = $2", [
        qaRun.account.id, "onboarding", onboardingBefore.json, onboardingBefore.updated_at,
      ]);
    } else {
      await context.query("DELETE FROM kv WHERE user_id = $1 AND key = $2", [qaRun.account.id, "onboarding"]);
    }
  });
  await qaRun.query("INSERT INTO kv (user_id, key, json, updated_at) VALUES ($1, $2, $3, now()) ON CONFLICT (user_id, key) DO UPDATE SET json = EXCLUDED.json, updated_at = EXCLUDED.updated_at", [
    qaRun.account.id, "onboarding", JSON.stringify({ ...onboardingValue, done: new Date().toISOString().slice(0, 10) }),
  ]);
  check("temporary onboarding profile enabled", true, "scoped to the dedicated QA account");
}

// 2) every page must render (no 5xx, no redirect loop to /login)
const pages = ["/today", "/plan", "/map", "/courses", "/study-log", "/deck", "/forge", "/habits", "/ideas", "/life", "/rest", "/review",
  "/run", "/settings", "/sheets", "/final", "/arena", "/arena/exam", "/baseline", "/character", "/coach", "/codex",
  "/report/monthly", "/focus", "/onboarding", "/map/ai-1", "/review?tab=monthly", "/life?tab=monthly"];
const courses = await call("/courses");
const courseId = (await courses.text()).match(/href="\/courses\/([A-Za-z0-9_-]+)"/)?.[1];
check("courses page links to a course", !!courseId);
if (courseId) pages.push(`/courses/${courseId}`);
for (const p of pages) {
  const res = await call(p);
  const redirected = res.status >= 300 && res.status < 400;
  check(`page ${p}`, res.status === 200 && !redirected, `HTTP ${res.status}${redirected ? ` → ${res.headers.get("location")}` : ""}`);
}
const studyLogPage = await call("/study-log");
const studyLogHtml = await studyLogPage.text();
check("study-log discloses remote AI consent and lesson/video link", studyLogPage.status === 200 && studyLogHtml.includes("configured AI provider") && studyLogHtml.includes("Lesson / video"), `HTTP ${studyLogPage.status}`);
const forgeReview = await call("/forge?tab=review");
const forgeReviewHtml = await forgeReview.text();
check("Forge fixed study-review section", forgeReview.status === 200 && forgeReviewHtml.includes("Study-log reviews"), `HTTP ${forgeReview.status}`);

// 3) main read APIs and one write
for (const p of ["/api/tests", "/api/reviews", "/api/xp", "/api/plan", "/api/habits", "/api/quests", "/api/checkin", "/api/ideas", "/api/backups", "/api/study-logs"]) {
  const res = await call(p);
  check(`api GET ${p}`, res.status === 200, `HTTP ${res.status}`);
}
const write = await json("/api/tests", { correct: 6, wrong: 1, blank: 0, clientRequestId: clientIds.test });
check("api POST /api/tests", write.status === 200, `HTTP ${write.status}`);
const studySource = "Breadth-first search uses a queue to visit vertices by distance.";
const noStudyConsent = await json("/api/study-logs", { topic: "Smoke study log", sourceText: studySource, clientRequestId: `smoke-study-no-consent-${Date.now()}` });
check("study-log rejects missing AI consent", noStudyConsent.status === 400, `HTTP ${noStudyConsent.status}`);
const studyRequestId = clientIds.study;
const studyWrite = await json("/api/study-logs", { topic: "Smoke study log", sourceText: studySource, clientRequestId: studyRequestId, consentToRemoteAi: true });
const studyResult = await studyWrite.json().catch(() => ({}));
check("api POST /api/study-logs", studyWrite.status === 200 && !!studyResult.log?.id, `HTTP ${studyWrite.status}`);
const reconciledStudy = await call(`/api/study-logs?requestIds=${encodeURIComponent(studyRequestId)}`);
const reconciliation = await reconciledStudy.json().catch(() => ({}));
check("api GET study-log request reconciliation", reconciledStudy.status === 200 && reconciliation.studyLogs?.[0]?.clientRequestId === studyRequestId && !("sourceText" in (reconciliation.studyLogs?.[0] ?? {})), `HTTP ${reconciledStudy.status}`);
if (studyResult.log?.id) {
  const studyDetail = await call(`/api/study-logs/${encodeURIComponent(studyResult.log.id)}`);
  const detailResult = await studyDetail.json().catch(() => ({}));
  check("api GET study-log detail", studyDetail.status === 200 && detailResult.log?.sourceText === studySource, `HTTP ${studyDetail.status}`);
}
check("monthly review page", (await call("/report/monthly")).status === 200);

console.log(failures ? `\n${failures} check(s) FAILED` : "\nsmoke test passed");
if (failures) process.exitCode = 1;
});

