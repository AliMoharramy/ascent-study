import crypto from "node:crypto";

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

export async function seedTodayVisualFixtures(pool, userId, today, { registerCleanup = () => {}, runId = "qa" } = {}) {
  const token = crypto.randomUUID();
  const prefix = `qa-${runId.slice(0, 8)}-today-v2`;
  const logId = `${prefix}-log-${token}`;
  const reviewId = `${prefix}-review-${token}`;
  const claimId = `${prefix}-claim-${token}`;
  const rollId = `${prefix}-roll-${token}`;
  const createdAt = new Date().toISOString();

  const cleanup = async () => {
    await pool.query("DELETE FROM study_log_reviews WHERE id = $1 AND user_id = $2", [reviewId, userId]);
    await pool.query("DELETE FROM study_logs WHERE id = $1 AND user_id = $2", [logId, userId]);
    await pool.query("DELETE FROM board_claims WHERE id = $1 AND user_id = $2", [claimId, userId]);
    await pool.query("DELETE FROM loot_rolls WHERE id = $1 AND user_id = $2", [rollId, userId]);
  };
  registerCleanup(`Today V2 synthetic fixtures (${runId})`, cleanup);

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

  return cleanup;
}
