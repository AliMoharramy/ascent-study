# A0.2 — Agent Harness contracts

**Status:** The bounded A1 runtime contract and OD01–OD08 product direction are ratified; this document does not enable a runtime or grant execution permission.
**Evidence baseline:** `1bff3aa508dc3b0caad5e16c8966b8d5df23aad1`
**Related:** [runtime ADR](adr/ADR-A0.2-01-agent-runtime.md), [tool catalog v1](tool-catalog.v1.json) and its [metadata schema](tool-catalog.v1.schema.json), [persistence](07-persistence-and-migrations.md), [permissions and privacy](08-permissions-and-privacy.md).

## 1. Harness boundary

The Harness is a server-side coordinator around the existing domain. It owns conversation/run/action state, policy evaluation, provider calls, and durable receipts. It does not own study truth, rewards, course progress, scheduling rules, or arbitrary database access. Existing domain services and projections remain authoritative.

For each submitted user turn, the model may classify intent, extract typed fields, explain a result, and return one untrusted typed proposal. The model has no callable domain tools and does not direct a tool loop. It cannot supply an owner ID, lower risk, invent an authoritative revision or approval, claim that an operation succeeded, directly dispatch a domain mutation, or reach arbitrary network/SQL/shell capabilities. A server-owned execution gateway validates each proposal against the catalog and current account state, resolves local reads, then calls only the narrow domain adapter.

| Component | Contract |
|---|---|
| Request/API adapter | Authenticate session and CSRF; derive `userId`; enforce existing mutation rate limits; accept a client request key; never accept owner identity from model arguments. |
| Run coordinator | Create/reuse a durable run by authenticated owner and client key; acquire the durable per-owner admission lease; enforce the single limit table in §6, cancellation and kill switches. |
| Context builder | Resolve only bounded, owner-scoped facts; carry server-owned source refs, observed time, revisions and provenance; distinguish consent for the current user message from consent for each retrieved account-data category. |
| Provider adapter | Reuse the current OpenAI-compatible transport/admission path where practical; timeout and bound output; no DB transaction or advisory lock across network I/O. |
| Proposal parser | Parse one strict `UntrustedModelProposalV1` containing `AgentPlanV1`; reject unknown fields, invalid enums, unsupported action kinds, ungrounded values and unsafe or unresolved entities. |
| Policy engine | Resolve static risk, data class, execution grant, user mode, quiet hours, action-specific limits and confirmation requirement. |
| Tool registry | Expose only catalog entries enabled for the milestone; tool metadata and schemas are server-owned and versioned. |
| Execution gateway | Revalidate authorization, fencing and target preconditions inside the owner transaction; call one domain adapter that commits the domain result and matching receipt atomically; reconcile only an uncertain commit by its original operation key. |
| Delivery adapter | Persist the message/job first; deliver through existing app surfaces; never use a notification as the only record of a pending or completed action. |

## 2. Request and execution sequence

```mermaid
sequenceDiagram
  actor U as User
  participant API as Authenticated API
  participant H as Harness
  participant P as Policy + consent
  participant M as Model provider
  participant X as Execution gateway
  participant D as Existing domain service
  participant DB as PostgreSQL
  U->>API: Message + client request key
  API->>H: userId from verified session
  H->>DB: Create/reuse run; acquire owner admission lease
  H->>P: Classify categories, mode, grant, limits
  P-->>H: Allowed context and provider-call decision
  H->>M: One typed planning request, only if current-turn and category consent allow
  M-->>H: Untrusted AgentPlanV1; never mutation authority
  H->>DB: Resolve up to eight bounded local read descriptors; release transaction
  H->>P: Validate risk, grant, approval and target freshness
  alt needs confirmation or clarification
    H->>DB: Persist pending action/question and expiry
    H-->>U: Ask one focused question or confirmation
  else eligible for execution
    H->>DB: Persist immutable action intent and operation key
    H->>X: Dispatch validated action
    X->>D: Narrow typed call with owner/key/revision
    D->>DB: Owner transaction rechecks grant, fence and revisions; writes domain/event/action state/receipt
    D-->>X: Committed result or uncertain commit outcome
    X->>DB: Reconcile by original operation key only if commit outcome is uncertain
    H-->>U: Report only the recorded outcome
  end
```

A read descriptor is a local server resolution, not a provider request or model-directed tool call. The single planning response may name bounded read descriptors and up to four action proposals. The application resolves those descriptors after the planning response, validates the completed action facts, and then applies policy. If required information is missing, it persists a focused clarification; the user's answer starts a new interactive run with fresh consent, authorization, budget and limit checks. It is not a continuation request hidden inside the prior run.

If the process loses the response to an owner transaction, retry/reconciliation must look up the same immutable operation key because the domain write and receipt commit together. It must not issue a second logical action with a fresh key. If lookup cannot prove whether the transaction committed, mark it `outcome_unknown`, stop automatic retries, and present a truthful recovery path.

## 3. Run and action state machines

Run states:

