import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";

const markerQuery = `
SELECT owner_user_id::text AS owner_user_id
FROM public.qa_environment_markers
WHERE singleton = true AND environment_id = $1::uuid AND qa_username = $2
`;

const stateQuery = `
SELECT jsonb_build_object(
  'account', jsonb_build_object('timezone', u.timezone, 'rolloverHour', u.rollover_hour),
  'authSessions', (SELECT jsonb_build_object('count', count(*)::int, 'latestCreatedAt', max(created_at)) FROM auth_sessions WHERE user_id = u.id),
  'eventGroups', COALESCE((
    SELECT jsonb_agg(jsonb_build_object('type', e.type, 'gameDay', e.game_day, 'source', e.source, 'count', e.count)
      ORDER BY e.game_day NULLS FIRST, e.type, e.source)
    FROM (
      SELECT type, game_day::text AS game_day, source, count(*)::int AS count
      FROM events WHERE user_id = u.id GROUP BY type, game_day, source
    ) e
  ), '[]'::jsonb),
  'configVersions', (SELECT jsonb_build_object('count', count(*)::int, 'latestVersion', max(version)) FROM config_versions WHERE user_id = u.id),
  'onboarding', (SELECT jsonb_build_object('exists', count(*) > 0, 'done', max(json::jsonb ->> 'done')) FROM kv WHERE user_id = u.id AND key = 'onboarding'),
  'dayCloses', COALESCE((
    SELECT jsonb_agg(jsonb_build_object('day', c.date::text, 'coreTier', c.core_tier, 'penaltyTotal', c.penalty_total,
      'missedCore', c.missed_core, 'shieldUsed', c.shield_used, 'rulesActive', c.rules_active) ORDER BY c.date)
    FROM day_closes c WHERE c.user_id = u.id
  ), '[]'::jsonb),
  'questGroups', COALESCE((
    SELECT jsonb_agg(jsonb_build_object('day', q.day, 'status', q.status, 'count', q.count) ORDER BY q.day, q.status)
    FROM (
      SELECT "date"::text AS day, status, count(*)::int AS count
      FROM quests WHERE user_id = u.id GROUP BY "date", status
    ) q
  ), '[]'::jsonb),
  'scoreLedger', jsonb_build_object(
    'count', (SELECT count(*)::int FROM score_ledger WHERE user_id = u.id),
    'total', (SELECT COALESCE(sum(amount), 0) FROM score_ledger WHERE user_id = u.id),
    'byDayAndRule', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('day', s.day, 'ruleKey', s.rule_key, 'count', s.count, 'total', s.total) ORDER BY s.day, s.rule_key)
      FROM (
        SELECT game_day::text AS day, rule_key, count(*)::int AS count, sum(amount) AS total
        FROM score_ledger WHERE user_id = u.id GROUP BY game_day, rule_key
      ) s
    ), '[]'::jsonb)
  ),
  'goldLedger', jsonb_build_object('count', (SELECT count(*)::int FROM gold_ledger WHERE user_id = u.id),
    'total', (SELECT COALESCE(sum(amount), 0) FROM gold_ledger WHERE user_id = u.id)),
  'duels', COALESCE((
    SELECT jsonb_agg(jsonb_build_object('week', d.week_no, 'winner', d.winner, 'goldAwarded', d.gold_awarded) ORDER BY d.week_no)
    FROM duels d WHERE d.user_id = u.id
  ), '[]'::jsonb)
) AS state
FROM users u WHERE u.id = $1
`;

export async function captureVisualFixtureSnapshot(pool, { environmentId, username, label }) {
  if (!pool || typeof pool.connect !== "function") throw new TypeError("A PostgreSQL pool is required for a fixture snapshot.");
  if (typeof label !== "string" || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(label)) throw new TypeError("Snapshot label is invalid.");
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const marker = await client.query(markerQuery, [environmentId, username]);
    if (marker.rowCount !== 1 || typeof marker.rows[0]?.owner_user_id !== "string") {
      throw new Error("Disposable fixture snapshot could not verify the unique QA owner marker.");
    }
    const result = await client.query(stateQuery, [marker.rows[0].owner_user_id]);
    if (result.rowCount !== 1) throw new Error("Disposable fixture snapshot could not find the attested QA owner.");
    const snapshot = {
      label,
      capturedAt: new Date().toISOString(),
      domainClock: "database state only; request process clock is not overridden here",
      state: result.rows[0].state,
    };
    await client.query("COMMIT");
    return snapshot;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function appendVisualFixtureSnapshot(filePath, snapshot) {
  const output = path.resolve(filePath);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  let document = { schemaVersion: 1, snapshots: [] };
  if (fs.existsSync(output)) {
    document = JSON.parse(fs.readFileSync(output, "utf8"));
    if (document?.schemaVersion !== 1 || !Array.isArray(document.snapshots)) {
      throw new Error("Existing visual fixture snapshot evidence has an unsupported format.");
    }
  }
  document.snapshots.push(snapshot);
  fs.writeFileSync(output, JSON.stringify(document, null, 2) + "\n");
  if (process.env.VISUAL_FIXTURE_SNAPSHOT_STDOUT === "true") {
    const state = snapshot.state;
    const relevantEvents = state.eventGroups.filter((event) => ["auth.login", "config.changed", "day.closed", "duel.settled"].includes(event.type));
    console.log("VISUAL_FIXTURE_SNAPSHOT " + JSON.stringify({
      label: snapshot.label,
      capturedAt: snapshot.capturedAt,
      account: state.account,
      authSessions: state.authSessions,
      relevantEvents,
      configVersions: state.configVersions,
      onboarding: state.onboarding,
      dayCloses: state.dayCloses,
      questGroups: state.questGroups,
      scoreLedger: state.scoreLedger,
      goldLedger: state.goldLedger,
      duels: state.duels,
    }));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const labelIndex = process.argv.indexOf("--label");
  const label = labelIndex >= 0 ? process.argv[labelIndex + 1] : "";
  const databaseUrl = process.env.VISUAL_SNAPSHOT_DATABASE_URL;
  const outputFile = process.env.VISUAL_FIXTURE_SNAPSHOT_FILE;
  const environmentId = process.env.QA_EXPECTED_ENVIRONMENT_ID;
  const username = process.env.QA_USERNAME;
  if (!databaseUrl || !outputFile || !environmentId || !username) {
    throw new Error("Visual fixture snapshot requires its disposable database, output file, QA environment id, and QA username.");
  }
  const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 10_000 });
  try {
    const snapshot = await captureVisualFixtureSnapshot(pool, { environmentId, username, label });
    appendVisualFixtureSnapshot(outputFile, snapshot);
  } finally {
    await pool.end();
  }
}
