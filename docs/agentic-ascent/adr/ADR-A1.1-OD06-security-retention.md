# ADR-A1.1 — Durable encrypted Agent foundation

**Status:** Ratified for implementation under OD06-T1–T6, R1-F01–F04, and A1.1-R2 F01–F04. Production rollout remains gated on the evidence listed below.
**Owner decision:** [PR #64 ratification comment](https://github.com/AliMoharramy/ascent-study/pull/64#issuecomment-7391012976)
**Scope:** Additive Agent-only persistence, server-side encryption primitives, durable run/action state, export/deletion/retention helpers, and isolated restore validation. This does not authorize a provider integration, domain mutation adapter, production migration, deployment, merge, or enabling Agent flags.

## Ratified decisions

- Protect conversation messages and titles, action payloads and notes, clarification choices and answers, retained tool output, receipt summaries, action and approval hashes, and all other content-derived fingerprints. Persist answers only inside encrypted user messages; do not duplicate answer bytes in question rows.
- Use versioned AES-256-GCM field envelopes with a fresh 96-bit nonce, 128-bit tag, fresh per-envelope 256-bit DEK, and a replaceable server-side KeyProvider. AAD binds application, owner, table, column, record, content kind, and schema version. Use independent keys by environment. No plaintext fallback or key material in ordinary database rows.
- Rotate KEKs every 180 days and immediately after suspected compromise. Normal rotation rewraps DEKs. Compromise recovery uses fresh DEKs and re-encrypts content. Recovery and deletion markers remain independent of the database.
- Retain conversation content for 90 days from creation. Retain terminal action content for no more than 90 days after terminal outcome. Retain minimal receipt metadata and expired/revoked permission history for 365 days. Escalate unresolved unknown outcomes for manual handling after 30 days and never retry them automatically. Keep opaque operation tombstones until account deletion.
- Export versioned JSON scoped to the authenticated owner. Support owner-scoped redaction/deletion and preserve authoritative study records. Expired or redacted identity data must not reopen an operation key for dispatch.
- Limit retained backups to 30 snapshots and 35 days. Restore only in isolation; apply deletion markers and validate retention, keys, envelope authentication, and ownership before serving restored content.

Production KMS/vendor choice, key provisioning, recovery custodians, and the independent deletion-marker service are not selected here.

## Protected fields and stored metadata

| Data | Handling |
|---|---|
| Conversation titles and messages, action payloads/previews, question choices, receipt summaries | Encrypted field envelopes from first write; bounded before encryption |
| Action fingerprints, approval hashes, request fingerprints, run-step fingerprints | Encrypted envelopes; never stored as plaintext digests |
| Owner, row, action, operation and event identifiers; tool/category; state, timestamps, policy versions, permission scopes, lease generation | Minimal operational metadata needed for owner filtering, idempotency, fencing, and reconciliation |
| Passwords, session cookies, API credentials, provider credentials, DEKs and KEKs | Excluded from Agent tables and payloads |

The encrypted envelope uses AES-256-GCM and the key identifier plus wrapped DEK. Decryption fails closed on unsupported versions, malformed envelopes, missing keys, bad tags, or AAD mismatch. Content-free key-operation audit rows record envelope creation and can record rewrap, re-encryption, and recovery checks.

## Implementation and lifecycle behavior

Migration 0009 adds only Agent tables and owner-composite foreign keys. Approval rows reference actions through an owner-composite foreign key; actions have no reverse approval pointer, keeping archive insertion order acyclic and avoiding a retained dangling pointer after approval-history expiry. Content-bearing columns are nullable only where redaction or expiry removes the envelope; there is no plaintext compatibility column. The migration is additive and has not been run against production.

The persistence layer serializes owner operations through the existing withUserTransaction boundary. Run admission permits one active run per owner, idempotency fingerprints are encrypted, and leases use expiry, monotonic generation, token hashes, and fencing. A dispatching action whose lease expires becomes outcome-unknown. It is not automatically redispatched.

Agent, provider-call, managed-mode, and mutation-execution defaults are all off. Policy tests cover the global and mutation kill switches; the A1.1 dispatcher still rejects actions even if test flags are explicitly enabled because no mutation adapter is available in this milestone.

User confirmation accepts only the opaque presentation identifier. The presentation, exact action identity, summary hash, targets, expected revisions, field set, categories, policy version, and expiry are loaded from server storage. Current target revisions are checked when the action is admitted, presented, and approved. Authorization policy rejects invalid time, future, expired or revoked grants, stale grant/policy versions, and owner or scope mismatches.

A committed receipt requires the owner-scoped authoritative domain row and matching unique event evidence. Reconciliation holds the same owner transaction lock. Missing evidence can mark non-commit only after that lock is held; malformed or mismatched evidence leaves the action outcome unknown. No domain mutation adapter is included in A1.1, so this evidence path is not a live dispatch path.

Retention runs in bounded owner-scoped batches. Content expiry creates an opaque operation tombstone before removing action payloads and fingerprints. Unknown outcomes older than 30 days receive a manual-escalation marker and are not retried. Ordinary history deletion redacts conversation content while preserving operation tombstones, run/request replay protection, encrypted unknown-outcome reconciliation evidence, and authoritative study records/events. Disposable reset is confined to the PostgreSQL test fixture. A1.1 exposes no account-deletion helper: true account deletion remains gated on a trusted lifecycle boundary that blocks new admission and commits an independent deletion marker before physical removal.

The JSON export decrypts only records selected by the authenticated owner ID and omits keys and content-derived hashes. It enforces expiry before decryption: expired messages and question rows are omitted, expired titles and terminal action payloads are redacted, receipt summaries expire after 90 days, and minimal receipt metadata remains for up to 365 days. Exports are bounded to 2,000 records, 5 MiB decrypted content, and 10 MiB serialized JSON. A 365-day metadata audit records only owner, time, outcome, row count, byte count, and a failure code; plaintext is never logged or cached. Clarification answers remain in encrypted user-message content; question rows store only encrypted choices and a pointer to the source message.

## A1.1-R2 API and security boundary corrections

A1.1-R2 adds a small session-authenticated HTTP surface for local conversation storage and owner-scoped export. The API rejects caller-supplied owner IDs and generates persisted row IDs and times through server dependencies. Request JSON is streamed with a 64 KiB cap; schemas are strict. Mutating requests use CSRF, all Agent routes pass the shared QA attestation and per-user request limiter, and private responses including errors and exports are marked private and no-store.

Read/export retention is applied independently of cleanup. Expired messages and question rows are omitted, titles are nulled at expiry, terminal action payloads and previews are nulled at terminal time plus 90 days, and receipt summaries are nulled at 90 days while receipt metadata is retained through its one-year expiry. Exports fail closed above the row, plaintext, or response-size limits and record content-free audit metadata.

DEK rewrap authenticates the existing content ciphertext with the trusted owner/table/column/record AAD before rotating the wrapped key. Normal KEK rotation leaves content ciphertext unchanged. Tampering or AAD substitution fails before persistence or success-audit writes.

## Restore and backup boundary

The restore validator accepts an encrypted snapshot and an injected deletion-marker store, filters to the requested owner, drops expired content, requires historical keys to authenticate retained envelopes, and fails closed if the marker store is unavailable. The synthetic backup-retention helper enforces 30 snapshots and 35 days.

These are isolated contracts and helpers. They do not alter the live backup service, provide an independent durable marker service, provision a separate backup key, or perform a database restore. Existing production snapshot pruning is count-based; age enforcement, backup-key custody, marker durability, and restore rehearsal remain release gates. Agent ciphertext must not be served from a restored database until those gates are implemented and validated.

## Verification evidence and remaining gates

Fresh local R2 verification: `npm run typecheck`, `npm run lint`, and the full unit suite passed (354 tests across 33 files); `npm run perf:budget` passed at 104.4 KB gzip against a 200 KB budget; the schema/migration registration test passed; and `npm run build` passed with the existing nested-checkout lockfile tracing warning. This checkout has no `TEST_DATABASE_URL`, so the new disposable PostgreSQL HTTP, persistence, retention, deletion, and rewrap tests are delegated to hosted PR CI. The current final-head CI, CodeQL, and formal scan receipts are published in the PR description.

Latest local evidence: `npm run typecheck` and `npm run lint` passed; the synthetic Vitest suite passed (33 files, 352 tests); focused crypto/contract/restore tests passed (3 files, 23 tests); QA isolation passed (47 tests); visual cleanup regressions passed (2 tests); and the schema parity test passed (1 test). `npm run perf:budget` passed at 104.4 KB gzip against a 200 KB budget. `npm run build` passed; Next.js warned that the nested checkout and parent workspace both contain lockfiles and selected the parent as tracing root. Regression coverage now covers presentation expiry binding, terminal timestamps and retention after permission revocation, reconciliation, and multi-action run resolution after a sibling expires.

The disposable PostgreSQL suite cannot run in this workspace because `TEST_DATABASE_URL` is not configured; the local runner refuses production fallback. The first hosted PostgreSQL run on `8ccf7b5400bb3a803fdc75f46fdfc5febaf19748` exposed wrapped-unique-error mapping, a fixture that conflicted with the app's singleton user constraint, timestamp normalization, and a cyclic approval/action reference. Those fixes are in the current code. An intermediate API-published revision then had malformed `src/db/schema.ts` bytes; corrected UTF-8 blobs were verified on the GitHub raw file before validation. Final code head `53003199ea6a8deae6072b4a17f8903ad18e2abb` passed hosted CI run `47230292949`: 33 PostgreSQL test files and 277 tests passed, including all 11 Agent persistence tests, populated two-owner export isolation, disposable migration/race checks, QA isolation, production build and the Docker/browser/HTTP smoke. The visual-evidence job passed all ten mandatory comparisons, and CodeQL run `47230292977` passed on the same head. The Agent PG export-isolation fixture drops `uq_users_singleton` only in its random disposable schema, creates two synthetic users, and verifies that neither owner's conversation or message appears in the other owner's export. The production schema constraint is unchanged.

Independent review identified six lifecycle defects across approval expiry, revocation retention, reconciliation, multi-action run aggregation, and redaction state handling. PostgreSQL regression cases now cover approval expiry, revocation retention, both reconciliation outcomes, sibling expiry, and queued/running/awaiting-user redaction. A later delta review found no security bypass or archive-order defect; the noted stale cached approval pointer was removed. The reviewer did not execute tests. The R1 formal scan attempt did not produce an artifact because the launcher rejected that working-tree snapshot as lacking a resolvable non-bare Git HEAD. A1.1-R2 requires a supported checkout and exact final-head scan; its artifact and findings are recorded with the current PR evidence.

Issue #32's authenticated boundary is implemented with `POST /api/agent/conversations`, `POST /api/agent/conversations/[id]/messages`, and `GET /api/agent/export`. All routes use the shared `api()` wrapper; owner identity comes only from the session, writes use CSRF, per-user rate limiting and QA proof, and private responses use no-store headers. Requests are strict and bounded. The routes only persist user content and export owner data; they do not call providers, dispatch domain mutations, or expose arbitrary state transitions. Agent access remains off by default, the global kill switch wins, and the missing production key provider returns unavailable.

No production key has been created or provisioned. No real provider call, domain mutation adapter, production data access, migration, deployment, merge, or growth_system work is included. Agent and mutation flags remain off. PR #64 remains a draft pending independent review and issue #32 acceptance. Dependabot #7 is a separate task.

**Current gate:** BLOCKED — this foundation can be marked ready only after the exact final PR head passes CI, CodeQL, the formal security diff scan, and independent review. Production rollout remains separately gated on operational retention and KEK rotation, production key custody and recovery, durable deletion markers, backup age/key handling, answer/question provenance, and isolated restore gates above.


