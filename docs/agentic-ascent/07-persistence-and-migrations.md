# A0.2 — Persistence and migration contract

**Status:** Logical schema recommendation only. No migration is created or executed by A0.2.
**Evidence baseline:** `272204d95423a8e6fa512f7677868ceda8cab74d`
**Related:** [Harness contracts](06-agent-harness-contracts.md), [permissions and privacy](08-permissions-and-privacy.md), [tool catalog](tool-catalog.v1.json).

## 1. Design constraints

The current app is a single-account Next.js/Drizzle/PostgreSQL application. Existing domain tables, event history and user-scoped transaction helpers remain authoritative. Agent tables store workflow state, user-authored conversation and references to domain facts; they do not become a parallel source of study truth. A0.2 has no live database inspection and makes no claim that these proposed tables already exist.

- Every account-owned row has a non-null `user_id` foreign key to `users.id`; every query is owner-scoped from the authenticated server context.
- Use application-generated UUIDs, UTC timestamps, constrained status/risk/category values, bounded JSON only where a versioned payload is warranted, and explicit schema versions.
- Add uniqueness and foreign-key constraints for idempotency, approvals and parent-child ownership. Avoid generic entity tables that erase domain-specific constraints.
- Persist enough information to resume/reconcile a run, not hidden chain-of-thought or unlimited transcript history.
- Provider calls, user waits, notification delivery and queue waits occur outside DB transactions/advisory locks.
- Treat migrations as additive and forward-only. No migration may be applied automatically at app boot; use the repository's existing explicit migration process.

## 2. A1 logical tables

Names below are proposed. Types are conceptual PostgreSQL types and should be adapted to project conventions during implementation. For all mutable tables, define `created_at timestamptz not null default now()` and `updated_at timestamptz not null default now()` where useful; timestamps are server-generated.

| Table | Proposed fields and constraints | Purpose and lifecycle |
|---|---|---|
| `agent_conversations` | `id uuid pk`, `user_id fk users not null`, `status` (`active`,`archived`), `title text null`, `schema_version smallint`, timestamps; index `(user_id,status,updated_at desc)` | Lightweight thread identity. Title is user content and must not be sent/logged without applicable sharing consent. Archive is reversible. |
| `agent_messages` | `id uuid pk`, `user_id fk`, `conversation_id fk`, `run_id uuid null`, `role` (`user`,`assistant`,`system_notice`), `content text`, `content_kind`, `created_at`, `expires_at null`, `redacted_at null`; index `(user_id,conversation_id,created_at)` | User/assistant-visible transcript only. No hidden reasoning. System-only policy prompts/config belong in versioned code, not this table. Assistant messages that report mutations reference action/receipt IDs. |
| `agent_runs` | `id uuid pk`, `user_id fk`, `conversation_id fk`, `client_request_id text`, `request_hash bytea`, `status`, `intent_version`, `catalog_version`, `provider text null`, `model text null`, `started_at`, `finished_at null`, `failure_code null`, `cancel_requested_at null`, `budget_state`, `schema_version`; unique `(user_id,client_request_id)`; indexes `(user_id,status,created_at)` and `(status,lease_expires_at)` if lease used | One submitted turn or scheduled run; immutable request identity and resumable state. Payload text stays in message storage under transcript retention; `request_hash` detects key reuse with changed input. |
| `agent_run_steps` | `id uuid pk`, `user_id fk`, `run_id fk`, `step_index int`, `kind`, `status`, `tool_id null`, `input_hash bytea null`, `output_ref jsonb null`, `started_at`, `finished_at`, `failure_code null`; unique `(run_id,step_index)`; index `(user_id,run_id)` | Bounded workflow trace. Store structured outcome references/metadata, not complete prompts or sensitive tool output. |
| `agent_actions` | `id uuid pk`, `user_id fk`, `run_id fk`, `tool_id`, `catalog_version`, `canonical_payload jsonb`, `payload_hash bytea`, `target_refs jsonb`, `expected_revisions jsonb`, `risk`, `status`, `operation_key text`, `approval_id uuid null`, `expires_at`, `dispatched_at null`, `finished_at null`, `result_ref jsonb null`, `failure_code null`; unique `(user_id,operation_key)`; indexes `(user_id,status,created_at)` and `(user_id,expires_at)` | Immutable proposed operation and current lifecycle state. Payload is typed/catalog-validated, never arbitrary SQL. Retain outcome references sufficient for reconciliation and user-visible receipts. |
| `agent_action_receipts` | `id uuid pk`, `user_id fk`, `action_id fk unique`, `operation_key text`, `domain_event_id uuid null`, `domain_entity_type text`, `domain_entity_id text`, `outcome`, `receipt_version`, `committed_at`, `summary jsonb`; unique `(user_id,operation_key)` | Durable bridge to authoritative domain outcome. Store a concise safe summary and stable references, not duplicate domain data. Cross-table atomicity is preferred only when the domain transaction can include it; otherwise reconcile via the domain event/key. |
| `agent_permissions` | `id uuid pk`, `user_id fk`, `permission_kind` (`execution`,`data_sharing`), `scope text`, `status` (`granted`,`revoked`), `grant_version int`, `provider text null`, `purpose text`, `granted_at`, `revoked_at null`, `expires_at null`, `source`, `policy_version`, `metadata jsonb`; unique current-grant strategy per `(user_id,permission_kind,scope,provider)`; index `(user_id,status,expires_at)` | Independent, revocable execution and data-sharing permissions. Append history or preserve prior rows; do not overwrite evidence of revocation/grant transitions. |
| `agent_approvals` | `id uuid pk`, `user_id fk`, `action_id fk`, `action_hash bytea`, `target_revisions jsonb`, `risk`, `decision` (`approved`,`denied`,`expired`,`revoked`), `decided_at`, `expires_at`, `policy_version`, `presented_summary_hash`, `source` (`user_confirmation`,`managed_grant`), `permission_id fk null`; index `(user_id,action_id,decided_at desc)` | Evidence of a user decision or server evaluation under an active grant. Approval binds the exact immutable action, not a general textual intention. |
| `agent_questions` | `id uuid pk`, `user_id fk`, `run_id fk`, `action_id fk null`, `question_kind`, `field_path`, `prompt_key`, `choices jsonb`, `status`, `answer jsonb null`, `created_at`, `answered_at null`, `expires_at`, `snoozed_until null`; index `(user_id,status,expires_at)` | Single focused clarification with expiry. Persist selected/typed response only as required; never treat silence or expiry as an answer. |
| `agent_settings` | `user_id pk/fk`, `mode` (`advisor`,`managed`), `quiet_hours jsonb`, `timezone text`, `daily_question_cap`, `daily_proactive_cap`, `settings_version`, timestamps | User product preferences. Defaults are advisor mode, no proactive questions and conservative caps until the owner ratifies defaults. Settings do not imply data-sharing consent. |

