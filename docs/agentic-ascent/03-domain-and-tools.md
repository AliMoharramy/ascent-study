# 03 — Domain integration and tool contracts

**Status:** Proposed contracts, not an inventory of already-implemented tools.

## Contract principles (T01–T07)

Read tools are scoped and bounded (pagination, selected fields, date range). Model supplies typed intent and candidate references; server derives owner, Game Day, auth and permissions. Separate fact extraction from execution. Validate IDs against local domain catalog, resolve Persian/English aliases, reject arbitrary IDs or cross-owner data. For ambiguity ask a question; no invented subject, test counts, duration, dates, lesson completion, difficulty, XP, mastery or error cause. Source data wins over agent memory. Distinguish reported facts, verified observations, inferred suggestions and missing data in every plan. Never turn a user weakness into a fabricated test error or an AI-generated recall schedule without consent. Use stable message/action IDs and input fingerprint to prevent duplicate execution. Duplicate semantic facts (e.g. same session described twice) require reconciliation beyond request-ID deduplication.

## Catalog and mapping

| Tool family / proposed action | Existing authority | Required adaptation / risk |
|---|---|---|
| get_today_context, get_focus_sessions | Today projections, nextBestAction, focus.ts | R0; use recorded vs live-inclusive separately, no full user data dump |
| find_subject_chapter, find_course_lesson | courses.ts, subjects/chapters catalog | R0; stable candidate IDs, alias search, verify ownership/visibility of mutable records |
| log_focus | focus.ts manualFocus | R1 only explicit duration and date, check overlaps/current session, manual provenance; no invented time |
| transition_focus | focus.ts start/pause/resume/stop/discard | R2/later; expectedSessionId and exact status; explicit user-directed only, discard restricted; no background |
| log_tests | tests.ts logTest | R1 explicit counts and required domain fields; validate sum/negatives, no guessed source/subject; duplicate detection |
| create_study_log_draft | studyLogs.ts | R1 draft locally; current submit requires consent, add reviewed local-only draft capability or keep agent draft until explicit submit |
| submit_study_log / retry | studyLogs.ts submitStudyLog/retryStudyLog | R2 external per-attempt consent, existing retry, budgets; preserve fixed +3/+7/+14/+30 review semantics |
| get_reviews / propose_review | Forge and dueStudyLogReviewSummary | R0 read, R1 ordinary personal review task if explicit; fixed and adaptive distinct |
| act_on_review | studyLogs.ts actOnStudyLogReview, Forge review service | R2/later; exact item + version + explicit completed/snooze intent; no auto grading, no arbitrary reschedule |
| record_learning_gap | agent draft / existing domain if supported | R1 locally retained user-stated weakness; not mastery/error; decide canonical schema before promotion |
| record_error | forge.ts errorItems | R1 only concrete user-confirmed error, required taxonomy/evidence; if missing, draft/ask; do not infer error cause |
| create_personal_task | personalTasks.ts createPersonalTask | R1 under grant, title + supported scheduling fields; if date unsupported do not silently add fabricated dueOn; extend schema separately |
| update_personal_task | personalTasks.ts updatePersonalTask | R2 changes to existing record, version and approval; delete not exposed |
| mark_lesson_status | courses.ts setLessonStatus | R2 initially; explicit lesson ID/status, never infer from time alone, preserve domain events |
| save_checkin_patch | checkins.ts getCheckin/saveCheckin | R1 explicit answered fields; current save builds full values and defaults absent fields to null; atomic merge with current row + version and edit window; no data loss |
| save_nightly_patch | reviews.ts getNightly/saveNightly | R1 explicit spark/checklist answers; preserve existing checklist/other fields; no false completion or auto day close |
| log_sleep / habit | sleepLogs/habitLogs and existing services | R1 explicit user facts; confirm units, date/window; no inferred wellbeing or automatic habit credit; inventory service contract before exposing |
| get_plan / capacity | plan.ts getWindows/getExceptions/capacityView/planView | R0 bounded context; protected constraints from existing rules |
| propose_capacity_exception | plan.ts saveWindows | R1 only explicit dated availability with scoped grant and versioned merge; otherwise R2; never replace windows/other exceptions wholesale |
| propose_daily_or_weekly_plan | plan.ts generatePlan/moveItem and quest projections | R2/R3; compute validated diff against current plan, respect capacity/prereqs/Final Ascent/Rest Day; no direct re-generation without review |
| get_progress / summaries | existing coach, reviews, events, domain aggregates | R0; separate observed stats from interpretations; no arbitrary XP changes |
| propose_question / snooze | new agent questions/workflows | R1 under notification grant; dedupe, expiry and owner scope; no automatic response |
| correct_action | domain-specific correction/compensating event | R2/R3; exact target, expected version, preview; if unsupported send user to manual workflow |

