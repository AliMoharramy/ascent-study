# 01 — Product requirements (PRD)

Status: product scope ratified 2026-12-03; implementation on hold. Product: Ascent Connect. Owner: product maintainer. Engineering goal: provide a portable, user-controlled context layer without external model lock-in.

## Problem and outcome
Users repeatedly explain their study history to AI and cannot easily verify or refresh context. Enable a connected assistant to analyze accurate owner-authorized records and suggest improvements without copying data manually. Ascent is authoritative for facts; external analysis is not canonical and cannot change records.

## MVP user stories
- As an owner, I can enable Connect, connect a supported OAuth client, choose categories, see exactly what is shared, and revoke it.
- As a developer using a local or custom MCP client, I can create a scoped, expiring credential once and configure it without sharing my login session/password.
- As a learner, I can ask for recent performance, completed focus time, task progress, due reviews and test/course progress; missing data is not zero.
- As an owner, I can inspect connection status, expiry, last access, and sanitized history; disconnecting one client leaves others intact.
- As a self-hosting operator, I can disable the gateway globally without disrupting study features.

## Functional requirements
| ID | Requirement |
|---|---|
| FR01 | Default off; explicit activation and per-client informed category consent; no preselected sensitive scope. |
| FR02 | HTTPS remote MCP with supported OAuth discovery and code+PKCE; no browser-cookie authentication at MCP endpoint. |
| FR03 | Separate PAT for compatible custom clients, one-time reveal, expiry, rotation/revocation, no wildcard grants. |
| FR04 | Credential-derived owner; no request-controlled owner selection; deny by default at each call and projection. |
| FR05 | Typed summary and bounded detail tools listed in contract; no raw database dump. |
| FR06 | Settings > AI Connections: enable, connect/consent, list, rename, revoke, create/rotate PAT, audit; reauthenticate security changes. |
| FR07 | Distinct grants from Study Log remote AI consent and Agentic Ascent sharing/execution; external grants never authorize writes or native model calls. |
| FR08 | Every response has version, provenance, period, timezone, units and completeness; partial or unavailable explicit. |
| FR09 | Document supported clients, setup steps, revocation limits, retention and troubleshooting. |
| FR10 | Global kill switch, owner revoke-all, safe rollout and recovery behavior. |

## Nonfunctional requirements (approved planning targets; measure in AC07)
- NFR01: zero observed unauthorized or cross-owner data disclosures in required adversarial tests; no secrets or payloads in logs.
- NFR02: p95 server processing <= 1s for warm summary, <= 2s detail on documented synthetic 365-day corpus; cold starts measured separately; 5s DB/request budget subject to spike; no claimed SLA.
- NFR03: 100 records/page, 90-day detail range, 365-day aggregate range, 128 KiB response, 32 KiB request; reject excessive requests, never silently truncate.
- NFR04: no external provider inference calls, domain mutations or focus interruptions from Connect; UI accessible in English/Persian context and keyboard navigable.
- NFR05: persisted distributed admission; 60 requests/minute per connection and 120/minute owner planning target; separate unauthenticated abuse controls; fail closed if policy store unavailable.

## UX flows
Settings entry shows disabled state and data-sharing explanation. Enable -> select application -> OAuth browser consent (client identity, exact categories, purpose, expiry, retention warning) -> return client -> first authorized tool. Developer token flow requires recent authentication and explicit scopes/expiry, shows once and never again. List connections with label/type, scopes, created/expiry, last used, revoke. Scope expansion requires fresh consent; narrowing immediately blocks future reads. Revocation confirmation explains already retrieved data cannot be recalled. Denials point to settings without revealing data. No prompts during focus.

## Scope
MVP: only listed non-sensitive aggregate/structured reads. Later gated: raw notes, reflections, wellness/sleep, habits with sensitive labels, external search, proposal/write workflow, generic REST API and multi-tenant SaaS. Never expose identity secrets, backups, raw events, third-party contact data or internal agent conversation via this interface. “All data” means all approved categories over time, not unrestricted credentials or database export. Client data retention is external; user controls provider choice.

## Success evidence
All required gates pass; two independent supported clients demonstrated on synthetic staging, one OAuth and one PAT-capable; aim to test a second OAuth client before public claims. Track sanitized connection counts, success/error rate, latency and scope-denials; no behavioral telemetry opt-in assumed. No numerical adoption target without baseline.
