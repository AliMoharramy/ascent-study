# 03 — Domain integration and tool contracts

**Status:** Ratified product scope is reflected in the proposed contracts; these are not an inventory of enabled or already-implemented runtime tools.

## Contract principles (T01–T07)

Read tools are scoped and bounded (pagination, selected fields, date range). Model supplies typed intent and candidate references; server derives owner, Game Day, auth and permissions. Separate fact extraction from execution. Validate IDs against local domain catalog, resolve Persian/English aliases, reject arbitrary IDs or cross-owner data. For ambiguity ask a question; no invented subject, test counts, duration, dates, lesson completion, difficulty, XP, mastery or error cause. Source data wins over agent memory. Distinguish reported facts, verified observations, inferred suggestions and missing data in every plan. Never turn a user weakness into a fabricated test error or an AI-generated recall schedule without consent. Use stable message/action IDs and input fingerprint to prevent duplicate execution. Duplicate semantic facts (e.g. same session described twice) require reconciliation beyond request-ID deduplication.

## Catalog and mapping

| Tool family / proposed action | Existing authority | Required adaptation / risk |
|---|---|---|
| get_today_context, get_focus_sessions | Today projections, nextBestAction, focus.ts | R0; use recorded vs live-inclusive separately, no full user data dump |
| find_subject_chapter, find_course_lesson | courses.ts, subjects/chapters catalog | R0; stable candidate IDs, alias search, verify ownership/visibility of mutable records |
| log_focus | focus.ts `manualFocus` | A1.3 R1 only with an explicit local start time or user-verified start/end interval plus duration. `manualFocus` currently accepts `day` (used both as the local date for `localToUtc` and as stored `gameDay`), `start`, `minutes` 1–600 and a focus kind; it does not check overlap. The adapter must keep account timezone, DST ambiguity/nonexistent time and rollover/Game Day mapping distinct, re-read active/recent sessions, reject overlap/semantic duplicates and write only after the mapped instant's Game Day is verified. Duration alone never supplies a start. |
| transition_focus | focus.ts start/pause/resume/stop/discard | R2/later; expectedSessionId and exact status; explicit user-directed only, discard restricted; no background |
| log_tests | tests.ts `logTest`; domain `netPct` | A1.3 R1 requires explicit or source-verified `correct`, `wrong`, `blank`, Game Day and score-affecting `choices` (2–10 in the Agent contract); validate total 1–1,000 and relationships. The domain service defaults `blank=0` and `choices=4`, but the Agent must never apply those defaults to unknown facts. “18 of 20” leaves wrong/blank unresolved; ask for their breakdown. Resolve optional source/subject/chapter refs by type and owner; inspect same-day records before write. |
| create_study_log_draft | studyLogs.ts | R1 draft locally; current submit requires consent, add reviewed local-only draft capability or keep agent draft until explicit submit |
| submit_study_log / retry | studyLogs.ts submitStudyLog/retryStudyLog | R2 external per-attempt consent, existing retry, budgets; preserve fixed +3/+7/+14/+30 review semantics |
| get_reviews / propose_review | Forge and dueStudyLogReviewSummary | R0 read, R1 ordinary personal review task if explicit; fixed and adaptive distinct |
| act_on_review | studyLogs.ts actOnStudyLogReview, Forge review service | R2/later; exact item + version + explicit completed/snooze intent; no auto grading, no arbitrary reschedule |
| record_learning_gap | agent draft / existing domain if supported | R1 locally retained user-stated weakness; not mastery/error; decide canonical schema before promotion |
| record_error | forge.ts errorItems | R1 only concrete user-confirmed error, required taxonomy/evidence; if missing, draft/ask; do not infer error cause |
| create_personal_task | personalTasks.ts `createPersonalTask` | A1.3 R1 under a ratified create grant; title only, trimmed and 1–200 characters, with a server request key. The service has no due-date field, so preserve date language in the title only if the user accepts title-only storage; never claim it was scheduled. Search for semantic duplicates before dispatch. |
| update_personal_task | personalTasks.ts `updatePersonalTask` | Deferred to A2. Changes to an existing record need exact owner/target, fresh revision and per-action approval; delete is never exposed. A1 uses the existing manual Tasks page for corrections/updates. |
| mark_lesson_status | courses.ts setLessonStatus | R2 initially; explicit lesson ID/status, never infer from time alone, preserve domain events |
| save_checkin_patch | checkins.ts getCheckin/saveCheckin | R1 explicit answered fields; current save builds full values and defaults absent fields to null; atomic merge with current row + version and edit window; no data loss |
| save_nightly_patch | reviews.ts getNightly/saveNightly | R1 explicit spark/checklist answers; preserve existing checklist/other fields; no false completion or auto day close |
| log_sleep / habit | sleepLogs/habitLogs and existing services | R1 explicit user facts; confirm units, date/window; no inferred wellbeing or automatic habit credit; inventory service contract before exposing |
| get_plan / capacity | plan.ts getWindows/getExceptions/capacityView/planView | R0 bounded context; protected constraints from existing rules |
| propose_capacity_exception | plan.ts saveWindows | R1 only explicit dated availability with scoped grant and versioned merge; otherwise R2; never replace windows/other exceptions wholesale |
| propose_daily_or_weekly_plan | plan.ts generatePlan/moveItem and quest projections | R2/R3; compute validated diff against current plan, respect capacity/prereqs/Final Ascent/Rest Day; no direct re-generation without review |
| get_progress / summaries | existing coach, reviews, events, domain aggregates | R0; separate observed stats from interpretations; no arbitrary XP changes |
| propose_question / snooze | new agent questions/workflows | R1 under notification grant; dedupe, expiry and owner scope; no automatic response |
| correct_action | domain-specific correction/compensating event | Deferred to A2; exact target, expected version, preview and approval required. A1 provides the existing manual workflow because no general correction adapter is ratified. |