`queued → running → awaiting_user | partially_completed | completed | failed | cancelled | outcome_unknown`

- `awaiting_user` is parked and releases the active-run lease. A linked answer or confirmation is a new run referencing the live question/action and version; it rechecks consent and policy.
- `partially_completed` records a mixed set of committed and failed/rejected/cancelled child actions after no child remains pending. Earlier committed children are never replayed.
- Terminal states are immutable except an audited reconciliation transition from `outcome_unknown` to `completed`, `partially_completed` or `failed` after authoritative domain lookup.
- Provider timeout, refusal, malformed output, read/action limit, budget exhaustion and cancellation are explicit outcomes. None means success.
- A repeated `(user_id, client_request_id)` returns the original run/result. Same key with a different normalized request hash is a conflict.
- At most one run per owner may hold an unexpired processing lease (`queued` or `running`); action dispatch occurs while its run remains `running`. A parked `awaiting_user` run is not an active processor; another turn may only supersede it by explicitly expiring/cancelling its open question/action or link to it as the clarification child.

Action states:

`proposed → awaiting_user | approved | rejected | expired`; `awaiting_user → approved | rejected | expired`; `approved → dispatching → committed | failed | outcome_unknown`; `outcome_unknown → reconciled_committed | reconciled_failed`

An action needing a clarification or exact confirmation moves to `awaiting_user`; an action allowed under an active grant may move from `proposed` to `approved` through a server-recorded policy decision. Only the server can advance either path. `committed` requires a domain transaction/event result; an uncertain dispatch can move only through reconciliation using the original operation key. A rejected, expired, failed or revoked action cannot later execute. Approval binds the exact canonical action hash, owner, target IDs, server-read revisions, field set, risk, data categories and expiry. Any change creates a new proposal and decision. Terminal `outcome_unknown` is reconciled with the original operation key to either a proven committed or failed result; it never returns to `approved` for a new dispatch. `reconciled_committed` and `reconciled_failed` are the terminal action states after reconciliation. A rejected or expired action also cannot transition directly to dispatching.

Question states:

`open → answered | expired | cancelled`; `snoozed` is reserved for the later A3 proactive-question contract and is unavailable in A1.

A question answer is an explicit user fact and a new user turn, not an execution grant. Silence never supplies a value, means zero, or approves an action. A changed target or stale revision after answer returns the action to clarification/confirmation in the new run.

Receipt outcomes are `committed`, `failed`, `rejected`, `outcome_unknown`, `reconciled_committed`, or `reconciled_failed`. A `CommittedActionReceiptV1` is emitted only for `committed` or `reconciled_committed` and is built from the authoritative domain record/event. Failures and unknown outcomes carry no success receipt; the model cannot create or edit any receipt.

## 4. Policy, permissions and approvals

The policy engine evaluates in this order: authenticated owner → feature/kill-switch availability → data-sharing consent for each outbound category → execution mode/grant → static tool risk → target ownership/visibility → input completeness → current revision/preconditions → rate/quota/quiet hours → required confirmation → dispatch. A denial at any stage is fail-closed and produces an actionable, non-sensitive explanation.

- Static catalog risk is not model-adjustable. Model confidence and natural-language assurances never lower risk.
- Advisor-only is the default until the user separately enables a managed-autonomy execution grant. RFC approval, app sign-in, data-sharing consent and confirmation of one action are not substitutes for that grant.
- The current user-authored message requires its own `agent_conversation` consent. Any retrieved or appended account data separately requires its matching category, purpose and provider-sharing consent. The former does not authorize even local retrieval for provider context, and neither grants execution permission. Recheck all applicable grants immediately before the single provider request. See [08](08-permissions-and-privacy.md).
- Destructive operations, XP/score overrides, arbitrary deletion, auth/credential operations, arbitrary network access and generic record updates are not in the catalog.
- Sensitive or ambiguous data, unverified entity selection, stale expected revision, missing required fact, or any mismatch between approved hash and dispatch payload blocks execution.
- Policy changes, user mode changes and grant revocation are audited. Revocation prevents new dispatches and cancels pending actions; an already committed domain operation is not silently rolled back.

## 5. Idempotency, concurrency and domain transaction boundary

Every client turn, local read resolution, action and domain operation has a distinct durable ID. The server derives operation keys from a random persisted key or a deterministic namespace tied to the immutable action ID; never derive them from model-selected text alone. Persist the key before dispatch and enforce a unique `(user_id, operation_key)` constraint. Domain adapters pass the same key into the existing event/idempotency mechanism where available.

