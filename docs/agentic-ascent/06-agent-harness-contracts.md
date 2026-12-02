# A0.2 — Agent Harness contracts

**Status:** Proposed A1 implementation contract; owner ratification required for OD01–OD08. No runtime is enabled by this document.
**Evidence baseline:** `272204d95423a8e6fa512f7677868ceda8cab74d`
**Related:** [runtime ADR](adr/ADR-A0.2-01-agent-runtime.md), [tool catalog v1](tool-catalog.v1.json), [persistence](07-persistence-and-migrations.md), [permissions and privacy](08-permissions-and-privacy.md).

## 1. Harness boundary

The Harness is a server-side coordinator around the existing domain. It owns conversation/run/action state, policy evaluation, provider calls, and durable receipts. It does not own study truth, rewards, course progress, scheduling rules, or arbitrary database access. Existing domain services and projections remain authoritative.

The model may classify intent, extract typed fields, explain a result, and return a typed proposal. It cannot supply an owner ID, lower risk, invent a revision, claim that an operation succeeded, directly dispatch a domain mutation, or reach arbitrary network/SQL/shell capabilities. A server-owned execution gateway validates each proposed action against the catalog and current account state, then calls the narrow domain adapter.

| Component | Contract |
|---|---|
| Request/API adapter | Authenticate session and CSRF; derive `userId`; enforce existing mutation rate limits; accept a client request key; never accept owner identity from model arguments. |
| Run coordinator | Create/reuse durable run by owner and client key; enforce run state machine, step/tool/time/token limits, cancellation and kill switch. |
| Context builder | Load only bounded, owner-scoped facts; carry source IDs, observed time, revisions and provenance; check provider-sharing consent before every remote call. |
| Provider adapter | Reuse the current OpenAI-compatible transport/admission path where practical; timeout and bound output; no DB transaction or advisory lock across network I/O. |
| Proposal parser | Parse one strict versioned JSON envelope; reject unknown fields, invalid enums, extra prose where a typed envelope is required, and unsafe or unresolved entities. |
| Policy engine | Resolve static risk, data class, execution grant, user mode, quiet hours, action-specific limits and confirmation requirement. |
| Tool registry | Expose only catalog entries enabled for the milestone; tool metadata and schemas are server-owned and versioned. |
| Execution gateway | Re-read target and preconditions; bind approval, operation key and expected revision; call one domain adapter; persist receipt/reconciliation state. |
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
  H->>DB: Create or return durable run
  H->>P: Classify categories, mode, grant, limits
  P-->>H: Allowed context and provider-call decision
  H->>DB: Read bounded owner-scoped snapshot; release transaction
  H->>M: Typed context only, if independent data-sharing grant allows
  M-->>H: Typed answer/proposal; never mutation authority
  H->>P: Validate risk, grant, approval and target freshness
  alt needs confirmation or clarification
    H->>DB: Persist pending action/question and expiry
    H-->>U: Ask one focused question or confirmation
  else eligible for execution
    H->>DB: Persist immutable action intent and operation key
    H->>X: Dispatch validated action
    X->>D: Narrow typed call with owner/key/revision
    D->>DB: Domain record + event in existing transaction
    D-->>X: Domain result
    X->>DB: Persist/reconcile receipt
    H-->>U: Report only the recorded outcome
  end
