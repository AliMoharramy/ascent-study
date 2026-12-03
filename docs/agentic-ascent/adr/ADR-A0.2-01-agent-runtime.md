# ADR-A0.2-01 — Bounded Agent runtime

**Status:** OD05 ratifies the bounded application-owned runtime direction over the existing provider adapter. This ADR does not select a provider/model, approve the separate Agent budget, authorize remote calls or enable a runtime.
**Date:** 2026-12-02
**Decision scope:** A1 runtime and provider boundary. This ADR does not authorize an Agent feature, production dependency, provider data transfer, migration, or deployment.

## Decision

Use a lightweight, application-owned orchestrator over the existing `remoteCall` provider adapter for A1. The model returns one strict, versioned proposal object per user turn. The server validates it, resolves only allowlisted read data, and executes no tool until the deterministic policy/consent/precondition checks pass. Keep domain adapters in server code; do not attach domain mutations as model-executable callbacks. Do not add the Vercel AI SDK as a production dependency in A1.

The provider-request, local-read, independent-write, concurrency, deadline and output-token ceilings are defined once in [the Harness limit table](../06-agent-harness-contracts.md#6-authoritative-initial-limits-cancellation-and-provider-budgets). Each planner request reserves and settles budget through `ai_budget_reservations`. A provider timeout or invalid object produces no executable proposal. OD05 ratifies these bounded runtime-contract ceilings as design limits, not active settings or cost quotas. Provider/model selection, the separate Agent budget and authorization for real remote calls remain open.

No streaming is required in A1. The UI may show persisted states such as “planning” or “saving”, but only a committed domain receipt can produce “saved”. A later UX may stream draft text if streaming stays clearly separate from authorization and receipts.

## Codebase evidence

[`src/server/ai.ts`](../../../src/server/ai.ts#L184) `remoteCall` already supplies the current transport boundary: configurable OpenAI-compatible base URL/model, environment key, timeout, JSON response mode, Zod parsing, budget reservation before fetch, usage settlement or uncertain reservation, and no open database transaction during network I/O. Callers use deterministic local fallbacks. [`src/domain/ai.ts`](../../../src/domain/ai.ts) contains typed output schemas and local deterministic implementations.

The current adapter is not a general agent: it uses `/chat/completions`, sends `system` and `user` strings, requests a JSON object with a fixed 700-token output ceiling, does not expose a tool registry, does not stream, and does not persist run/action state. Its schema parser is an output boundary, not a permission or domain-integrity check. Current default remote limits (20 calls/Game Day and USD 5/month) are in [`src/config/defaults.ts`](../../../src/config/defaults.ts); they are not approved Agent quotas.

## Options

| Option | Structured output | Tools and bounded execution | Provider portability | Budget/recovery/security | Maintainability and A1 fit |
|---|---|---|---|---|---|
| Extend current runtime | Existing Zod contract and JSON mode can return a strict action proposal; current schema is validated after parse | No implicit tool loop. Application owns a one-call planner and explicit server dispatch; iteration is added only by application code | Existing configurable OpenAI-compatible endpoint continues to support compatible vendors; provider-specific behavior stays at one adapter | Best fit for existing atomic reservation/settlement and `uncertain` handling. Requires new run/action persistence, policy and idempotent domain adapters, which the SDK would not replace | Smallest dependency and behavioral surface. Recommended for A1; no production package change |
| Version-pinned Vercel AI SDK | Current SDK supports structured generation and typed tool schemas | Supports tool calls, loop control and streaming. `execute` functions run when called by the model; a step-count limit bounds iteration count but does not authorize the tool or undo an executed side effect | First-party and OpenAI-compatible providers are supported; current provider is already OpenAI-compatible | Would still need per-provider-request budget reservation, context privacy, run persistence, policy/consent checks, domain transactions, operation keys and reconciliation. SDK approval/step hooks are not the authorization boundary | Useful abstractions but new dependency/API churn. Retain as a candidate only if later synthetic evaluation shows a measurable benefit |
| Lightweight custom orchestrator | Existing Zod schemas plus a strict Agent proposal schema | Application FSM makes one provider call, then locally dispatches known read/command adapters under policy; no model-directed loop in A1 | Provider-neutral at the existing `remoteCall` interface; current remote endpoints remain OpenAI-compatible | Can reserve before every model request and keeps policy/evidence out of the model. The team must own finite-state transitions and error mapping | Recommended architecture. This is a thin coordinator and registry, not a new framework or service |

## Version-pinned synthetic spike

An isolated temporary harness installed `ai@7.0.183`, `@ai-sdk/openai-compatible@3.0.96`, and `zod@4.6.7` outside the application dependency tree. The AI SDK release page showed those package releases as the current candidate set on 2026-12-02; the versions are pinned here for reproducibility, not adopted by the product.

The provider's `fetch` was replaced with a mock that asserted every request went to `https://mock.invalid/v1/chat/completions`. It supplied one synthetic English/Persian catalog-lookup tool call and one synthetic final response. The tool returned one in-memory fixture row. No provider, model, real user, database, network destination, or production secret was contacted. The temporary package tree and harness were removed after the run.

| Observation | Result |
|---|---:|
| Configured loop bound | `stepCountIs(2)` |
| Mock provider requests | 2 |
| Synthetic tool executions | 1 |
| AI SDK steps | 2 |
| SDK aggregated usage | 31 input tokens, 11 output tokens, 42 total |
| Final text | `Synthetic catalog result returned.` |

This verifies the pinned SDK can use a mocked OpenAI-compatible provider, bound this loop to two requests, expose aggregate token usage, and run an `execute` callback. It also confirms why tool execution must be guarded by application policy: the mock `execute` ran as soon as the model returned its tool call. A step cap is a loop bound, not a permission grant. Aggregated usage alone is insufficient to preserve current per-request reservations; an SDK adoption would need step-level reservations and reconciliation, or a request/fetch middleware that cannot bypass the existing budget gate.

The experiment is not a latency, cost, provider-compatibility, structured-output quality, streaming, or reliability benchmark. It did not invoke `remoteCall` end-to-end because that adapter's admission and accounting path requires the application database; its behavior above is established by source inspection. No production dependency was installed and no AI model was called.

## Runtime contracts implied by this decision

1. Define `UntrustedModelProposalV1` containing strict `AgentPlanV1`: bounded read descriptors and discriminated proposal-only action payloads, with evidence quotes and missing facts. Unknown fields, authority fields and unsupported action IDs reject the whole plan.
2. The model cannot invoke tools. After the one planning response, the application resolves no more than the locally bounded read descriptors and returns minimal server-validated facts to its own policy stage. Never expose a database handle, raw SQL, shell, arbitrary URL, or model-selected permission tier.
3. Keep provider planning, tool-policy evaluation, and domain execution as separate stages. The runtime cannot call a write adapter directly.
4. Reserve budget before the single external planner request using a stable run-scoped request identifier. Settle actual usage; preserve the reservation as uncertain when usage is unavailable or the transport outcome is unknown. Exhaustion stops and falls back to manual UI. A clarification answer is a new run with a fresh reservation and policy check.
5. Recheck sharing grants immediately before any provider request. Inside each A1.3 owner transaction, revalidate owner, feature flag, execution grant or approval, revocation state, action risk, target ownership, domain revision, fencing generation, and idempotency key while serialized against revocation.
6. Never hold a user transaction over provider I/O. For A1.3, the domain mutation/event/projection, action result and matching receipt commit together; an uncertain commit is reconciled by its original operation key before retry.
7. Treat model text, tool arguments, retrieved note content, and provider error bodies as untrusted. Do not render model claims as execution receipts or log raw prompts/results.
8. Revisit SDK adoption only with a second ADR based on a reproducible mocked comparison of strict output, per-step accounting, provider error taxonomy, loop/approval behavior, dependency footprint and maintenance cost.

## Consequences

- A1 reuses the established provider path and billing records while adding application-owned run/action contracts.
- The Agent is initially one-shot and non-streaming; a missing field or ambiguous entity returns a durable clarification instead of an unbounded tool loop.
- Read and write tools share a typed registry, but only the execution engine can invoke mutation adapters.
- SDK-generated usage or approval metadata may be useful later, but it never replaces the existing reservation ledger, consent model, user transaction, approval hash, or execution receipt.
- OD02, OD05 and OD06 ratify product and architectural direction only. A production provider/model, exact consent wording, separate Agent budget and technical retention, encryption/key-management and backup design remain unresolved.

## Primary technical references

- [AI SDK Tool Calling](https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling) — tool execution and `stopWhen` behavior.
- [AI SDK Loop Control](https://ai-sdk.dev/docs/agents/loop-control) — step limits and loop hooks.
- [AI SDK OpenAI-Compatible Providers](https://ai-sdk.dev/providers/openai-compatible-providers) — custom base URL, fetch override and usage metadata.
- [Vercel AI SDK releases](https://github.com/vercel/ai/releases) — pinned spike package versions; re-check before any later adoption.
