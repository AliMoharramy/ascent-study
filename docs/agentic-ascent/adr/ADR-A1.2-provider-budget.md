# ADR-A1.2 — Provider and Agent budget decision record

**Status:** Pending owner, privacy, security, and quality approval. A1.2 remains mock-only; this record does not select a provider or model, authorize remote calls, or enable a runtime.
**Date:** 2026-12-04
**Scope:** Provider data processing and isolated Agent request/token/cost controls for bounded bilingual intake.

## Decision

No production provider or model is approved for A1.2. The A0.2 runtime ADR explicitly leaves both provider/model selection and the separate Agent budget open. Keep `agentIntakeRuntimeDefaultsV1` disabled; do not bind this coordinator to `remoteCall`, which uses the general AI budget and a logging path that is unsuitable for arbitrary Agent message/context payloads. The only provider adapter in this change is an injected port used by synthetic tests. No API route or environment switch connects it to a real provider.

The existing configurable OpenAI-compatible endpoint is not a reviewable provider/model candidate by itself: its exact vendor, model revision, processing region, retention terms, and Persian quality are not fixed by repository configuration. The named combinations below are screening candidates for a future synthetic-only comparison, not a selection, account approval, or authorization to transfer user content.

## Candidate comparison and unresolved evidence

| Candidate | Structured output | Region and retention | Persian and mixed-language evidence | A1.2 outcome |
|---|---|---|---|---|
| Injected synthetic adapter | Strict local `UntrustedModelProposalV1` Zod parser; response is deterministic fixture data | No external processing | Unit fixtures cover Persian numerals, Jalali dates, mixed-script entity names, DST and clarification; they do not measure model quality | Accepted for local tests only |
| OpenAI API / `gpt-6.2-sol` using Responses structured output | The current model page lists the exact API ID and structured outputs; the structured-output guide documents schema-constrained Responses. Adapter compatibility with this contract, refusals, incomplete responses, and the supported JSON Schema subset still needs a fixture trial. [GPT-6.2 Sol model](https://developers.openai.com/api/docs/models/gpt-6.2-sol), [structured-output guide](https://developers.openai.com/api/docs/guides/structured-outputs?api-mode=responses) | Intended account, processing region, retention, training use, subprocessors, deletion terms, and key custody have not been reviewed | No A1.2 locale benchmark exists; Persian and mixed-language ability must be measured, not inferred from multilingual support | Screening candidate only; not selected or approved |
| Google Gemini API / `gemini-3.8-flash` with JSON Schema output | The current Gemini catalog lists the exact model code; its structured-output guide documents JSON Schema and Zod SDK schemas. Exact schema-subset and refusal/partial-response behavior still need a fixture trial. [Gemini 3.8 Flash model](https://aistudio.google.com/docs/models/gemini-3.8-flash), [model catalog](https://ai.google.dev/gemini-api/docs/models), [structured-output guide](https://ai.google.dev/gemini-api/docs/structured-output) | Intended account, processing region, retention, training use, subprocessors, deletion terms, and key custody have not been reviewed | No A1.2 locale benchmark exists; Persian and mixed-language ability must be measured, not inferred from multilingual support | Screening candidate only; not selected or approved |
| Existing configurable OpenAI-compatible transport | Current generic path requests JSON mode and applies a Zod parser; provider-specific schema guarantees are unspecified | Endpoint, account, region, retention, training use, subprocessors, and deletion contract are unselected | No A1.2 locale benchmark exists for a fixed model | Not approved for A1.2 |

Model identifier verification on 2026-12-04 confirmed `gpt-6.2-sol` on OpenAI's current model page and `gemini-3.8-flash` in Google's current model catalog. This confirms only the documented API identifiers and structured-output feature surfaces; no provider call, compatibility trial, quality evaluation, or provider selection was performed. Both named entries require a pinned, supported model revision and a separate repeated-trial evaluation before an owner can compare quality, refusal behavior, locale accuracy, latency, usage accounting, and cost. Public structured-output documentation is not evidence that the A1.2 contract or Persian intake will perform correctly.

Before a later production candidate can be approved, record its exact provider and model/revision, structured-output behavior, processing region, retention/deletion and training terms, subprocessor list, key/credential custody, request timeout behavior, actual usage format, model/version change policy, and bilingual evaluation report. Unknowns remain blockers; no inference is made from the generic endpoint protocol.

## Data boundary

- The current user message requires a current `agent_conversation` grant for the exact provider, fixed purpose `agent_intake_planning`, and current policy version.
- Each context category is independently checked. The context builder only emits allowlisted aggregate fields and source references; a revoked category is removed by a fresh check immediately before the single request.
- Local reads run after the one provider response and are never sent back to the provider. They use a fixed dispatcher, authenticated owner ID, bounded descriptors, at most eight resolutions, and at most twenty records / 8 KiB per result.
- Reflection content, raw study notes, sleep content, arbitrary database rows, provider errors, and the model's free-form response text are not returned or logged. The model's response is parsed as an untrusted proposal and cannot create an action receipt or domain write.
- The shared `src/server/ai.ts` path is not reused. Its general `ai_budget_reservations` policy is not the separately ratified Agent budget, and its default telemetry behavior cannot safely accept arbitrary Agent payloads.

## Bounded request and accounting contract

| Control | A1.2 implementation | Production approval |
|---|---|---|
| Requests | One planner request per run; durable claim increments `planner_request_count` before network I/O; no retry or tool loop | Keep this ceiling |
| Deadline | 30 seconds for consent, context, provider, reads, and validation; cancellation propagates by `AbortSignal` | Keep this ceiling |
| Output | Provider request is fixed to 700 output tokens; oversized/invalid response is rejected | Keep this ceiling; adapter must enforce provider-side output cap |
| User message | 8 KiB UTF-8 maximum; original text is retained encrypted, normalization is used only for matching | Review UI copy and client/API alignment before enabling |
| Local reads | Up to eight fixed reads, each at most twenty records and 8 KiB serialized; no model-directed loop | Keep these ceilings |
| Requests per Game Day/month | `dailyRequestLimit` and `monthlyRequestLimit` are required injected settings; no production defaults | Owner must set exact numeric caps |
| Tokens per Game Day/month | `dailyTokenLimit` and `monthlyTokenLimit` are required injected settings; input is conservatively reserved at one token per UTF-8 byte; output reserves 700 | Owner must set exact numeric caps and approve accounting method |
| Cost per Game Day/month | Separate `dailyCostLimitMicroUsd` and `monthlyCostLimitMicroUsd` are required injected settings; reservation uses the approved candidate's dated input/output price schedule | Owner must set exact numeric caps and pricing source/date |
| Unknown usage | Reservation remains `uncertain` and consumes the maximum reserved tokens/cost; a request is never retried automatically | Keep this rule |
| Persistence | Synthetic ledger is process memory only and test-only; there is no production Agent budget implementation or fallback to the general AI ledger | A separately approved, durable, concurrency-safe ledger is required |

The required request, token, and cost settings intentionally have no production values in this ADR or code. An Agent budget approval must be separate from ordinary AI settings and must be enforced atomically under concurrent requests. Until that implementation and owner decision exist, a real provider call is unavailable.

## Telemetry and retention

The coordinator emits content-free metadata only: owner/run IDs, provider/model identifiers, prompt/catalog versions, duration, read and intent counts, usage when returned, reservation status, and a fixed reason code. It omits the user message, prompt, context facts, read rows, model output, private titles, source text, and provider error bodies. Final foreground results and user messages use the A1.1 encrypted message envelope and its 90-day conversation retention. No raw provider payload is added to `ai_calls`.

## Acceptance evidence and limits

The synthetic unit suite exercises one-call behavior, consent denial and revocation, strict parsing, timeouts, uncertain budget reservations, English/Persian handling, explicit dates, DST, entity grounding, count arithmetic, and empty `receipts` / `domainWrites`. These tests do not establish provider quality, statistical intent accuracy, production PostgreSQL concurrency, regional privacy compliance, performance under load, or the hosted release gates. Keep those claims open until a fixed provider candidate and isolated acceptance environment are approved.
