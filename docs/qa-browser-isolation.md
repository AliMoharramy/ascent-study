# Browser QA isolation

Mutating browser and HTTP smoke suites require an explicitly marked disposable PostgreSQL database, a dedicated `qa-*` account, a local application URL, and a fresh UUID for each run. Local development normally uses loopback; the visual CI workflow uses private Docker network IPv4 addresses after verifying the exact running containers. Neither address form authorizes a test on its own.

## Root cause and threat model

The previous guard treated a loopback app URL as proof that fixture SQL would reach the same local disposable database. The browser app and fixture writer use separate connections, so an app on localhost can still be configured against a different database. The gate therefore compares a live cluster identifier, database OID, environment UUID, account owner, and challenge signed by the app's own database connection before any login or fixture write.

The gate rejects a wrong local service, stale or cloned database marker, mismatched app connection, shared demo account, stale or replayed request, concurrent QA run, and a cooperating app process changed during the run. It protects against configuration mistakes and unrelated local services. It assumes the test secret and disposable database administrator credentials remain private; it is not protection against a malicious PostgreSQL superuser or an operator deliberately marking a production database as disposable.

## Provision one disposable environment

Create the dedicated QA account in the disposable database, then set these values in the app and test-runner shells:

```powershell
$env:QA_EXPECTED_ENVIRONMENT_ID = "<one UUID shared by the app and runner>"
$env:QA_APP_INSTANCE_ID = "<one UUID shared by the controlled app and runner>"
$env:QA_ATTESTATION_KEY = "<random secret with at least 32 bytes>"
$env:QA_USERNAME = "qa-agentic-ascent"
$env:QA_PASSWORD = "<dedicated account password>"
```

In the bootstrap shell, also set the disposable database administrator URL and the PostgreSQL role used by the app:

```powershell
$env:QA_BOOTSTRAP_DATABASE_URL = "postgresql://<admin>:<password>@127.0.0.1:<port>/<disposable-db>"
$env:QA_APP_DB_ROLE = "<application database role>"
$env:QA_FIXTURE_DB_ROLE = "<role used in QA_DATABASE_URL; defaults to QA_APP_DB_ROLE>"
npm run qa:isolation:bootstrap
```

The bootstrap command requires a PostgreSQL superuser connection, confirms the account exists, records the current cluster system identifier and database OID, and refuses to replace a different existing marker. It creates only the test-only marker table and `SECURITY DEFINER` identity function; it does not add an application migration. Do not copy the marked database to another cluster or database and reuse the same environment UUID.

Start the application in development mode with its `DATABASE_URL` pointing at that same disposable database and these additional values:

```powershell
$env:QA_ISOLATION_ENABLED = "true"
$env:QA_EXPECTED_ENVIRONMENT_ID = "<the marker UUID>"
$env:QA_APP_INSTANCE_ID = "<the controlled app instance UUID>"
$env:QA_ATTESTATION_KEY = "<the same random secret>"
npm run dev
```

For each run, set `QA_APP_BASE_URL`, `QA_DATABASE_URL`, and a fresh `QA_RUN_ID` UUID in the runner shell. Keep the account, environment UUID, app-instance UUID, and key consistent with the app. Give the controlled app an exclusive local endpoint for the duration of the run. The runner rejects missing values, non-local or ambiguous app URLs, shared demo accounts, invalid markers, mismatched app and database identities, a non-idle QA account, and a concurrent run holding the environment lock.

## Invoke suites

Direct Node and npm accept the same options. Configuration can come from the `QA_*` environment variables or these CLI overrides: `--base`, `--database`, `--user`, and `--run-id`. Secrets and the expected environment UUID remain environment variables. The app base URL must include an explicit port and cannot include credentials, a path, query, or fragment.

```powershell
node scripts/today-v2-regression.mjs --case all
npm run test:browser:today-v2 -- --case all

node scripts/today-v2-screenshots.mjs --out tests/visual/today-v2 --tag after
node scripts/study-log-recovery.browser.mjs
node scripts/visual-regression.mjs
node scripts/visual-regression.mjs --update
node scripts/screenshots.mjs --out docs/images
node scripts/smoke.mjs

npm run smoke:study-log-browser
npm run visual
npm run screenshots -- --out docs/images
npm run smoke
npm run test:qa:isolation
```

`--case`, `--capture-states`, `--capture-scenarios`, `--capture-only`, and `--capture-contextual` remain available for the Today V2 regression. Screenshot runners accept `--out` and Today screenshots accept `--tag`. `smoke.mjs` uses an existing marked QA account; it no longer creates or assumes a `smoke` user. If page checks need onboarding, it temporarily enables the onboarding profile with a scoped database write, then restores the original row (or removes the new row) during cleanup without creating domain events.

## Safety and cleanup

Before login or fixture writes, the runner reads the direct PostgreSQL marker and verifies the dedicated account password hash, then sends a random challenge to `/api/qa/isolation`. The app independently reads its own marker and signs the environment, owner, cluster, database OID, challenge, run UUID, provisioned app-instance UUID, and a process nonce with the shared secret. Every authenticated API request, including GET, and every authenticated server-rendered page request requires a fresh method-and-path-bound proof in QA mode. Proofs expire after 30 seconds. Replay tracking is process-local and holds up to 4,096 unexpired nonces; additional proofs are rejected while the cache is full. A process restart resets the cache but also creates a new process nonce, invalidating proofs from the prior process. Deployments with multiple app workers must ensure requests reach the worker that issued the attestation; this protocol is intended for one controlled local app process. The diagnostic route is unavailable outside development mode.

