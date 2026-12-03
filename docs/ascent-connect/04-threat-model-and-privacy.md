# 04 — Threat model, privacy and security gates

Assets: personal study history, task titles, credentials, grant metadata, availability and integrity of domain data. Actors: owner, external client, malicious client or tool caller, compromised token holder, anonymous attacker, operator, prompt-injected content. Trust boundary: external client is not trusted even after OAuth; token is a capability not blanket ownership.

| Threat | Control | Evidence |
|---|---|---|
| BOLA / IDOR | owner from validated credential, per-query ownership, child joins and strict filters | two-owner fixture/foreign IDs/cursor negative tests despite singleton production |
| Token theft/replay | TLS, short lifetime, digest, one-time display, audience/issuer verification, rotation, no logs/URL, revoke | expired/wrong audience/revoked/rotated token tests |
| OAuth CSRF/redirect/code interception | PKCE S256, state, exact redirect, one-use codes, trusted issuer/resource, maintained server | callback mismatch/replay/forged metadata cases |
| Confused deputy / token passthrough | resource binding, separate auth domains, no forwarded token or browser fallback | wrong resource/client and cookie-only denied |
| Prompt injection / malicious tool arguments | strict schema, no generic SQL/network/writes, untrusted text markers, no policy decisions by model | injection fixtures cannot expand scopes or invoke side effects |
| Scope escalation / consent reuse | live grant revision, independent sharing, fresh consent for widening | denied direct tool invocation; native consent cannot authorize Connect or vice versa |
| Cache / response leak | no-store, private transport, no shared user cache, request scoped identity | parallel requests and CDN/header checks |
| Resource exhaustion | shared atomic admission, request/response/time/date/page caps, anonymous limits | concurrent multi-instance and oversized request tests |
| Audit/telemetry leakage | redact secrets, inputs/outputs, free text; allowlisted structured fields | scan logs/errors/build/observability |
| Restore resurrection | revoke all restored grants/credentials; issuer-side invalidation | isolated backup/restore regression |
| Revocation race | live check before release, explicit already-sent boundary, fail closed | concurrency test and revoke across instances |

## Consent and privacy
Default off; no blanket all-data grant. Show client/destination as known, exact data categories and examples, purpose and duration, provider may retain/use data outside Ascent control, revocation cannot recall copies. Sensitive categories unavailable in MVP. External retention policy is not controlled by Ascent. Provide access history and revoke-all. No external provider calls from gateway. No telemetry containing personal payloads, tokens, prompts, IP or titles. Audit retention approved planning target of 90 days, security operational events minimal, cleanup bounded; legal/privacy review before public launch, not compliance certification.

## Operational incident response
Disable Connect globally, revoke affected credentials and refresh families, rotate issuer keys if applicable, preserve sanitized incident evidence, assess access window and notify affected users/operator per applicable requirements. Verify manual app still works. Re-enable only after independent security approval and regression evidence. Failed auth/policy storage or rate limiter -> deny access. Audit availability policy: fail closed before data release if required audit persistence unavailable; log failure without content.

## Nonnegotiable gates
No live personal data in fixtures, no production credentials in test or logs, disposable DB and app isolation with egress control as documented in [QA isolation](../qa-browser-isolation.md). No bypass of Agentic Ascent data policies. Zero known critical/high security findings; all authorization and revocation tests pass; independent reviewer signs off. Security targets are acceptance criteria, not claims of verified safety.
