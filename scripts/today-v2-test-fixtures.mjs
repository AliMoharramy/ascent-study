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
  const prefix = `${runId}-today-v2`;
  const logId = `${prefix}-log-${token}`;
  const reviewId = `${prefix}-review-${token}`;
  const claimId = `${prefix}-claim-${token}`;
  const rollId = `${prefix}-roll-${token}`;
  const createdAt = new Date().toISOString();

  const cleanup = async () => {
    await pool.fixtures.deleteStudyFixtureRow("study_log_reviews", reviewId);
    await pool.fixtures.deleteStudyFixtureRow("study_logs", logId);
    await pool.fixtures.deleteStudyFixtureRow("board_claims", claimId);
    await pool.fixtures.deleteStudyFixtureRow("loot_rolls", rollId);
  };
  registerCleanup(`Today V2 synthetic fixtures (${runId})`, cleanup);

  await pool.fixtures.insertStudyLog({
    id: logId,
    clientRequestId: `${runId}:today-v2:${token}`,
    topic: "R1 fixed review fixture",
    studiedOn: today,
    sourceText: "Disposable browser regression fixture.",
    createdAt,
  });
  await pool.fixtures.insertStudyLogReview({ id: reviewId, studyLogId: logId, scheduledOn: today, createdAt });

  const claim = await pool.query("SELECT id FROM board_claims WHERE user_id = $1 AND game_day = $2 LIMIT 1", [userId, today]);
  const roll = await pool.query("SELECT id FROM loot_rolls WHERE user_id = $1 AND date = $2 LIMIT 1", [userId, today]);
  const addedClaim = !claim.rows[0];
  const addedRoll = !roll.rows[0];
  if (addedClaim) {
    await pool.fixtures.insertBoardClaim({ id: claimId, date: today, createdAt });
  }
  if (addedRoll) {
    await pool.fixtures.insertLootRoll({ id: rollId, date: today, createdAt });
  }

  return cleanup;
}
