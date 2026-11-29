import { Pool } from "pg";

class SafeBootstrapError extends Error {}

const fail = (message) => { throw new SafeBootstrapError(message); };

function parseArgs(argv) {
  const result = {};
  const allowed = new Set(["--username", "--environment-id", "--app-role", "--fixture-role"]);
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!allowed.has(flag)) fail(`Unknown argument: ${flag}.`);
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) fail(`Missing value for ${flag}.`);
    result[flag.slice(2).replaceAll("-", "_")] = value;
    i += 1;
  }
  const username = (result.username ?? process.env.QA_USERNAME)?.toLowerCase();
  const environmentId = (result.environment_id ?? process.env.QA_EXPECTED_ENVIRONMENT_ID)?.toLowerCase();
  const appRole = result.app_role ?? process.env.QA_APP_DB_ROLE;
  const fixtureRole = result.fixture_role ?? process.env.QA_FIXTURE_DB_ROLE ?? appRole;
  const databaseUrl = process.env.QA_BOOTSTRAP_DATABASE_URL;
  if (!databaseUrl) fail("QA_BOOTSTRAP_DATABASE_URL is required; use a disposable QA database administrator connection.");
  if (!username || !/^qa-[a-z0-9][a-z0-9-]{1,61}$/i.test(username)) fail("Set QA_USERNAME to the dedicated qa-* account.");
  if (!environmentId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(environmentId)) {
    fail("Set QA_EXPECTED_ENVIRONMENT_ID to an explicit UUID.");
  }
  if (!appRole || !/^[a-zA-Z_][a-zA-Z0-9_$-]{0,62}$/.test(appRole)) fail("Set QA_APP_DB_ROLE to the application PostgreSQL role name.");
  if (!fixtureRole || !/^[a-zA-Z_][a-zA-Z0-9_$-]{0,62}$/.test(fixtureRole)) fail("Set QA_FIXTURE_DB_ROLE to the fixture PostgreSQL role name.");
  return { databaseUrl, username, environmentId, appRole, fixtureRole };
}

const identifier = (value) => `"${value.replaceAll('"', '""')}"`;
const config = parseArgs(process.argv.slice(2));
const pool = new Pool({ connectionString: config.databaseUrl, max: 1, connectionTimeoutMillis: 10_000 });
let client;
let transactionOpen = false;

try {
  const { rows: privileges } = await pool.query(
    "SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user",
  );
  if (privileges[0]?.rolsuper !== true) fail("The bootstrap connection must be a PostgreSQL superuser so it can attest the system identifier.");
  client = await pool.connect();
  await client.query("BEGIN");
  transactionOpen = true;

  await client.query(`
    CREATE TABLE IF NOT EXISTS public.qa_environment_markers (
      singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
      environment_id uuid NOT NULL UNIQUE,
      owner_user_id text NOT NULL,
      qa_username text NOT NULL,
      system_identifier numeric(20, 0) NOT NULL,
      database_oid oid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  await client.query(`
    CREATE OR REPLACE FUNCTION public.qa_system_identifier()
    RETURNS numeric
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = pg_catalog
    AS $$ SELECT system_identifier::numeric FROM pg_catalog.pg_control_system() $$
  `);
  await client.query("REVOKE ALL ON FUNCTION public.qa_system_identifier() FROM PUBLIC");
  for (const role of new Set([config.appRole, config.fixtureRole])) {
    await client.query(`GRANT EXECUTE ON FUNCTION public.qa_system_identifier() TO ${identifier(role)}`);
    await client.query(`GRANT SELECT ON TABLE public.qa_environment_markers TO ${identifier(role)}`);
  }

  const { rows: accountRows } = await client.query(
    "SELECT id::text AS id FROM public.users WHERE username = $1",
    [config.username],
  );
  if (accountRows.length !== 1) fail("The configured dedicated QA account must exist exactly once before the marker is installed.");
  const { rows: identityRows } = await client.query(`
    SELECT public.qa_system_identifier()::text AS system_identifier,
           (SELECT oid::text FROM pg_catalog.pg_database WHERE datname = current_database()) AS database_oid
  `);
  const identity = identityRows[0];
  if (!identity?.system_identifier || !identity?.database_oid) fail("The PostgreSQL system identity could not be read.");

  const { rows: existingRows } = await client.query("SELECT * FROM public.qa_environment_markers WHERE singleton = true");
  if (existingRows.length > 1) fail("The QA marker table is ambiguous; remove it only after reviewing the disposable database.");
  if (existingRows.length === 1) {
    const existing = existingRows[0];
    if (String(existing.environment_id) !== config.environmentId || String(existing.owner_user_id) !== String(accountRows[0].id) ||
        existing.qa_username !== config.username || String(existing.system_identifier) !== identity.system_identifier || String(existing.database_oid) !== identity.database_oid) {
      fail("A different QA isolation marker already exists; refusing to replace it.");
    }
  } else {
    await client.query(`
      INSERT INTO public.qa_environment_markers
        (singleton, environment_id, owner_user_id, qa_username, system_identifier, database_oid)
      VALUES (true, $1::uuid, $2, $3, $4::numeric, $5::oid)
    `, [config.environmentId, accountRows[0].id, config.username, identity.system_identifier, identity.database_oid]);
  }

  await client.query("COMMIT");
  transactionOpen = false;
  console.log(`Installed QA isolation marker ${config.environmentId} for the dedicated account.`);
} catch (error) {
  if (transactionOpen && client) await client.query("ROLLBACK").catch(() => undefined);
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  const diagnostic = typeof code === "string" && /^[0-9A-Z_]{3,24}$/.test(code) ? ` (PostgreSQL ${code})` : "";
  const message = error instanceof SafeBootstrapError ? error.message : `QA marker bootstrap failed${diagnostic}; database error details are suppressed.`;
  console.error(message);
  process.exitCode = 1;
} finally {
  client?.release();
  await pool.end();
}
