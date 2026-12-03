# A0.2 — A1 boundaries and owner ratification

**Status:** OD01–OD08 product and architecture decisions were ratified on 2026-12-03. The ratification sets product scope and architectural direction; it does not grant runtime permissions, provider/model-call consent, production migration approval, deployment authorization or permission to merge.
**Evidence baseline:** 1bff3aa508dc3b0caad5e16c8966b8d5df23aad1 (latest upstream main after PR #51)
**Authority:** [Official OD01–OD08 product-owner decision record](https://github.com/AliMoharramy/ascent-study/pull/50#issuecomment-7374084609).
**Traceability:** [RFC-001 delivery plan](04-delivery-and-acceptance.md), [issue #31](https://github.com/AliMoharramy/ascent-study/issues/31), [Epic #29](https://github.com/AliMoharramy/ascent-study/issues/29).

## 1. A1 implementation boundary

A1 is a narrow bilingual capture and verified-action slice. It depends on the completed A0.1 isolation gate (#30), A0.2 closure (#31), and separate implementation/design approvals. All feature flags start off. No mutating QA starts without a proven disposable app/database pair and run-scoped cleanup.

| Work item | Contract boundary | Required dependency and exit evidence |
|---|---|---|
| #32 — A1.1 durable state and authorization | Additive, owner-scoped conversation/message/run/action/permission/approval foundation, immutable operation keys, state machine, feature gates and kill switch. No provider calls or enabled write tools. | #30 and A0.2 acceptance; disposable DB migration rehearsal; owner isolation, key conflict, stale/revoked/altered approval and concurrency checks. |
| #33 — A1.2 bilingual intake and read context | Bounded Persian/English structured intake, normalization, provenance, missing-field/ambiguity handling and read-only dry-run proposals. Reuse the ratified runtime contract; no domain writes. | #32; mock-provider injection, malformed output, unknown tool, hallucinated ID, mixed-language, consent-denied and budget-exhaustion cases. |
| #34 — A1.3 verified focus/test/task actions | Only mutation.focus.manual_log, mutation.tests.log and mutation.personal_task.create. These are R1 candidates; dispatch requires implemented owner-scoped grants or exact confirmation plus every server-side gate and an authoritative receipt. | #32 and #33; disposable PostgreSQL idempotency, transaction, concurrency, receipt reconciliation, owner, stale and revoked-grant evidence. |
| #35 — A1.4 Archie workspace and Today entry | Dedicated workspace, bilingual composer, clarification/draft/approval cards, exact action diff, receipt/history and a compact Today entry that preserves existing Start/Resume/navigation. No global overlay or duplicate timer. | #32–#34; responsive, mixed RTL/LTR, keyboard/screen-reader, offline/reconnect, manual-flow, API/widget and existing Today V2 regression evidence. |

**Explicit A1 non-goals:** R2 execution, personal-task update, consequential correction adapters, proactive scheduling/notification jobs, durable questions beyond foreground clarification, autonomous plan generation/application, capacity exceptions, timer start/pause/resume/discard, Study Log remote analysis outside its current per-attempt consent, unconfirmed memory, vectors, multi-agent routing, voice, global quick capture, generic DB tools, production migration execution/deployment and any growth_system synchronization. Exact per-action confirmation does not make an R2 tool available in A1. A1 correction uses the existing manual Focus/Tests/Tasks workflow; A2 may add domain-specific correction only after its own target/version/approval contract. Existing manual workflows remain available when Agent is off.

## 2. OD01–OD08 decision matrix

The official comment above is the source of truth. These are ratified product decisions, with implementation constraints retained explicitly.

| ID / topic | Ratified decision |
|---|---|
| **OD01 — Autonomy** | Advisor by default. Managed autonomy is available only after explicit, revocable opt-in. The opt-in does not itself create a runtime grant. |
| **OD02 — Sharing and provider** | Require separate consent for sharing the current message and for each retrieved account-data category, purpose and provider. Select the actual provider only after privacy and quality review. |
| **OD03 — Entry points** | Provide a dedicated Archie workspace and a compact Today entry; preserve manual workflows. A global quick-capture overlay/shortcut is not included by this decision. |
| **OD04 — Proactive delivery** | Allow up to two configurable proactive prompt occasions per day, only by opt-in and without interrupting active focus. Exact delivery windows and channels are specified for A3, not by this ratification. |
| **OD05 — Runtime direction** | Use a bounded, application-owned orchestrator through the existing provider adapter and adopt the proposed bounded A1 runtime contract. A production provider/model and separate Agent budget require approval before real calls. |
| **OD06 — Persistence and protection** | Use PostgreSQL, 90-day conversation history and one-year receipt metadata. Apply application-level protection/encryption to sensitive fields with explicit key management and backup design. Final technical protection, deletion/export and backup-lifecycle specifications must precede affected persistence implementation. |
| **OD07 — Mutation scope** | Only mutation.focus.manual_log, mutation.tests.log and mutation.personal_task.create are A1.3 mutation candidates. No timer control, deletion or XP override. Execution needs the corresponding runtime grant or exact confirmation and every server-side gate. R2 execution remains unavailable in A1, even after exact confirmation. |
| **OD08 — Delivery sequence** | Deliver incrementally across A1–A5 with independent safety/evaluation gates. A6 remains optional. |

## 3. Architecture resolutions and owner decision boundary

OD05 ratifies the bounded application-owned orchestration direction and the proposed A1 runtime contract. The model returns an untrusted proposal; the server resolves bounded local reads and alone validates and dispatches eligible actions. The ceilings in [06 — Agent Harness contracts](06-agent-harness-contracts.md) constrain that design; they are not a production configuration, provider choice or cost budget.

| Area | Still unresolved | Gate |
|---|---|---|
| Provider, model and consent (OD02/OD05) | Select the actual provider/model after privacy and quality review; review processing region and provider retention terms; finalize consent wording for the current message and each data category/purpose. | No real provider/model call or private-data transfer until the provider/model choice, privacy review, separate Agent budget and consent/runtime gates are approved and implemented. |
| Agent budget (OD05) | Approve a distinct Agent budget and cost/quota policy. Existing general AI defaults of $5/month and 20 calls/Game Day are not Agent quotas. Bounded request/token ceilings do not set a spend limit. | No real provider/model call until the separate Agent budget and reservation/settlement behavior are approved and configured. |
| Sensitive-field protection and backups (OD06) | Specify protected fields, key custody, rotation, recovery and erasure; backup retention, restore and deletion propagation; export/delete behavior and any provider-side deletion. | Complete the technical protection and lifecycle design before affected tables, retention jobs or migrations. No production migration is authorized. |
| Proactive delivery (OD04) | Specify days, exact windows, timezone and DST policy, channels, quiet-hour interaction, scheduler cadence and next-visit fallback. | A3 design/acceptance gate. No proactive jobs in A1, and no prompt may interrupt active focus. |
| Runtime grants and R2 (OD01/OD07) | Implement owner-scoped, revocable grants, exact confirmation binding, freshness/fencing and server-side authorization. Ratification created no grant. | Only the three approved R1 candidates may be considered after #32–#34 gates. R2 tools are unavailable in A1 even with exact per-action confirmation. |
| Delivery and evaluation (OD08) | Maintain detailed child-issue acceptance criteria, independent safety/evaluation evidence and release gates for each increment. | A1 begins only after A0 acceptance and applicable design/implementation authorization. A6 is optional. |

Product-level ratification does not authorize runtime permissions, external provider consent, production migration execution, deployment, or automatic PR merge.

## 4. Ratification record maintenance

For any later amendment, record the decision ID, exact changed scope, owner, date, rationale and affected gates in an approved ADR or decision comment. Do not treat issue closure, PR merge, account login or general RFC acceptance as a runtime grant or provider consent.

Dependabot alert #7 remains a separate, uninspected security follow-up. This A0.2 record makes no claim that the vulnerability was assessed or resolved.

## 5. A0.2 closure evidence

The final PR description must record the exact final HEAD, verified main base, catalog/evaluation/schema validation, all ten mandatory visual comparisons, CI and CodeQL results. These checks must apply to the same final HEAD. Their results do not authorize A1 or merge the PR automatically.
