# Browser QA isolation

Mutating browser and HTTP smoke suites require an explicitly marked disposable PostgreSQL database, a dedicated `qa-*` account, an explicit loopback application URL, and a fresh UUID for each run. A loopback URL alone does not authorize a test.

## Root cause and threat model

The previous guard treated a loopback app URL as proof that fixture SQL would reach the same local disposable database. The browser app and fixture writer use separate connections, so an app on localhost can still be configured against a different database. The gate therefore compares a live cluster identifier, database OID, environment UUID, account owner, and challenge signed by the app's own database connection before any login or fixture write.

The gate rejects a wrong local service, stale or cloned database marker, mismatched app connection, shared demo account, stale challenge, concurrent QA run, and changed app during cleanup. It protects against configuration mistakes and unrelated local services. It assumes the test secret and disposable database administrator credentials remain private; it is not protection against a malicious PostgreSQL superuser or an operator deliberately marking a production database as disposable.

## Provision one disposable environment

Create the dedicated QA account in the disposable database, then set these values in the app and test-runner shells:

```powershell
$env:QA_EXPECTED_ENVIRONMENT_ID = "<one UUID shared by the app and runner>"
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
$env:QA_ATTESTATION_KEY = "<the same random secret>"
npm run dev
```

For each run, set `QA_APP_BASE_URL`, `QA_DATABASE_URL`, and a fresh `QA_RUN_ID` UUID in the runner shell. Keep the account, environment UUID, and key consistent with the app. The runner rejects missing values, non-loopback or ambiguous app URLs, shared demo accounts, invalid markers, mismatched app and database identities, a non-idle QA account, and a concurrent run holding the environment lock.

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

Before login or fixture writes, the runner reads the direct PostgreSQL marker and verifies the dedicated account password hash, then sends a random challenge to `/api/qa/isolation`. The app independently reads its own marker and signs the environment, owner, cluster, database OID, challenge, and run UUID with the shared secret. Each browser `fetch` and direct HTTP mutation receives a fresh method-and-path-bound proof; in explicitly enabled development mode, the API wrapper rejects mutations without a valid, unused proof. The diagnostic route is unavailable outside development mode.

The app also rechecks its own database identity and authenticated account on every mutating API request. Direct fixture writes recheck the database and app identity, and SQL writes must include the QA account or a tracked run-owned ID. A PostgreSQL advisory lock allows only one QA runner per environment. Focus starts and manual focus events receive run-tagged request IDs, allowing cleanup to recover a committed write even if the browser never received its response. Cleanup revalidates the same identities before each callback. Today V2 cleanup only discards tracked session IDs with `expectedSessionId` and reverses completed sessions through their exact event receipt. An unrelated open session is left untouched and blocks the run. Cleanup failures name the unresolved fixture and cause the command to fail.

Authentication and domain events remain append-only audit records. Cleanup reverses eligible domain effects and removes exact synthetic fixture rows; it does not delete audit history.