The exact A1.3 mutation allowlist is `mutation.focus.manual_log`, `mutation.tests.log` and `mutation.personal_task.create`. Every other mutation catalog entry is unavailable in A1, including all R2 actions; exact per-action confirmation does not make an R2 tool available in A1. R1 actions initially run with preview in advisor mode. Managed mode is opt-in for explicit low-risk actions after A1 gates. Do not expose all families at once. Tool coverage may require new service-level adapters, schemas or migrations; unsupported operations must be disabled, not simulated via direct SQL.

## Proposed envelope (illustrative)

The machine-readable [tool catalog](tool-catalog.v1.json) is authoritative for versioned `AgentPlanV1`, tool-specific inputs/outputs, the discriminated `UntrustedModelProposalV1`, server-only `ValidatedExecutionCommandV1`, and `CommittedActionReceiptV1`. Unknown keys are rejected; arrays, strings and counts are bounded; references use an `entityType` discriminant. The model emits proposals, never trusted receipts, owner IDs, authorization or authoritative status. The server normalizes locale digits and relative dates using verified account timezone/rollover while preserving original wording. A focus write requires an explicit local start or verified interval; explicit dates in the past must respect edit windows. Use versioned schema migration and synthetic contract validation for each tool.

## Multi-action example (illustrative)

Input: “امروز فصل درخت‌ها از ۱۴:۱۰ تا ۱۴:۵۵ مطالعه کردم، ۲۰ تست (۱۴ درست، ۴ غلط، ۲ نزده) با گزینه‌های چهارتایی زدم.”

| Step | Verified action / condition |
|---|---|
| Read context | Resolve account timezone/rollover and current Game Day; match chapter/test-source candidates; inspect existing focus and same-day tests |
| Extract | Focus interval 14:10–14:55 maps to 45 minutes; test counts are 14/4/2 and choices=4; an unrelated learning-gap phrase remains a draft unless a later tool is ratified |
| Validate | Check local time exists uniquely under timezone/DST rules; verify timestamp maps to the stated Game Day; test sum is 20 and within limits; resolve entities and check overlap/duplicate |
| Execute | Only independent focus/test records on the A1.3 allowlist, each under its own active grant and idempotency key; no correction/update is implied |
| Report | Receipt per saved record, pending field for unresolved action, one follow-up; if provider consent absent for study notes, no external study evaluation |
| Retry | Same action IDs and payload hash return prior outcome; changed facts require a new clarification/proposal, and any A1 correction uses the existing manual page |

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

