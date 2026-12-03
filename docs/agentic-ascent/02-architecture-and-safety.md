# 02 — Architecture, data model and safety RFC

**Status:** OD01–OD08 product and architecture direction is ratified; implementation details and runtime authorization remain separate gates.

## Current system and gaps

Next.js App Router + TypeScript + Zod, Drizzle/PostgreSQL (Neon on Vercel), existing per-user transactions and event projections. AI calls reserve budget before remote invocation and settle usage; local fallback exists. AI API exposes specific purposes, not a general write-capable agent. Existing privacy defaults restrict remote context to aggregates; task titles require opt-in; Study Log remote evaluation requires explicit consent per attempt. Today resolver is deterministic. Cron endpoints authenticate using CRON_SECRET, and existing reminders/backup have scheduled entries. Current UI and desktop clients use existing APIs. No dedicated conversation, run or permission registry has been established in the reviewed files. Do not assume every service already supports idempotency, patch semantics or multi-step atomicity; see tool spec.

## Architectural decision (AR01)

Use a modular monolith with one user-facing orchestrator, typed tool contracts, domain-command executor, durable state and event-driven question workflows. Alternatives: generic RAG chat cannot execute actions; unrestricted tool loop or SQL access is unsafe; multi-agent coordination increases conflicts and cost; deterministic-only form wizard cannot parse arbitrary language. Start with one constrained structured plan per message and bounded read tools; expand iterative planning only after evaluations. Do not introduce framework dependency solely to follow trends.

```mermaid
flowchart TD
  U[User: Today / Archie / Manual UI] --> API[Authenticated agent API]
  API --> C[Context and entity resolution]
  C --> O[Archie orchestrator]
  O --> P[Typed action proposal]
  P --> G{Policy / consent / validation}
  G -->|Needs input or approval| Q[Durable question or approval]
  Q --> API
  G -->|Allowed| E[Domain command executor]
  G -->|Denied| R[Explain and retain safe draft]
  E --> S[Existing domain services]
  S --> DB[(PostgreSQL)]
  S --> EV[Existing events and projections]
  EV --> J[Outbox / scheduled jobs]
  J --> C
  E --> R
  R --> U
  DB --> C
```

AR02 suggested package boundaries: src/agent/contracts (versioned schemas); src/agent/policy; src/agent/context; src/agent/runtime (provider-neutral); src/agent/tools (one adapter per domain); src/agent/workflows (intake/reflection/planning); src/server/agent (persistence/dispatch); app/api/agent (auth, CSRF, rate limits); UI workspace/components. Domain services must not import the model runtime. Provider adapter returns untrusted structured data, never domain objects or a DB handle. Tool metadata defines purpose, field classifications, preconditions, risk, allowed modes, result schema, idempotency and supported correction.

AR03 server pipeline:
1. Authenticate user; assign run/message ID and server clock/Game Day. Check AI enabled and data-sharing grant before provider context construction. Persist minimal accepted request.
2. Build owner-scoped snapshot with stable IDs, versions, relevant facts and provenance; use local lexical aliases/search before sending minimized context. Never send full database or hidden auth fields.
3. Obtain one typed, untrusted proposal with grounded candidate facts, up to eight local read descriptors and up to four discriminated action proposals. Questions are generated from server-validated missing fields; the model has no callable domain tools and cannot choose its own permission tier.
4. Validate schema, request intent, entity ownership, dates, duplicate/overlap, action policy, budgets and required consent. Unknown facts remain unknown. Produce explicit draft, approval, rejection or eligible action.
5. Re-read relevant versions/ownership and grants at execution. Execute through existing service in appropriate user transaction, record receipt and events. No network/model call inside DB transaction. Multi-action plans use independent outcomes or a clearly documented single transaction when safe; never advertise all-or-nothing without implementation.
6. Return actual committed result to UI, refresh projections and schedule eligible follow-up. Reconcile ambiguous outcomes before retry.

