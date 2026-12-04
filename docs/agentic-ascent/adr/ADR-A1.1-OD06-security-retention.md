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

## A1.1 closure record and scanner exception

**Accepted implementation revision:** `a7ab91a80f0df5af14e93a52621cfeb717e02a6c`.
**Verified base/main revision:** `5957761e035146c7cdbc018e3ead5e96b15b176f`.

The Product Owner recorded a limited formal-scanner exception for A1.1 foundation closure in the [official decision](https://github.com/AliMoharramy/ascent-study/pull/64#issuecomment-7402964404). The owner accepts the [current-head technical assessment](https://github.com/AliMoharramy/ascent-study/pull/64#pullrequestreview-6184110127), [CI #169](https://github.com/AliMoharramy/ascent-study/actions/runs/47274726223), and [CodeQL #169](https://github.com/AliMoharramy/ascent-study/actions/runs/47274726248) as alternative security evidence for that milestone. All four A1.1-R2 findings are accepted.

The formal security diff scanner did not complete. Its launcher returned `Review changes requires a non-bare Git worktree with a resolvable HEAD.` No formal scan result, artifact, or findings exist. The exception is not a clean scan result, finding dismissal, or general waiver. A successful formal security scan and resolution of applicable findings remain mandatory before Agent production activation. This exception covers the accepted implementation revision above; later implementation-code changes require renewed assessment. This closure follow-up records documentation only and does not change application code.

CI #169 and CodeQL #169 passed on the accepted implementation revision. Hosted CI recorded 354 unit tests, 287 PostgreSQL tests, 47 QA-isolation tests, 2 visual-cleanup tests, all ten visual comparisons passing, the production build, Docker/browser/HTTP smoke, and a 105.2 KB gzip budget result. The closure documentation update requires CI and CodeQL to be checked again on the resulting current PR head; the PR description records those checks. Local PostgreSQL was unavailable because this checkout had no `TEST_DATABASE_URL` and no Docker daemon; hosted disposable PostgreSQL supplied that evidence.

## Rollback and kill-switch procedure

Agent endpoints are off by default with `AGENT_ENABLED=false`. For emergency deactivation, set `AGENT_DISABLE_ALL=true` in the Agent runtime configuration and propagate that configuration through the normal application release process; this global switch takes precedence over `AGENT_ENABLED`. Verify the disabled response across the running instances, keep Agent/provider/mutation capability disabled while investigating, and do not re-enable without a reviewed fix and separate authorization. A1.1 currently has no production key provider or mutation adapter, and this work did not enable or deploy Agent.

If an Agent application release must be rolled back, restore the last known-good application version while leaving additive Agent tables and persisted records in place. Correct schema or data issues through a reviewed forward migration. Do not use a destructive down migration after data has been written, and do not serve restored Agent content until deletion-marker application and isolated-restore validation are available. Migrations remain explicit and are never run automatically at application boot. These are documented future operational steps; no production migration or rollback was performed for A1.1.

## Remaining production-activation gates

- Production key custody, provisioning, recovery, and rotation.
- Independent durable deletion markers and account-deletion integration.
- Enforced backup retention and separate backup-key custody, plus isolated restore rehearsal.
- Scheduled retention and key-rotation operations.
- Complete bounded export for all eligible records, including a supported pagination/archive path beyond the current per-request limit.
- Verified clarification answer/source provenance.
- Dependabot alert #7 investigation and resolution.
- Production authorization, consent, and environment controls.
- A successful formal security scan with applicable findings resolved.

Agent access and mutation execution remain disabled. No provider calls, domain mutation adapters, production data access, production migration, deployment, merge, or issue closure are authorized by this ADR update.
