# 04 — Delivery roadmap, quality gates and ratification

**Status:** Proposed work breakdown; no issues created by this RFC. Stable IDs are planning identifiers, not GitHub issue numbers.

## Sequence and dependency plan

| Package | Scope / dependencies | Exit evidence |
|---|---|---|
| A0 Safety & contracts | Before any mutating QA: fail-closed browser harness; explicit QA URL; proven HTTP app-to-disposable DB identity; run-scoped cleanup; no default demo or port fallback. Inventory domain contracts; ratify privacy/autonomy, provider approach, migrations and data retention | Negative isolation tests; documented ADRs and tool schemas; no production QA mutation |
| A1 Conversational intake vertical slice | A0; split into #32 durable state/authorization with flags off, #33 one-shot bilingual intake and bounded reads/dry-run, #34 only verified focus manual log/test log/personal-task create, and #35 workspace/Today entry. Initially advisor; managed writes remain gated on OD01/OD07. No personal-task update or correction adapter. | J01–J05; isolated migration/authorization evidence, then exact domain receipts, no duplicate/unauthorized writes, bilingual fixture evaluation |
| A2 Broader logging, updates and memory | A1; check-in/nightly patch semantics, sleep and lesson tools, Study Log local draft and separate remote consent, personal-task update, domain-specific corrections/history and confirmed preferences | J06/J08/J09/J10; no lost fields; consent, stale-revision and retry matrix |
| A3 Proactive daily manager | A2; durable jobs/questions, missing-field engine, morning/evening and post-focus prompts, snooze, quiet hours, notifications and next-visit fallback | Schedule/DST/dedup tests; no prompts after revoke; user can decline |
| A4 Managed planning | A3; dated capacity exceptions, daily/weekly plan diff, protected constraints and approval; bounded auto changes only after explicit ratification | Validated plan diff, stale approval and capacity tests, no gamification bypass |
| A5 Adaptive learning and final UX polish | A4; evidence-based weak-topic analysis, weekly patterns, improved Today/Archie information density, accessibility and optional personalization | Evaluated recommendations, regression, user acceptance |
| A6 Optional expansion | Independent gated voice, desktop capture, additional skills, multi-agent or vector search only if metrics justify | New RFC for privacy/runtime/cost; not initial scope |

A0 and owner architecture ratification are required before product code. A1 includes the minimum harness rather than deferring safe state/permissions until after writes. Deliver small independently reviewable PRs, with feature flags off by default until gates. #32 must not make provider calls or enable writes; #33 uses one planner request per run and local reads only; #34 is limited to the three listed A1.3 domain writes; #35 adds the reviewed UI. A1 corrections go through manual pages. A2 is split by domain family; A3 by proactive question model/dispatch; A4 by preview then narrowly authorized apply. Issue creation is the next step after ratification, not this document PR.

## Traceability

| Requirement | Packages | Verification |
|---|---|---|
| P01–P04, UX01–15, T01–07 | A1/A2 | J01–J05; exact domain receipts and action state |
| P05–P06, AR01–09, SEC01–10 | A0/A1/A2/A4 | permission, provider-off, transaction, concurrency, migration and correction matrix |
| P07–P12, Q01–07, AR10 | A3 | question state matrix, schedule, timezone, suppression and revoke |
| UX16–20 | A1/A5 | responsive visual evidence, accessibility and bilingual stress |
| AR11 | A0–A5 | cost/latency, audit and kill-switch drills |

## Test strategy

1. Unit: schema rejection, pure policy matrix, risk/mode precedence, entity and date resolution, provenance/unknown, question eligibility, caps, allowed tool list, sanitization and deterministic fallback.
2. PostgreSQL: owner isolation, immutable operation keys, same key/different payload conflict, transaction atomicity, stale revision, concurrent manual edits and widget sessions, receipt reconciliation after crash, duplicate job leases, approval expiration/revocation, patch preservation, migration history and compensation.
3. Provider contract: mock model malformed/unknown tools, hallucinated IDs, injection inside notes, oversized responses, timeout/unknown usage, budget exhaustion, missing consent, model outage, partial multi-action outcome. No paid remote calls in CI by default.
4. Agent evaluations: versioned synthetic bilingual Persian/English regression fixtures (including colloquial Persian, mixed digits, dates, corrections, multi-intent, ambiguity, duplicates and hostile embedded instructions). Every case has exact gold values, required clarification, applicable evaluation stages, expected transitions and persisted-outcome assertions; validate JSONL examples against their schema. Evaluate model quality on a separate sealed holdout, never on this regression set; report sample sizes and failure categories, not just averaged score.
5. Browser: J01–J10, approval/edit/reject/reconnect, pending statuses, revoked settings, native keyboard, mobile Start visibility, theme/layout, no overflow and screen-reader status. Maintain full Phase 1/2 regression suites. Test app/DB identity before any mutations; ensure no cleanup of records created outside the run.
6. Operational: overlapping/missed jobs, timezone/DST, notification rate limits, kill switch, bounded recovery, no secrets or private notes in telemetry. Use synthetic data only; read-only production verification and voluntary normal user acceptance, never mutating synthetic production tests.