- A retry with the same key and same canonical payload returns the original receipt.
- A retry with the same key but a different payload is rejected as a conflict.
- A different key with a semantically duplicate action is detected where the domain has a natural uniqueness boundary; otherwise it is surfaced as a duplicate candidate for confirmation and is not silently merged.
- Each A1.3 adapter revalidates the authenticated owner, exact active execution grant or approval, policy version and revocation state, action hash, expected target revisions and current fencing generation inside one owner-scoped `withUserTransaction`, under the same owner/permission lock used by revocation.
- The domain row/event/projection, stable operation key, final action state and matching success receipt commit atomically in that transaction. No unprotected check-then-dispatch gap is allowed; if a domain service cannot participate in this transaction, defer its adapter from A1.3 until it can. Provider calls, questions and notification delivery remain outside DB transactions/advisory locks.
- Multi-action plans are not one implicit transaction. Persist each dependency edge, execute each eligible action independently in a deterministic topological order, and report truthful partial completion. A1.3's three domain writes are independent; dependent plans remain deferred. Do not retry committed children when a later user turn resumes the parent.
- Corrections use an explicit inverse/compensation operation if the domain supports one, or a new user-approved correction. Never delete or rewrite history to simulate rollback.

## 6. Authoritative initial limits, cancellation and provider budgets

This is the single source of bounded A1 runtime-contract limits ratified under OD05. They are guardrails, not measured SLOs, active runtime settings, provider/model selection or the separately approved Agent budget.

| Limit | A1 proposal | Behavior when reached |
|---|---:|---|
| Provider planning requests | 1 per submitted interactive run | Stop on timeout/refusal/malformed output; no implicit retry or provider tool loop |
| Local read resolutions | Up to 8 per run; each output ≤20 records and ≤8 KiB serialized | Stop and ask the user to narrow the request; do not omit a required fact silently |
| Independent write actions | Up to 4 per run | Keep unexecuted proposals pending and report exactly which child actions committed |
| Active interactive processing | 1 leased run per owner | Reject or queue a competing turn; never run two dispatchers concurrently for one owner |
| Foreground deadline | 30 seconds hard limit for the complete run | Cancel work not yet dispatched; any uncertain dispatch enters reconciliation, not a fresh write |
| Provider output | Initially 700 tokens per request; configurable and evaluated | Reject oversized/malformed output; never retry with an unbounded response |
| Clarification answer | A subsequent run with the same per-run limits and fresh checks | Link to the open question/action; it is not counted as another planner request in the prior run |
| Write retry | No blind retry; reconcile by the original action and operation key | Retry only after authoritative proof that no commit occurred and policy still permits it |

Limits must be config-backed and visible in content-free telemetry. Reserve budget before the one provider request, then settle from reported usage; unreported/ambiguous usage remains uncertain under existing AI budget behavior. A run-level maximum does not replace per-request admission.

Cancellation is cooperative before dispatch. After a domain transaction commits, cancellation changes delivery/reporting state but does not imply the mutation was undone. A global kill switch disables new provider calls and new action dispatches; a mutation-only switch leaves local reads and existing manual app flows available. User revocation applies to that user's pending work immediately.

## 7. Observability and audit

Record minimal structured metadata: run/action IDs, owner-scoped identifiers (not email), catalog and prompt version, provider/model, start/end timestamps, local resolution count, tool IDs, static risk, decision reason code, grant/consent version IDs, input/output token counts when returned, reservation status, idempotency key hash, domain receipt reference, state transition and error class. Agent calls must use a fixed low-cardinality purpose and a redacted AI telemetry path: `ai_calls.request_summary` and `response_json` contain only a fixed redaction marker, status and allowlisted error code. Do not pass raw Agent text, prompts, completions, tool outputs, source text, private titles or inferred health/sleep details to generic telemetry; current `remoteCall` logging is not content-safe by default for arbitrary Agent payloads.

Audit records are access-controlled, append-only by application convention, and support account export/deletion policy. Do not label an operation successful based on model text or HTTP status alone; success requires the authoritative domain result/receipt. Metrics should cover run outcome, clarification rate, stale revision, duplicate suppression, consent denial, provider timeout, unknown outcome, quota and action reconciliation. Avoid user-content labels and small cohorts that reveal behavior.

## 8. Required A1 conformance checks

Before enabling any A1 execution path, validate catalog shape and compile every tool input/output plus `AgentPlanV1`, `UntrustedModelProposalV1`, `ValidatedExecutionCommandV1`, `CommittedActionReceiptV1`, and the JSONL corpus against draft-07 schemas. Validate every stored proposal example and A1 command/receipt pair; enforce unique tool IDs, permitted classes, bounded input/output schemas, no forbidden capabilities and references only to known tools or an explicit no-tool result. JSON Schema validates structure and primitive bounds; a companion semantic pass must check owner/tool/target compatibility, complete test-count arithmetic, local date/Game Day/rollover consistency, timezone/DST resolution, revisions, provenance, dependencies and commit-to-receipt consistency. Demonstrate with synthetic fixtures and isolated test data that an unauthenticated request cannot select an owner; a denied consent/grant blocks the provider/dispatch path; model-supplied risk/revision/owner/approval/receipt fields are rejected; duplicate requests produce one logical mutation; stale revisions require a new decision; provider calls happen outside DB transactions; partial success is reported accurately; and the kill switch stops dispatch. These are future acceptance criteria, not evidence that the feature exists today.