The app rechecks its database identity and authenticated account before handling each protected API or page request. Browser traffic is intercepted at the request layer: external origins and redirected requests are blocked, service workers are bypassed, and requests to the attested QA app receive fresh proofs. The guard allows only self-contained base64 SVG URLs requested as image resources; opaque document navigations remain blocked. Direct fixture reads use single-statement PostgreSQL extended queries inside read-only transactions. Fixture writes use a closed set of parameterized operations with the QA owner bound by the runner, exact target IDs, expected row counts, and snapshot comparisons. Unsupported writes are rejected before PostgreSQL. Snapshot restoration is conditional on the current row still matching the fixture value, so concurrent changes cause cleanup to fail visibly instead of being overwritten.

## Disposable visual capture boundary

The production app image declares `/data` as a volume. The visual workflow overrides it with a bounded 16 MiB tmpfs for each production-mode capture app; the verifier rejects any other writable app mount. PostgreSQL data also stays on tmpfs, and neither app nor database containers publish host ports.

`VISUAL_CAPTURE_BASE_URL` is an exception to browser request proofs only when `scripts/visual-regression.mjs` verifies the running capture topology before it starts a QA login or sends browser traffic. The paired `scripts/visual-revision-evidence.mjs` runner performs the same preflight before it creates output files, launches Chromium, or sends credentials, cookies, navigation, or preference changes. A loopback URL, private IP, port, CI flag, or database name is never sufficient evidence.

The supported visual workflow provisions the named `visual-main-*`, `visual-pr-*`, and `visual-pr-qa-app` Docker containers for one random run UUID. They run only on per-run internal Docker networks and have no published host ports. The verifier checks the live Docker container and image IDs, immutable image revision labels, per-run container/network labels, exact container IPv4 addresses, internal network membership, app-to-database service binding, and the marker read directly from each exact PostgreSQL container. The host connects to the private container addresses; those addresses are compared with the addresses reported by Docker for the verified containers. Database files use a private tmpfs mount; host and named-volume database mounts are rejected. The marker must match the live cluster system identifier, database OID, QA username, owner, and run environment UUID. Main and PR use separate cloned databases with the same fixture owner. The canonical runner also verifies that the attested development QA app and its direct fixture connection use the same verified PR database. The production-mode capture containers do not receive the QA attestation secret or account name.

The canonical runner remains the required baseline gate in CI. Its capture origin is the production-mode PR app; login, fixture preparation, theme changes, and cleanup use the separately verified, attested QA development app. The paired runner uses the two production-mode apps only after both revisions and databases have passed preflight. It may send only the exact setup calls it needs: login `POST /api/auth/login`, theme `PATCH /api/prefs`, and one `GET /arena` warm-up per isolated fixture. The warm-up and server-rendered pages can have side effects, so those requests run only against the verified throwaway databases. Browser requests to capture apps are restricted to same-origin `GET` and `HEAD`; external origins and redirects are blocked. The paired evidence workflow also uses an internal Docker network, which has no external network route.

Do not run the paired evidence script as a standalone capture against an arbitrary local service. It requires the complete verifier-recognized disposable Docker topology and exits before sending credentials if that evidence is absent or mismatched. For ordinary local visual checks, leave `VISUAL_CAPTURE_BASE_URL` unset and use the standard attested QA setup above. CI always runs the canonical visual gate; the baseline thresholds, pages, themes, and committed images remain unchanged by the boundary check.

The canonical runner copies the unchanged QA session-cookie values to the verified PR capture origin only after the container and database boundary passes. Both apps use the same verified PR database, and cleanup revokes the same session through the attested QA app.

The boundary assumes a trusted Docker daemon and host operator. A host administrator or Docker-daemon controller can replace containers, alter their labels, inspect synthetic credentials, or change the disposable database; this check is not intended to defend against that level of control. The synthetic visual account and database must never contain production data. Internal network isolation constrains the app containers, while the CI host and Docker daemon remain part of the trusted test environment.

A PostgreSQL advisory lock allows only one QA runner per environment. Focus-session ownership comes only from a persisted `focus.started` event whose client request ID starts with the exact run UUID and whose session ID belongs to the dedicated account. GET responses and in-memory response hints do not authorize transitions or cleanup. Cleanup re-reads this evidence immediately before each focus transition and revalidates app and DB identity before every cleanup callback. Study Log cleanup similarly selects only rows with run-prefixed persisted request IDs. Successful starts whose responses were lost remain discoverable from the event row.

Instance binding is guaranteed only when the runner controls the provisioned QA server process and its exclusive loopback port. If an older or non-cooperating service replaces it and ignores QA headers, the HMAC protocol cannot force that service to reject a request; the runner may still reach the replacement before a cooperating app can validate the proof. Use a dedicated port and stop the controlled QA app before starting another service there. Cleanup refuses to run when the controlled process nonce or database identity changes.

Authentication and domain events remain append-only audit records. Cleanup reverses eligible domain effects and removes exact synthetic fixture rows; it does not delete audit history.
