# 03 — Data and tool contracts v1 (implementation contract draft)

Product category boundaries approved 2026-12-03; exact schemas, source mappings and compatibility remain to be verified in AC01/AC03. No implementation authorized.

Each tool has strict typed input/output schemas, readOnlyHint true (hint is not enforcement), deterministic allowlist, scope validation at invocation, no arbitrary query/filter language and no owner_id parameter. Version public contract independently from MCP protocol. Owner resolved server-side. Tool listing hides unauthorized tools where compatible; direct invocation still denied. Field-level allowlists reviewed before implementation.

## MVP catalog
| Tool | Required scopes | Inputs | Output / canonical source |
|---|---|---|---|
| get_study_overview | study:summary | from,to | completed minutes, counts, coverage, due review counts only with reviews:read; focus_sessions, study_logs, test_logs |
| list_focus_sessions | focus:read | from,to,cursor?,limit? | stable id, game day, kind, recorded minutes, ended_at; completed persisted focus_sessions only |
| list_tasks | tasks:read | status?,from,to,cursor?,limit? | task id, title, status, due date/completion if available; personal_tasks; title disclosure explicit |
| get_course_progress | courses:read | course_id?,cursor?,limit? | owner-visible course/lesson metadata and verified completion; courses, lessons, chapter_state via domain rules |
| get_review_summary | reviews:read | as_of | adaptive and fixed counts separately; review_cards, study_log_reviews |
| list_study_log_metadata | study:summary | from,to,cursor?,limit? | id, date, optional owner-approved course reference, review status; no topic/source/answer/generated text |
| get_test_performance | tests:read | from,to,subject_id? | recorded attempt count, canonical correct/incorrect/blank and score where defined; test_logs/mock_results via existing scoring services |
| get_activity_trend | study:summary | from,to,granularity(day/week) | completed focus totals and study activity counts, per-bucket coverage |

Composite outputs omit unauthorized optional fields with explicit status, never access additional categories without grant. Verify field names and actual schema against source during AC03; do not invent columns or metrics. Course visibility handles shared static catalog vs owner private courses. Join each child through authorized parent; reject foreign opaque IDs without existence leaks. Task/course free text is untrusted data, not instructions. Study overview cannot include task titles, raw notes or review content.

## Inputs/outputs
Dates ISO YYYY-MM-DD, inclusive game-day range in owner's configured timezone; derive DST-aware boundaries using existing game-day logic. Validate ranges, enum, strict unknown-key rejection, stable cursor bound to owner, tool, filters and grant revision, tamper resistant or opaque. Default 30 days and 25 records; max 90 detail/365 aggregate, 100 records; stable sort by date + ID. Reject malformed or mismatched cursor. No arbitrary search in MVP.

Illustrative response (not measured):
```json
{"schemaVersion":"1.0","asOf":"2026-12-03T12:00:00Z","period":{"from":"2026-11-01","to":"2026-11-30","timezone":"Asia/Tehran","basis":"game_day"},"coverage":"complete","data":{"completedFocusMinutes":120},"units":{"completedFocusMinutes":"min"},"provenance":[{"source":"focus_sessions","kind":"domain_verified"}],"nextCursor":null,"warnings":[]}
```
Complete means query succeeded for the requested interval, not proof every real-world activity was logged. Zero only for authoritative empty/count or sum; unavailable is null/status, not zero. No live timer estimates mixed with recorded totals; manual vs timer categories preserved per canonical rules. Avoid calculating causal claims, aptitude or mental health. Errors: invalid_input, unauthorized, insufficient_scope, not_found, rate_limited, unavailable; sanitized, protocol-compatible, no stack traces. No partial data when auth/storage fails; explicit partial coverage only when safe and semantically meaningful.

## Classification
Allowed only after explicit scoped consent: aggregate study counts, completed focus details, task titles/status, course references/progress, review counts, recorded test results. Deferred even if present in database: source notes, transcripts, study topics/free text outside expressly allowed fields, Forge content, reflections/check-ins, sleep/wellness, habits, ideas, bonds, raw events and detailed agent conversation. Prohibited: passwords, sessions, PAT/OAuth secrets, email/IP, provider keys, backup locations/data, arbitrary tables/config, third-party private info. A separate future product/security review must approve additional categories. Do not reuse Study Log consent or existing shareTaskTitlesWithAi flag.

## Acceptance examples
Synthetic 3 completed sessions (25,25,10) -> 60 recorded minutes; one running session excluded. Empty period with successful query -> 0; failed query -> unavailable. Two review systems stay distinct. Scope study:summary cannot retrieve tasks or notes even via direct invocation or composite result. Cursor from another connection/owner/filter fails. All responses bounded; no model calls. Test with Persian titles, timezones, DST, unicode and large dataset.
