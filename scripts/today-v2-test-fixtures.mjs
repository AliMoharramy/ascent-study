import crypto from "node:crypto";
import pg from "pg";

const { Pool } = pg;

function localHost(host) {
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost");
}

export function connectLocalAppDb() {
  const value = process.env.DATABASE_URL;
  if (!value) throw new Error("DATABASE_URL is required for the disposable local Today V2 browser suite.");
  const url = new URL(value);
  if (!localHost(url.hostname)) throw new Error(`Refusing to modify the non-local app database at ${url.hostname}.`);
  return new Pool({ connectionString: url.toString(), max: 2, connectionTimeoutMillis: 10_000 });
}

export async function localAccount(pool, username) {
  const { rows } = await pool.query("SELECT id, timezone, rollover_hour FROM users WHERE username = $1 LIMIT 1", [username]);
  if (!rows[0]) throw new Error(`Local QA account ${username} was not found in DATABASE_URL.`);
  return rows[0];
}

export function gameDayForAccount(account, now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en", {
    timeZone: account.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now).filter((part) => part.type !== "literal").map(({ type, value }) => [type, value]));
  const date = new Date(`${parts.year}-${parts.month}-${parts.day}T12:00:00.000Z`);
  if (Number(parts.hour) < account.rollover_hour) date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

export async function seedTodayVisualFixtures(pool, userId, today) {
  const token = crypto.randomUUID();
  const logId = `today-v2-r1-log-${token}`;
  const reviewId = `today-v2-r1-review-${token}`;
  const claimId = `today-v2-r1-claim-${token}`;
  const rollId = `today-v2-r1-roll-${token}`;
  const createdAt = new Date().toISOString();

  await pool.query(
    `INSERT INTO study_logs
      (id, user_id, client_request_id, topic, studied_on, source_text, status, decision, reason, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'scheduled', 'schedule', '', $7, $7)`,
    [logId, userId, `today-v2-r1-${token}`, "R1 fixed review fixture", today, "Disposable browser regression fixture.", createdAt],
  );
  await pool.query(
    `INSERT INTO study_log_reviews
      (id, user_id, study_log_id, checkpoint, offset_days, front, back, scheduled_on, due_on, status, done_on, created_at, updated_at)
     VALUES ($1, $2, $3, 1, 3, 'Fixture prompt', 'Fixture answer', $4, $4, 'pending', NULL, $5, $5)`,
    [reviewId, userId, logId, today, createdAt],
  );

  const claim = await pool.query("SELECT id FROM board_claims WHERE user_id = $1 AND game_day = $2 LIMIT 1", [userId, today]);
  const roll = await pool.query("SELECT id FROM loot_rolls WHERE user_id = $1 AND date = $2 LIMIT 1", [userId, today]);
  const addedClaim = !claim.rows[0];
  const addedRoll = !roll.rows[0];
  if (addedClaim) {
    await pool.query("INSERT INTO board_claims (id, user_id, game_day, gold, loot, created_at) VALUES ($1, $2, $3, 1, 'codex', $4)", [claimId, userId, today, createdAt]);
  }
  if (addedRoll) {
    await pool.query("INSERT INTO loot_rolls (id, user_id, date, result, pity_counter, created_at) VALUES ($1, $2, $3, 'codex', 0, $4)", [rollId, userId, today, createdAt]);
  }

  return async () => {
    await pool.query("DELETE FROM study_log_reviews WHERE id = $1", [reviewId]);
    await pool.query("DELETE FROM study_logs WHERE id = $1", [logId]);
    if (addedClaim) await pool.query("DELETE FROM board_claims WHERE id = $1", [claimId]);
    if (addedRoll) await pool.query("DELETE FROM loot_rolls WHERE id = $1", [rollId]);
  };
}