## Proposed release metrics (targets, not measured performance)

| Metric | Initial gate / method |
|---|---|
| Intent/action mapping | >=95% exact intended action set on labeled holdout, report abstentions and per-class results |
| Structured fact fidelity | >=98% exact supported fields (exclude explicitly unknown), no fabricated high-risk fields |
| Unauthorized writes / cross-owner reads | 0 in adversarial regression matrix; any occurrence blocks release |
| Duplicate writes / false successful receipts | 0 in retry, concurrency and provider failure scenarios |
| Clarification quality | >=95% of required missing-field cases ask or safely abstain; measure unnecessary questions separately |
| Logging effort | Pilot comparison of median seconds and taps for standard multi-intent capture vs manual; target >=40% reduction, establish baseline first |
| Proactive fatigue | No duplicate notifications in test windows, no prompts after opt-out; collect skip/snooze rates and owner feedback |
| Latency | Proposed future p95 <=15s for simple capture within the proposed 30-second hard foreground deadline; report cold starts separately |
| Performance | Preserve existing /today 200 KB gzip initial JS budget; lazy-load full workspace, check manual flow performance |
| Cost | Every remote step accounted or marked uncertain; budget enforced under concurrency; price/caps to ratify |

These are initial acceptance targets, not statistical guarantees of correctness or an invitation to hide abstentions. Report denominator, evaluation method and provider/model version. Safety gates are hard invariants, utility goals may be adjusted by owner with documented evidence.

## Release and incident response

Upstream docs/implementation PRs reviewed before merge. Sync only approved delta to growth_system preserving destination-specific settings, dependencies, data and features (including Coach Reporting). New migrations need explicit release approval, reviewed additive scripts, restore point verification and staging/disposable rehearsal. Keep agent disabled until schema, provider consent and environment gates pass. Verify CI/CodeQL actual status (skipped != passed), production deployment commit and read-only smoke. No autonomous production data repair. If uncertain write incident: disable capability, preserve evidence, inspect exact action IDs/events read-only, propose scoped recovery, owner authorizes independently. Existing localhost incident established why loopback alone is not an isolation boundary; no public document should expose incident record identifiers or credential details. Previous security follow-ups (credential rotation and legacy Preview review) are operational work, not granted to the agent.

## Decisions to ratify before implementation issues

| ID | Recommended default | Open decision |
|---|---|---|
| OD01 | Managed autonomy after opt-in; Advisor as initial default | Exact auto-write list and whether user explicitly grants capacity exceptions |
| OD02 | Separate privacy categories; preserve Study Log per-attempt consent | Remote provider, data-processing/retention settings and consent wording |
| OD03 | Today entry + dedicated Archie workspace, manual pages remain | Whether global quick capture initially included or deferred |
| OD04 | Two proactive prompts/day, opt-in, quiet hours, next-visit fallback | Preferred morning/evening windows and channels, hosting cadence |
| OD05 | Reuse current provider adapter with one-shot planner; no production SDK | Provider/model and separate Agent budget; proposed per-run limits are defined only in [06 §6](06-agent-harness-contracts.md#6-authoritative-initial-limits-cancellation-and-provider-budgets) |
| OD06 | PostgreSQL durable state, additive migrations, no vector store | Retention/export/deletion policy, message encryption/backup handling |
| OD07 | R2/R3 approval for plan/record changes; no timer automation | Later scope for explicit timer controls and plan adjustments |
| OD08 | A0 first, A1 thin slice; integrate Phase 3 polish | Ratify work-package sequence and acceptance targets |

Owner approves or edits defaults at RFC review. Requirements not explicitly ratified remain proposals; no broader permissions are granted by this file. After approval, create a parent Epic and linked issues with exact baseline, dependencies, acceptance criteria, scope/non-scope, tests, and review gates. Do not treat this roadmap as evidence that features are implemented.