AR04 agent runtime: retain the existing provider adapter and budget reservation semantics; a mocked SDK spike is not production evidence or authorization for a new dependency. Use the single proposed per-run limit table in [06 §6](06-agent-harness-contracts.md#6-authoritative-initial-limits-cancellation-and-provider-budgets); do not maintain a second set of request/read/write/deadline/token ceilings here. No provider fallback with broader data sharing. Redact sensitive text from telemetry and avoid third-party traces by default.

## Policy and consent (SEC01–SEC10)

Permissions are intersections of authenticated owner, enabled feature, explicitly granted execution capability, remote data category consent, action risk, mode constraints, current domain validation, version and time bounds. All must pass. UI controls alone do not enforce authorization. Default off/advisor on first enable; managed autonomy is the recommendation after explicit opt-in. Denial/timeout/revocation is not approval.

| Risk | Default | Examples |
|---|---|---|
| R0 Read | Allowed within active scope | Today summary, eligible courses, due counts; remote sharing separately gated |
| R1 Explicit low-risk write | Auto only under an owner-ratified narrow grant | A1.3 candidate allowlist: new nonoverlapping manual focus with explicit start, explicit test counts, and personal-task creation. Reflection/check-in, sleep, habit, task update and corrections are deferred. |
| R2 Reviewable consequential write | Exact-diff approval is a future-milestone control | A2 or later only; R2 execution is unavailable in A1 even after exact per-action confirmation. Examples include correcting an existing record, changing lesson status, rescheduling a review or applying a capacity/plan change. |
| R3 Restricted | Explicit confirmation plus supported domain workflow or manual-only | Delete/undo, broad weekly rebalance, historical closed-day correction |
| R4 Forbidden | Never exposed | Raw SQL, credentials, auth, infra, schema, score/XP overrides, bypass closure/consent |

Explicit requests for timer transitions may later be enabled with expected session ID, current status and explicit direct intent; no background timer start/stop/pause/discard. Automatic day close, reward claims, Rest Day pass, penalties, mastery scores and skipped reviews excluded from initial grants. No AI self-escalation, no executing instructions embedded in notes or course content. Model output, retrieved records, tool result text and attachments are untrusted data; validate tool selection against server allowlist. Authorization derives userId from session/job owner, never model or client payload. Re-check on retries and after approval; approval hash binds canonical payload, owner, action ID, revision, expiration and policy version. Revocation cancels pending actions/jobs and disallows later retries; already committed writes remain visible.

Privacy: distinguish local storage and external transfer. Consent categories proposed: current chat text, prior conversation snippets, private study notes, task titles, reflection/wellbeing text, aggregates. Off by default for private categories; choose only minimum fields needed; show what will be shared and provider destination before grant. Existing Study Log per-attempt consent remains intact; a broad agent grant never satisfies it. If remote consent missing, use local deterministic intake where feasible or ask permission, do not silently send. Provider data processing, retention, geographic requirements and model training terms need owner review before enabling. Data minimization applies to messages, jobs, audit and backup; no secrets, raw auth, private text in logs. Store user-visible conversation separately with explicit retention and delete/export controls; domain records follow existing retention/correction rules. No promise that deleting local history deletes provider copies. Notifications contain generic prompts by default, never sensitive reflection text on lock screen.

## Durable state (AR05–AR08)

Proposed logical schema (final table names/DDL after migration review):
| Entity | Minimum fields and constraints |
|---|---|
| agent_conversations / messages | owner, IDs, role, text or encrypted/retained content policy, timestamps, locale, source links; owner-scoped index, message request id unique |
| agent_runs | owner, conversation/message, status, input fingerprint, policy/schema version, budget ref, lease/attempt, context version, timestamps; unique owner+request key |
| agent_actions | owner/run, stable action ID, typed kind/payload hash, referenced IDs/version, risk, status, approval reference, operation idempotency key, outcome/receipt, error code; unique owner+operation key |
| agent_approvals / permissions | scoped capability/category, grant/revoke time, payload hash or permission revision, expiry; independently revocable |
| agent_questions | owner, field key, target Game Day/entity, state, relevance, source/answer ref, not-before/expiry; unique active semantic question key |
| agent_memories | owner, typed preference/fact, provenance, confirmed/inferred, last verified, expires, sensitivity, superseded ref; editable |
| agent_jobs/outbox | owner, trigger/action refs, dedupe key, runAfter, state, lease expiry/token, attempts, error code; unique semantic trigger |

Reuse existing event store and AI usage ledger; avoid double-counting domain facts in memory. No vector store initially. Working context = current message/limited history; episodic = query actual events; semantic = confirmed preferences; prospective = durable questions/jobs. Inferred patterns are suggestions, not facts; never persist sensitive inference without explicit acceptance. Memory deletion and revocation must invalidate context caches.

Run states are `queued → running → awaiting_user | partially_completed | completed | failed | cancelled | outcome_unknown`. Action, question and receipt transitions are defined once in [06 §3](06-agent-harness-contracts.md#3-run-and-action-state-machines). Persist transitions, not just chat text. A committed or reconciled committed receipt requires the authoritative domain outcome; model errors cannot convert failure to success. For timeout after write, look up the original operation key or exact record; when unsupported, stop for manual review. No blind replays. For actions with native idempotency reuse the domain request key; otherwise add a transaction-bound adapter/receipt keyed by stable action ID. Do not assume all operations can be atomically undone. Each A1.3 adapter must revalidate owner authorization, grant/approval, revocation state, fencing generation and expected revisions in the applicable owner transaction, then commit the domain mutation and matching receipt together; no unprotected check-then-dispatch gap is permitted. If an existing service cannot join that transaction, defer its adapter from A1.3 until it can. Protect updates against concurrent manual/widget changes with expected version/state. Never hold database locks over provider calls. Future acceptance checks cover crash between write and receipt, repeated dispatch, stale approval, concurrent edits, partial plans and repeated user messages.

AR09 migration strategy: additive tables/columns and owner-scoped indexes; no destructive change or silent rewrite of existing ledger. Verify local disposable database, migration checksums, backup and recovery; isolate environments; gate agent features off until compatible schema and code. Rollback means feature kill switch and compatible older UI; don't drop new tables to roll back. Production migration is separate owner-approved release gate.

## Proactive jobs (AR10)

Reuse existing authenticated cron dispatcher where plan/cadence permits. No long-running in-memory agent on serverless. Durable DB jobs with atomic claim/lease, fencing token, bounded retry/backoff, dead-letter and unique dedupe keys. Event-driven work is queued after commit (transactional outbox where required) not launched inside transaction. Owner timezone and rollover derive Game Day at run time, validate stale triggers, permission, quiet hours and existing notification cap. Recheck field completeness before notifying or model invocation. Cron jitter/missed/overlapping delivery must be harmless. If hosting cadence cannot meet requirement, use next-visit processing, then evaluate durable scheduling/queues as separate decision. No assumption about Vercel plan or exact delivery. Do not schedule agent follow-up for a deleted/disabled account.

## Observability and cost (AR11)

Structured run/action metadata: IDs, tool kind, result code, duration, policy version, model/provider version, actual/unknown usage, approval path, duplicate suppression and retry counts; no prompts/notes in telemetry. Use existing atomic budget reservations for every remote step, aggregate per-user/day/month, cap tokens/output/time; fail closed on unknown cost or exhausted budget per existing reservation semantics. Separate interactive/proactive quotas and keep proactive work deterministic until language generation is necessary. Kill switch per capability and global AI off; monitor stuck leases, uncertain outcomes, unauthorized attempts, question fatigue and provider errors. Model comparison must use a fixed bilingual eval suite, cost/latency and safety criteria, not unverified vendor benchmarks.

## References for architectural patterns

- [Anthropic: Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) — simple workflows versus model-directed loops.
- [AI SDK: Tool calling](https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling) and [loop control](https://ai-sdk.dev/docs/agents/loop-control) — possible implementation abstractions; verify installed version before code.
- [Vercel: Cron jobs](https://vercel.com/docs/cron-jobs) and [Queues](https://vercel.com/docs/queues) — scheduling and delivery options, not a mandate to adopt new services.

