# Ascent Connect — external personal intelligence RFC

Status: PRODUCT DECISIONS APPROVED — implementation on hold. Date: 2026-12-03.
Evidence baseline: [67ace09e](https://github.com/AliMoharramy/ascent-study/tree/67ace09e160d248707f7264d6e623fac8d6e6937).

## Executive summary
Ascent remains the authoritative source of personal study and growth context; users choose the external AI client that analyzes it. Ascent Connect exposes scoped, revocable, read-only context through remote Model Context Protocol (MCP). A user-specific, per-connection credential is not a permanent account master key. Client compatibility is demonstrated, not assumed.

| Document | Purpose |
|---|---|
| [01 — Product requirements](01-product-requirements.md) | Scope, user journeys, functional and nonfunctional requirements |
| [02 — Architecture and ADR](02-architecture-and-adr.md) | Integration boundaries, authorization and deployment decisions |
| [03 — Data and tool contracts](03-data-and-tool-contracts.md) | Data classification, stable API contracts and metrics semantics |
| [04 — Threat model and privacy](04-threat-model-and-privacy.md) | Threats, consent, credential lifecycle and security controls |
| [05 — Delivery and acceptance](05-delivery-and-acceptance.md) | Milestone, dependencies, tests, rollout and owner gates |
| [06 — Owner ratification and implementation handoff](06-owner-ratification-and-handoff.md) | Approved decisions, hold, issue map and start conditions |
| [Worked examples](examples.md) | Three questions a learner can ask, with synthetic data and the denied-access case |

## Baseline and relationship to Agentic Ascent
Current app is Next.js 15 App Router, Node 22, TypeScript, PostgreSQL 17/Drizzle, Vercel/Neon or self-hosted Docker. Current authentication is a singleton account per installation, Argon2id and hashed browser sessions; middleware redirects non-API pages without cookies. Current limiter is instance-local. Study Log requires per-attempt remote processing consent. Agentic Ascent RFC-001 separates data sharing from execution and has a proposed typed tool catalog. Connect neither grants those permissions nor bypasses them. Do not expose internal agent mutation tools. Reuse verified pure owner-scoped domain reads where possible; avoid coupling Connect release to unimplemented agent runtime.

Evidence: [architecture](../ARCHITECTURE.md), [schema](../../src/db/schema.ts), [auth](../../src/server/auth.ts), [middleware](../../middleware.ts), [Agentic Ascent privacy](../agentic-ascent/08-permissions-and-privacy.md), [Today context](../today-v2-contextual-intelligence.md). Source-level review only; no live data, staging compatibility test or runtime authorization. Proposed contracts are not implemented. OD-C01–OD-C05 ratified on 2026-12-03; explicit later start authorization and independent consent, migration, release and merge gates remain.

## External references
- [MCP TypeScript client OAuth](https://ts.sdk.modelcontextprotocol.io/v2/clients/oauth)
- [MCP authorization concepts](https://py.sdk.modelcontextprotocol.io/run/authorization/)
- [MCP Apps authorization and discovery](https://apps.extensions.modelcontextprotocol.io/api/documents/authorization.html)
- [Vercel MCP deployment](https://vercel.com/docs/mcp/deploy-mcp-servers-to-vercel)
- [RFC 9700 OAuth security BCP](https://www.rfc-editor.org/rfc/rfc9700)
- [RFC 9728 protected resource metadata](https://www.rfc-editor.org/rfc/rfc9728)

Exact supported protocol revision and SDK version must be pinned in AC01 using current upstream spec, dependency review and client tests.
