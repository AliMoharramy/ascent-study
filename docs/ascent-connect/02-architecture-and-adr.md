# 02 — Architecture and decision record (ADR-AC-001)

Status: architectural direction ratified 2026-12-03; implementation details and provider/SDK selection pending AC01 spike. Implementation on hold.

## Decision
Use a modular monolith, remote MCP over Streamable HTTP, stateless request handling when supported by pinned protocol/client versions, OAuth 2.1 authorization-code + PKCE S256 as primary and scoped PAT as secondary. Keep gateway transport separate from typed owner-context service. Use existing Next.js Node runtime and PostgreSQL; no separate vector database, agent harness or service unless spike proves necessary.

Client -> TLS / MCP endpoint -> resource-server auth -> scope + admission policy -> typed context adapter -> existing owner-scoped services / bounded read-only transaction -> projection + provenance -> response; sanitized audit written separately. No provider outbound inference, arbitrary SQL, URL fetching, shell, mutation tool, or model-driven permission decisions.

## Routing and identity
Proposed /api/connect/mcp (avoids browser middleware page redirect); discovery endpoints per chosen protocol, middleware narrowly permits required public metadata only. Browser OAuth authorize/consent uses existing verified login and CSRF safeguards; never exempt all auth routes or share browser cookies with clients. API handlers verify bearer independently on each protected request; no implicit singleton-user fallback. Respect protocol negotiation, content types, Origin checks, valid 401 challenge/metadata and 403 insufficient-scope behavior. Disable unsolicited streaming if not required by tested clients. No-store, no public cache. Canonical HTTPS resource/issuer URLs from trusted configuration, never Host headers.

## Authorization server choice
AC01 must evaluate maintained OAuth server library or trusted external authorization server with secure mapping to existing local owner, self-host parity, discovery/registration compatibility, cost and privacy. Do not hand-roll OAuth. Pin protocol and dependencies, document supported registration (pre-registration/CIMD/DCR only if needed and safely implemented), exact redirect allowlist, state, PKCE, resource/audience binding, token replay protections, SSRF prevention for metadata resolution and validation. OAuth access tokens <=15 min target; refresh tokens <=30 days idle/90 days absolute target, rotation/reuse detection where supported. Verify issuer, audience, expiry, scopes, subject binding, live connection state and grant revision each request; JWT alone insufficient for immediate revocation. No token passthrough. PAT is separate credential class; 32 random bytes, version prefix, digest at rest, 30 days default/90 days max target; no query-string secrets. Reject mixed credentials and browser sessions on MCP. Token issuance and management require recent authentication, CSRF, explicit consent; no raw secret returned after creation.

## Persistence proposal
Additive migration only, names provisional:
- connect_connections(id, owner_id, kind, client_id/label, granted_scopes, grant_revision, created_at, expires_at, revoked_at, last_used_at); FK and ownership constraints.
- connect_credentials(id, connection_id, token_digest, kind, expires_at, revoked_at, created_at); unique digest; store no plaintext. OAuth server storage per selected library; authorization codes single use, short-lived, bound to client, redirect, resource and verifier. Refresh rotation atomic.
- connect_audit(id, owner_id, connection_id nullable, tool_id, outcome, scope decision, timestamp, duration, request correlation ID); no arguments/content/secrets. Anonymous abuse events separated.
- connect_rate_windows with atomic per-owner/connection windows or proven shared limiter. Bounded TTL cleanup; no in-memory-only serverless admission.

Revocation and grant edits linearize with authorization checks; recheck immediately before returning payload, define in-flight boundary: already released bytes cannot be recalled. Never hold a user domain write lock across external network. Read consistent snapshot, bounded SQL and statement timeout. Auth/audit/rate operational writes separate from canonical domain events; verify no XP, quest, timer or ledger side effects.

## Migration and backup
Explicit forward SQL through existing migrator; no boot/build migrations. Review schema registry, backup/restore manifests and replay implications. Restore must not reactivate prior revoked connections: invalidate all restored Connect credentials/grants (including OAuth issuer-side state) or prove a monotonic external revocation fence; default invalidate/re-consent. Exclude secrets from exports; document operator recovery. Password reset/account removal revokes Connect credentials; test concurrent revocation. Deployment initially disabled and database-compatible; revert app/flag rather than destructive down migration.

## Alternatives
Permanent key: rejected (shared blast radius, no granular revoke). Direct database/API table dump: rejected. Separate service: deferred pending measured platform limitations. PAT only: rejected as universal integration due to OAuth clients. Generic REST API: deferred; shared context/policy layer keeps future adapter possible.

## Spike exit
Demonstrate exact SDK/transport on Next.js 15/Node 22, Vercel preview and Docker with disposable DB, no production secrets, correct metadata and 401, real OAuth callback and PAT client, timeouts/body bounds, QA isolation, no caching, no auth regression. Record version and compatibility matrix; if failure, return ADR alternatives, not silent fallback.