R1 actions initially run with preview in advisor mode. Managed mode is opt-in for explicit low-risk actions after A1 gates. Do not expose all families at once. Tool coverage may require new service-level adapters, schemas or migrations; unsupported operations must be disabled, not simulated via direct SQL.

## Proposed envelope (illustrative)

```ts
type Fact<T> = {
  value: T; provenance: "user_explicit" | "domain_verified" | "inferred";
  messageRef?: string; recordRef?: string;
};
type ActionProposal = {
  actionId: string; schemaVersion: number; kind: ToolKind; // allowlisted discriminant
  input: unknown; // parsed by tool-specific schema
  evidence: string[]; targetGameDay: string;
  expectedVersion?: string; dependsOn: string[];
};
type ActionReceipt = {
  actionId: string; status: "succeeded" | "failed" | "uncertain" | "rejected";
  recordRefs: string[]; eventRefs: string[]; safeSummary: string; errorCode?: string;
};
```

Actual schemas must discriminate input/output by kind; unknown keys rejected; arrays/strings/counts bounded; no executable expressions. The model emits proposals, never trusted receipt, userId, authorization or status. The server normalizes locale digits, durations and relative dates using user timezone/rollover, preserving original wording. Explicit date in past must respect edit windows. Use versioned schema migrations and golden tests for every tool.

## Multi-action example (illustrative)

Input: “امروز فصل درخت‌ها ۴۵ دقیقه، ۲۰ تست (۱۴ درست ۴ غلط ۲ نزده)، AVL رو هنوز خوب بلد نیستم.”

| Step | Verified action / condition |
|---|---|
| Read context | Identify current Game Day, match chapter candidates, inspect recent focus and active session |
| Extract | Duration=45 min, totals=20/14/4/2, weakness=AVL; no implied lesson completion or wrong-answer breakdown |
| Validate | Resolve entity uniquely or ask; test sum valid; require any missing mandatory source field; confirm no duplicate/overlap |
| Execute | Independent permitted focus/test facts; retain other proposed actions as draft; do not execute dependent writes before prerequisites |
| Report | Receipt per saved record, pending field for unresolved action, one follow-up; if provider consent absent for study notes, no external study evaluation |
| Retry | Same action IDs and payload hash return prior outcome; changed facts require new correction action |

## Daily information schema and question selection (Q01–Q07)

| Field group | Source / semantics | Ask only when |
|---|---|---|
| Sleep | explicit sleep log or user answer, distinguish duration vs bedtime/wake | Missing and opted in; no guesses |
| Capacity/class commitments | saved windows/exceptions and explicit availability | No relevant dated value or user reports change |
| Focus duration | persisted recorded sessions, not live elapsed | User reports untracked activity and duration needed |
| Practice | saved test logs, explicit counts | User says practice occurred but required counts absent |
| Learning gap | explicit subjective observation | Post-focus or review context, relevant and opted in |
| Energy/blocker/escape/class | check-in fields | Evening relevant missing fields, never force answers |
| Spark/environment checklist | nightly review fields | Evening relevant missing fields, independent of check-in |
| Tomorrow priority | existing plan/agenda | Material conflict or explicit planning intent |

Field definitions include key, type, source resolver, eligibility predicate, sensitivity, required-for-action vs optional, question template, expiry, resolution strategy and permitted patch tool. Missingness is field-level: null/unknown differs from zero/false, and record existence does not mean every field is complete. Never ask a skipped question repeatedly; new evidence can resolve without answer. Reconcile answers from manual form submissions. Treat response “نمیدونم” as unknown, “نمیخوام” as declined. No automatic invented values.

## Domain invariants

- Preserve event-driven XP, score, gold, review schedules, penalties, day rollover, fixed/adaptive distinction, Core thresholds, Rest Day/Final Ascent/Baseline behavior, native widget and existing API contracts.
- Existing forms remain source-equivalent; agent uses same domain validation and projections. Do not allow “AI says complete” to award points without domain evidence.
- Test correction and duplicate scenarios at domain boundary, not merely chat output. On unsupported update or uncertain result, show manual action and preserve original record.
- No generic update-any-table, SQL, shell, network or arbitrary tool endpoint. Exclude production infra/admin actions from registry.

