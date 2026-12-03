# 05 — Delivery plan, acceptance and release gates

Milestone: Ascent Connect v1 — Secure Read-Only MCP ([Milestone #1](https://github.com/AliMoharramy/ascent-study/milestone/1)); issues #53–#62 assigned and verified on 2026-12-03. No due date proposed until AC01 estimate and owner capacity. Product decisions are approved; implementation expressly on hold, including AC01. All implementation work separately reviewed; documentation merge authorized on 2026-12-03, not implementation, migration, deployment or downstream sync.

| ID | Work package | Depends on | Exit evidence |
|---|---|---|---|
| AC00 | RFC approval and epic tracking | none | scope decisions ratified; documentation merge and start authorization pending |
| AC01 | Protocol, SDK and OAuth spike / ADR | AC00 | pinned spec/library, OAuth/PAT proof, Next/Vercel/Docker matrix, estimates |
| AC02 | Credential lifecycle, consent persistence and policy | AC01 | additive migration, scopes, atomic revoke/rotate, backup restore, isolated PG tests |
| AC03 | Owner-scoped context read service and catalog | AC01 | strict schemas, canonical metrics, ownership tests, bounded query/response |
| AC04 | MCP transport and OAuth/PAT integration | AC02, AC03 | real protocol auth, discovery/negotiation, no caching, shared limits and audit |
| AC05 | AI Connections settings UX | AC02, AC04 | consent, token once, revoke, last access, keyboard/RTL, no focus disruption |
| AC06 | Adversarial security and privacy verification | AC03–AC05 | BOLA, consent, race, restore, injection, leakage and denial evidence; independent signoff |
| AC07 | Interoperability, QA and release documentation | AC06 | real compatible clients on synthetic staging, latency/load evidence, manual rollback drill |
| AC08 | Controlled rollout and downstream handoff | AC07 | owner approval, explicit migrations, canary, rollback, growth_system sync plan |

After explicit start authorization and accepted AC01 contracts, AC02 and AC03 may proceed in parallel. AC04 must integrate both. Each issue maps to FR/NFR and threat controls, each PR cites issue and exact head evidence. No unapproved downstream sync or production deployment. Maintain existing Agentic Ascent phase gates; coordinate shared policy code rather than replacing it.

AC-G01 (#62) is a non-blocking, documentation-only community contribution using synthetic examples; it may proceed after this RFC is on main without lifting the implementation hold.

## Owner decisions (ratified 2026-12-03)
OD-C01: approve read-only v1 categories (no raw notes/reflections/wellness); OD-C02: approve OAuth primary/PAT secondary, provider choice gated by AC01; OD-C03: approve per-connection expiry, audit retention and rate/size targets; OD-C04: approve no new multi-account architecture; OD-C05: approve rollout target and separate downstream sync after gates. All five decisions approved by the owner; see [ratification and handoff](06-owner-ratification-and-handoff.md). No assumption of runtime consent.

## Test matrix
Unit: strict tool schemas, field projections, aggregation/timezone/cursor, scope policy. PG: owner joins/foreign IDs, connection lifecycle and race, distributed limit, audit failure, migrations and backup/restore. Protocol: discovery, invalid token/PKCE/issuer/audience, negotiated capabilities, client compatibility, body bounds and cache. Browser: create/revoke, consent scope, single reveal, keyboard, bilingual layout; existing Today/Focus/Study Log regression. Load: synthetic 365-day history, record p50/p95/p99 and cold start separately, concurrency across instances; compare against PRD. No production DB in any test; use established isolated harness, synthetic owner and explicit egress guard. Required lint/typecheck/unit/PG/build/smoke/perf/QA isolation and relevant browser tests plus hosted checks; report exact head, environment, commands, results, limitations. No invented measurements.

## Rollout
1. Disabled by default; review additive migrations/backup on disposable DB.
2. Staging/canary owner explicitly opts in; verify one OAuth client and one PAT-capable client; document actual tested versions and any platform limitations.
3. Independent security and product acceptance; separate owner migration/deploy authorization; backup/restore verified before production changes.
4. Production release disabled, apply controlled migration, enable for explicit owner only, verify auth/error/no-store and domain smoke. Monitor sanitized latency/error/denial rates. Kill switch on any leak, auth bypass, cross-owner issue or domain regression.
5. Rollback by disable + revoke-all; keep additive schema compatible, no destructive migration; document recovery and external-copy limitations. Sync to growth_system only via separately reviewed PR and deployment approval.

Definition of done: all AC01–AC08 evidence accepted, no open critical/high finding, docs and compatibility matrix accurate, rollback rehearsed, owner authorized release. Future writes/search/sensitive context/public ecosystem are separate milestones.