Expected revision values should use existing domain versions or a stable hash of the exact source rows/KV snapshot where a monotonic revision is unavailable. Do not invent a revision by reading the current clock. JSONB payloads require strict server-side schema validation and a size ceiling.

## 3. Later milestone tables and reuse

| Milestone | Additional logical storage | Notes |
|---|---|---|
| A2 — confirmed memory | `agent_memory_items`: owner, category, typed value, provenance (`user_confirmed`,`domain_verified`), source message/fact refs, confirmation time, expiry, status, schema version. Unique active key only where the memory type has a stable key. | Memory is explicit and inspectable; inferential profile facts are excluded. Supersede/revoke old memory; never silently convert raw conversation into durable memory. |
| A3 — proactive questions/jobs | `agent_jobs`: owner, kind, schedule/next-at, status, lease owner/expiry, attempt count, permission snapshot, idempotency key, payload ref; `agent_deliveries`: job/question, channel, dedupe key, delivery state, attempts and timestamps. Add an outbox if domain transaction and delivery enqueue must commit atomically. | Durable leases, bounded retry/backoff, unique dedupe keys, cancellation on grant revocation and quiet-hour re-check at delivery. Existing reminder KV dedupe is not a substitute. |
| A4 — plan recommendations | Reuse `agent_actions` and receipts with a typed plan-diff payload and per-item operation IDs; add a plan revision/approval reference only if a robust existing revision cannot serve. | Preview is proposal-only; apply each diff through existing domain services with stale-plan detection and partial-result receipts. No new planning authority. |

Do not add vector embeddings, arbitrary memory search, event-sourcing replacement, a new message broker or a separate agent microservice in A1 absent evidence and a separately ratified decision.

## 4. Keys, indexes and deletion behavior

- Required unique keys: `(user_id,client_request_id)` on runs; `(run_id,step_index)` on steps; `(user_id,operation_key)` on actions and receipts; one receipt per action; and dedupe key per scheduled delivery.
- Child tables should enforce ownership consistency. Prefer composite foreign keys `(user_id,parent_id)` backed by a matching unique key where supported, so a row for one account cannot reference another account's conversation/action/question.
- Index only owner/status/time and due/lease access patterns needed by application queries. Avoid indexing transcript body or arbitrary JSON content.
- Deleting a conversation does not delete authoritative domain records. It can redact transcript content while preserving minimal action/receipt evidence required for audit, idempotency and reconciliation.
- Account export includes conversations, user settings, permissions/history, questions, actions and safe receipts in documented machine-readable form, excluding provider secrets and internal prompts.
- Account deletion should cascade or redact agent-only content according to the product retention policy while preserving only records legally/operationally required for domain integrity. A deletion transaction must not remove domain records created by completed actions unless the existing domain deletion flow explicitly covers them.
- Retention durations are owner decisions (OD08). Proposed starting point: raw conversation content 90 days, run metadata/action receipts 1 year, permission history while account exists plus legally required audit period; document exceptions and implement purge jobs with dry-run counts and audit. Do not claim these durations are legally sufficient.

## 5. Migration sequence (design only)

1. Confirm OD01–OD08, schema naming/types, retention/export/deletion policy and domain idempotency adapters.
2. Add nullable or independent agent tables and constraints in a forward-only migration; do not alter existing domain semantics or `growth_system`.
3. Add owner-composite foreign keys and indexes after validating existing key conventions; use safe/online index strategy appropriate to the repository's PostgreSQL migration runner.
4. Deploy code that can read the new schema with feature flag disabled; run a dry-run migration review and isolated QA environment proof first.
5. Enable transcript/run persistence behind the A1 flag, then typed read-only contracts, then explicit action execution only after separate acceptance and kill-switch review.
6. Never backfill raw historical conversations or import user data into agent memory as part of A1.

Rollback is code disablement plus forward correction, not destructive schema rollback after data has been written. Production migration approval, database execution and deployment are separate gates and are outside A0.2.