```

If the process crashes after a domain commit but before the Harness receipt, retry/reconciliation must look up the same immutable operation key. It must not issue a second logical action with a fresh key. If the domain cannot prove whether an operation committed, mark it `outcome_unknown`, stop automatic retries, and present a truthful recovery path.

## 3. Run and action state machines

Run states:

`queued → running → awaiting_user | completed | failed | cancelled | outcome_unknown`

- `awaiting_user` may resume only from an authenticated user answer/confirmation that references the still-live question/action and its version.
- Terminal states are immutable except an audited reconciliation transition from `outcome_unknown` to `completed` or `failed` after authoritative domain lookup.
- Provider timeout, refusal, malformed output, tool limit, budget exhaustion and cancellation are explicit outcomes. None means success.
- A repeated `(user_id, client_request_id)` returns the original run/result. Same key with a different normalized request hash is a conflict.

Action states:

`proposed → awaiting_confirmation → approved → executing → succeeded | failed | outcome_unknown`

Actions that policy allows under an active grant may move `proposed → approved` through a server-recorded policy decision; the model cannot approve itself. A rejected/expired/revoked action is terminal and cannot later execute. Approval is bound to the exact canonical action hash, owner, target IDs, expected revisions, amount/field set, risk, data categories and expiry. Any change creates a new proposal and requires a new decision.

Question states:

`open → answered | snoozed | expired | cancelled`

A question answer is an explicit user fact, not an execution grant. Snoozing or silence never supplies a value, means zero, or approves an action. A changed target or stale revision after answer returns the flow to clarification/confirmation.

## 4. Policy, permissions and approvals

The policy engine evaluates in this order: authenticated owner → feature/kill-switch availability → data-sharing consent for each outbound category → execution mode/grant → static tool risk → target ownership/visibility → input completeness → current revision/preconditions → rate/quota/quiet hours → required confirmation → dispatch. A denial at any stage is fail-closed and produces an actionable, non-sensitive explanation.

- Static catalog risk is not model-adjustable. Model confidence and natural-language assurances never lower risk.
- Advisor-only is the default until the user separately enables a managed-autonomy execution grant. RFC approval, app sign-in, data-sharing consent and confirmation of one action are not substitutes for that grant.
- Independent data-sharing consent is category-scoped, purpose-scoped, provider-scoped where feasible, versioned and revocable. Consent is checked again for each provider request. See [08](08-permissions-and-privacy.md).
- Destructive operations, XP/score overrides, arbitrary deletion, auth/credential operations, arbitrary network access and generic record updates are not in the catalog.
- Sensitive or ambiguous data, unverified entity selection, stale expected revision, missing required fact, or any mismatch between approved hash and dispatch payload blocks execution.
- Policy changes, user mode changes and grant revocation are audited. Revocation prevents new dispatches and cancels pending actions; an already committed domain operation is not silently rolled back.

## 5. Idempotency, concurrency and domain transaction boundary

Every client turn, tool request, action and domain operation has a distinct durable ID. The server derives operation keys from a random persisted key or a deterministic namespace tied to the immutable action ID; never derive them from model-selected text alone. Persist the key before dispatch and enforce a unique `(user_id, operation_key)` constraint. Domain adapters pass the same key into the existing event/idempotency mechanism where available.

- A retry with the same key and same canonical payload returns the original receipt.
- A retry with the same key but a different payload is rejected as a conflict.
- A different key with a semantically duplicate action is detected where the domain has a natural uniqueness boundary; otherwise it is surfaced as a duplicate candidate for confirmation and is not silently merged.
- Recheck mutable target ownership and revision immediately before dispatch. Per-user advisory locks are held only inside the local domain transaction; never across provider calls, questions or notification delivery.
- Domain record and domain event must remain atomic under the current `withUserTransaction`/event-store conventions. Harness receipts are inserted in the same transaction only where they share the connection and transaction boundary; otherwise reconciliation by operation key is required.
- Multi-action plans are not one implicit transaction. Persist and execute each action independently in a deterministic order, with dependency links and truthful partial completion. Do not retry successful children when resuming the parent.
- Corrections use an explicit inverse/compensation operation if the domain supports one, or a new user-approved correction. Never delete or rewrite history to simulate rollback.

## 6. Limits, cancellation and provider budgets

The following are proposed initial ceilings for A1; ratify values in OD07 before implementation. These are engineering guardrails, not measured SLOs:

| Limit | A1 proposal | Behavior when reached |
|---|---:|---|
| Model steps per run | 2 | Stop, persist `step_limit`, return partial work without claiming completion |
| Tool calls per run | 4 total; at most 2 remote/provider round trips | Stop and ask the user to narrow or continue in a new run |
| Read output | 20 records and 8 KB serialized per call | Truncate with explicit `truncated=true`, never silently omit required facts |
| Provider output | 700 tokens per request initially, aligned to current adapter cap | Parse failure or bounded answer; never retry unbounded |
| Wall time | 20 seconds foreground; scheduled work has separate short lease | Cancel provider request; persist timeout/unknown if dispatch outcome is uncertain |
| Concurrent active runs | 1 interactive run per owner; later messages queue/reuse deterministically | No competing mutations for one account |
| Per-action retries | 1 automatic retry only when idempotency outcome is provably safe | Otherwise set `outcome_unknown` and reconcile |

Limits must be config-backed, visible in telemetry without prompt/content logging, and independently capped by provider/account budget admission. Each provider round trip requires a budget reservation before network I/O, then settlement from reported usage; unreported/ambiguous usage remains reserved/unknown per current AI budget behavior. A run-level maximum does not replace per-request admission.

Cancellation is cooperative before dispatch. After a domain transaction commits, cancellation changes delivery/reporting state but does not imply the mutation was undone. A global kill switch disables new provider calls and new action dispatches; a mutation-only switch leaves local reads and existing manual app flows available. User revocation applies to that user's pending work immediately.

## 7. Observability and audit

Record minimal structured metadata: run/action IDs, owner-scoped identifiers (not email), catalog and prompt version, provider/model, start/end timestamps, step and tool IDs, static risk, decision reason code, grant/consent version IDs, input/output token counts when returned, reservation status, idempotency key hash, domain receipt reference, state transition and error class. Do not store raw provider prompts, full model completions, source text, private titles or inferred health/sleep details in general logs.

Audit records are access-controlled, append-only by application convention, and support account export/deletion policy. Do not label an operation successful based on model text or HTTP status alone; success requires the authoritative domain result/receipt. Metrics should cover run outcome, clarification rate, stale revision, duplicate suppression, consent denial, provider timeout, unknown outcome, quota and action reconciliation. Avoid user-content labels and small cohorts that reveal behavior.

## 8. Required A1 conformance checks

Before enabling any A1 execution path, demonstrate with synthetic fixtures and isolated test data that: an unauthenticated request cannot select an owner; every tool is catalog-registered; a denied consent/grant blocks the provider/dispatch path; model-supplied risk/revision/owner fields are ignored or rejected; duplicate requests produce one logical mutation; stale revisions require a new confirmation; provider calls happen outside DB transactions; partial success is reported accurately; and the kill switch stops dispatch. These are acceptance criteria for future implementation, not evidence that the feature exists today.
