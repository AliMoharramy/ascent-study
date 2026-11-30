function assertOne(result, label) {
  if (result?.rowCount !== 1) throw new Error(`${label} expected one QA-owned row, found ${result?.rowCount ?? 0}.`);
  return result.rows?.[0];
}

function assertRunRecordId(id, runId) {
  if (typeof id !== "string" || !(id === runId || id.startsWith(`${runId}-`) || id.startsWith(`${runId}:`))) {
    throw new Error("Fixture target is not bound to this QA run.");
  }
}

function assertDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new TypeError("Fixture date must be an ISO calendar date.");
}

export function createQaFixtureOperations({ accountId, runId, read, write, assertFocusOwned }) {
  const fixture = {
    async setRolloverHour(expected, next) {
      if (![expected, next].every((value) => Number.isInteger(value) && value >= 0 && value <= 23)) throw new TypeError("Rollover hour is invalid.");
      assertOne(await write(
        "UPDATE users SET rollover_hour = $3 WHERE id = $1 AND rollover_hour IS NOT DISTINCT FROM $2 RETURNING id",
        [accountId, expected, next], 1,
      ), "QA account rollover update");
    },
    async restoreRolloverHour(original, expectedCurrent) {
      const current = await read("SELECT rollover_hour FROM users WHERE id = $1", [accountId]);
      if (current.rowCount !== 1) throw new Error("QA account rollover snapshot is unavailable.");
      const value = Number(current.rows[0].rollover_hour);
      if (value === original) return;
      if (value !== expectedCurrent) throw new Error("QA account rollover changed concurrently; restoration was skipped.");
      await fixture.setRolloverHour(expectedCurrent, original);
    },

    async backdateFocusSession(id, minutesAgo) {
      if (!Number.isInteger(minutesAgo) || minutesAgo < 1 || minutesAgo > 120 || !(await assertFocusOwned(id))) {
        throw new Error("Focus fixture target is not owned by this QA run.");
      }
      const before = await read("SELECT started_at, status FROM focus_sessions WHERE id = $1 AND user_id = $2", [id, accountId]);
      if (before.rowCount !== 1 || before.rows[0].status !== "running") throw new Error("Focus fixture state changed before it could be adjusted.");
      const result = await write(
        "UPDATE focus_sessions SET started_at = NOW() - make_interval(mins => $3) WHERE id = $1 AND user_id = $2 AND status = $4 AND started_at IS NOT DISTINCT FROM $5 RETURNING id",
        [id, accountId, minutesAgo, before.rows[0].status, before.rows[0].started_at], 1,
      );
      assertOne(result, "QA focus fixture update");
      return { before: before.rows[0], after: result.rows[0], rowCount: result.rowCount };
    },

    async setQuestTier({ id, expected, next, status = "open" }) {
      assertOne(await write(
        "UPDATE quests SET tier_done = $4 WHERE id = $1 AND user_id = $2 AND status = $3 AND tier_done IS NOT DISTINCT FROM $5 RETURNING id",
        [id, accountId, status, next, expected], 1,
      ), "QA quest tier update");
    },
    async restoreQuestTier({ id, original, expectedCurrent, status = "open" }) {
      const current = await read("SELECT tier_done, status FROM quests WHERE id = $1 AND user_id = $2", [id, accountId]);
      if (current.rowCount !== 1 || current.rows[0].status !== status) throw new Error("QA quest fixture changed before restoration.");
      const value = current.rows[0].tier_done;
      if (value === original) return;
      if (value !== expectedCurrent) throw new Error("QA quest tier changed concurrently; restoration was skipped.");
      await fixture.setQuestTier({ id, expected: expectedCurrent, next: original, status });
    },

    async setQuestKind({ id, expected, next }) {
      assertOne(await write(
        "UPDATE quests SET kind = $4 WHERE id = $1 AND user_id = $2 AND kind = $3 RETURNING id",
        [id, accountId, expected, next], 1,
      ), "QA quest kind update");
    },
    async restoreQuestKind({ id, original, expectedCurrent }) {
      const current = await read("SELECT kind FROM quests WHERE id = $1 AND user_id = $2", [id, accountId]);
      if (current.rowCount !== 1) throw new Error("QA quest fixture changed before restoration.");
      const value = current.rows[0].kind;
      if (value === original) return;
      if (value !== expectedCurrent) throw new Error("QA quest kind changed concurrently; restoration was skipped.");
      await fixture.setQuestKind({ id, expected: expectedCurrent, next: original });
    },

    async updateDayClose({ id, expected, next }) {
      assertRunRecordId(id, runId);
      assertOne(await write(
        "UPDATE day_closes SET missed_core = $4, rules_active = $5 WHERE id = $1 AND user_id = $2 AND missed_core IS NOT DISTINCT FROM $3 AND rules_active IS NOT DISTINCT FROM $6 RETURNING id",
        [id, accountId, expected.missedCore, next.missedCore, next.rulesActive, expected.rulesActive], 1,
      ), "QA day-close snapshot update");
    },
    async restoreDayClose({ id, original, expectedCurrent }) {
      const current = await read("SELECT missed_core, rules_active FROM day_closes WHERE id = $1 AND user_id = $2", [id, accountId]);
      if (current.rowCount !== 1) throw new Error("QA day-close fixture changed before restoration.");
      const snapshot = { missedCore: current.rows[0].missed_core, rulesActive: current.rows[0].rules_active };
      if (snapshot.missedCore === original.missedCore && snapshot.rulesActive === original.rulesActive) return;
      if (snapshot.missedCore !== expectedCurrent.missedCore || snapshot.rulesActive !== expectedCurrent.rulesActive) {
        throw new Error("QA day-close fixture changed concurrently; restoration was skipped.");
      }
      await fixture.updateDayClose({ id, expected: expectedCurrent, next: original });
    },

    async insertDayClose({ id, date }) {
      assertRunRecordId(id, runId);
      assertDate(date);
      assertOne(await write(
        `INSERT INTO day_closes
          (id, user_id, date, core_tier, penalty_total, standard_day, seed_day, missed_core, shield_used, life_event, rules_active, json, created_at)
         VALUES ($1, $2, $3, NULL, 0, FALSE, FALSE, TRUE, FALSE, FALSE, TRUE, '{}'::jsonb, NOW()) RETURNING id`,
        [id, accountId, date], 1,
      ), "QA day-close fixture insert");
    },

    async deleteDayClose(id) {
      assertRunRecordId(id, runId);
      const result = await write("DELETE FROM day_closes WHERE id = $1 AND user_id = $2 RETURNING id", [id, accountId], 1, { allowZero: true });
      if (![0, 1].includes(result?.rowCount)) throw new Error("QA day-close cleanup affected an unexpected number of rows.");
    },

    async setKv({ key, expected, nextJson, updatedAt }) {
      if (!["onboarding", "rest.days"].includes(key) || typeof nextJson !== "string" || !Number.isFinite(Date.parse(updatedAt))) {
        throw new TypeError("Unsupported QA key/value fixture operation.");
      }
      if (expected) {
        const result = await write(
          "UPDATE kv SET json = $5::jsonb, updated_at = $6::timestamptz WHERE user_id = $1 AND key = $2 AND json IS NOT DISTINCT FROM $3::jsonb AND updated_at IS NOT DISTINCT FROM $4::timestamptz RETURNING json, updated_at::text AS updated_at",
          [accountId, key, expected.json, expected.updated_at, nextJson, updatedAt], 1,
        );
        return assertOne(result, "QA key/value snapshot update");
      }
      return assertOne(await write(
        "INSERT INTO kv (user_id, key, json, updated_at) VALUES ($1, $2, $3::jsonb, $4::timestamptz) ON CONFLICT (user_id, key) DO NOTHING RETURNING json, updated_at::text AS updated_at",
        [accountId, key, nextJson, updatedAt], 1,
      ), "QA key/value fixture insert");
    },

    async restoreKv({ key, expectedCurrent, before }) {
      if (!["onboarding", "rest.days"].includes(key)) throw new TypeError("Unsupported QA key/value restore operation.");
      const current = await read("SELECT json, updated_at::text AS updated_at FROM kv WHERE user_id = $1 AND key = $2", [accountId, key]);
      if (before) {
        const originalStillThere = await read(
          "SELECT key FROM kv WHERE user_id = $1 AND key = $2 AND json IS NOT DISTINCT FROM $3::jsonb AND updated_at IS NOT DISTINCT FROM $4::timestamptz",
          [accountId, key, before.json, before.updated_at],
        );
        if (originalStillThere.rowCount === 1) return;
      } else if (current.rowCount === 0) {
        return;
      }
      const appliedFixture = await read(
        "SELECT key FROM kv WHERE user_id = $1 AND key = $2 AND json IS NOT DISTINCT FROM $3::jsonb AND updated_at IS NOT DISTINCT FROM $4::timestamptz",
        [accountId, key, expectedCurrent.json, expectedCurrent.updated_at],
      );
      if (appliedFixture.rowCount !== 1) throw new Error("QA key/value snapshot changed concurrently; restoration was skipped.");
      if (before) {
        assertOne(await write(
          "UPDATE kv SET json = $5::jsonb, updated_at = $6::timestamptz WHERE user_id = $1 AND key = $2 AND json IS NOT DISTINCT FROM $3::jsonb AND updated_at IS NOT DISTINCT FROM $4::timestamptz RETURNING key",
          [accountId, key, expectedCurrent.json, expectedCurrent.updated_at, before.json, before.updated_at], 1,
        ), "QA key/value snapshot restore");
      } else {
        assertOne(await write(
          "DELETE FROM kv WHERE user_id = $1 AND key = $2 AND json IS NOT DISTINCT FROM $3::jsonb AND updated_at IS NOT DISTINCT FROM $4::timestamptz RETURNING key",
          [accountId, key, expectedCurrent.json, expectedCurrent.updated_at], 1,
        ), "QA key/value fixture cleanup");
      }
    },

    async insertStudyLog({ id, clientRequestId, topic, studiedOn, sourceText, createdAt }) {
      assertRunRecordId(id, runId);
      if (typeof clientRequestId !== "string" || !clientRequestId.startsWith(`${runId}:`)) throw new Error("Study-log fixture request identity is not run-bound.");
      assertDate(studiedOn);
      assertOne(await write(
        `INSERT INTO study_logs
          (id, user_id, client_request_id, topic, studied_on, source_text, status, decision, reason, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'scheduled', 'schedule', '', $7, $7) RETURNING id`,
        [id, accountId, clientRequestId, topic, studiedOn, sourceText, createdAt], 1,
      ), "QA Study Log fixture insert");
    },

    async insertStudyLogReview({ id, studyLogId, scheduledOn, createdAt }) {
      assertRunRecordId(id, runId);
      assertRunRecordId(studyLogId, runId);
      assertDate(scheduledOn);
      assertOne(await write(
        `INSERT INTO study_log_reviews
          (id, user_id, study_log_id, checkpoint, offset_days, front, back, scheduled_on, due_on, status, done_on, created_at, updated_at)
         VALUES ($1, $2, $3, 1, 3, 'Fixture prompt', 'Fixture answer', $4, $4, 'pending', NULL, $5, $5) RETURNING id`,
        [id, accountId, studyLogId, scheduledOn, createdAt], 1,
      ), "QA Study Log review fixture insert");
    },

    async insertBoardClaim({ id, date, createdAt }) {
      assertRunRecordId(id, runId);
      assertDate(date);
      assertOne(await write(
        "INSERT INTO board_claims (id, user_id, game_day, gold, loot, created_at) VALUES ($1, $2, $3, 1, 'codex', $4) RETURNING id",
        [id, accountId, date, createdAt], 1,
      ), "QA board-claim fixture insert");
    },

    async insertLootRoll({ id, date, createdAt }) {
      assertRunRecordId(id, runId);
      assertDate(date);
      assertOne(await write(
        "INSERT INTO loot_rolls (id, user_id, date, result, pity_counter, created_at) VALUES ($1, $2, $3, 'codex', 0, $4) RETURNING id",
        [id, accountId, date, createdAt], 1,
      ), "QA loot-roll fixture insert");
    },

    async deleteStudyFixtureRow(table, id) {
      assertRunRecordId(id, runId);
      const operations = {
        study_log_reviews: "DELETE FROM study_log_reviews WHERE id = $1 AND user_id = $2 RETURNING id",
        study_logs: "DELETE FROM study_logs WHERE id = $1 AND user_id = $2 AND left(client_request_id, length($3)) = $3 RETURNING id",
        board_claims: "DELETE FROM board_claims WHERE id = $1 AND user_id = $2 RETURNING id",
        loot_rolls: "DELETE FROM loot_rolls WHERE id = $1 AND user_id = $2 RETURNING id",
      };
      const text = operations[table];
      if (!text) throw new TypeError("Unsupported QA fixture cleanup table.");
      const values = table === "study_logs" ? [id, accountId, `${runId}:`] : [id, accountId];
      const result = await write(text, values, 1, { allowZero: true });
      if (![0, 1].includes(result?.rowCount)) throw new Error(`QA ${table} cleanup affected an unexpected number of rows.`);
    },

    async cleanupRunStudyLogs() {
      const logs = await read(
        "SELECT id FROM study_logs WHERE user_id = $1 AND left(client_request_id, length($2)) = $2",
        [accountId, `${runId}:`],
      );
      const ids = logs.rows.map((row) => row.id);
      if (!ids.length) return 0;
      const reviews = await read("SELECT id FROM study_log_reviews WHERE user_id = $1 AND study_log_id = ANY($2::text[])", [accountId, ids]);
      for (const row of reviews.rows) {
        assertOne(await write(
          "DELETE FROM study_log_reviews WHERE id = $1 AND user_id = $2 RETURNING id",
          [row.id, accountId], 1,
        ), "Run-owned Study Log review cleanup");
      }
      for (const id of ids) {
        assertOne(await write(
          "DELETE FROM study_logs WHERE id = $1 AND user_id = $2 AND left(client_request_id, length($3)) = $3 RETURNING id",
          [id, accountId, `${runId}:`], 1,
        ), "Run-owned Study Log cleanup");
      }
      return ids.length;
    },

    async setReviewCardDueOn({ id, expected, next }) {
      assertDate(expected);
      assertDate(next);
      assertOne(await write(
        "UPDATE review_cards SET due_on = $4 WHERE id = $1 AND user_id = $2 AND due_on = $3 RETURNING id",
        [id, accountId, expected, next], 1,
      ), "QA review-card date update");
    },
    async restoreReviewCardDueOn({ id, original, expectedCurrent }) {
      const current = await read("SELECT due_on FROM review_cards WHERE id = $1 AND user_id = $2", [id, accountId]);
      if (current.rowCount !== 1) throw new Error("QA review-card fixture changed before restoration.");
      const value = current.rows[0].due_on instanceof Date ? current.rows[0].due_on.toISOString().slice(0, 10) : String(current.rows[0].due_on).slice(0, 10);
      if (value === original) return;
      if (value !== expectedCurrent) throw new Error("QA review-card date changed concurrently; restoration was skipped.");
      await fixture.setReviewCardDueOn({ id, expected: expectedCurrent, next: original });
    },

    async setStudyLogReviewStatus({ id, expected, next }) {
      assertOne(await write(
        "UPDATE study_log_reviews SET status = $4 WHERE id = $1 AND user_id = $2 AND status = $3 RETURNING id",
        [id, accountId, expected, next], 1,
      ), "QA Study Log review status update");
    },
    async restoreStudyLogReviewStatus({ id, original, expectedCurrent }) {
      const current = await read("SELECT status FROM study_log_reviews WHERE id = $1 AND user_id = $2", [id, accountId]);
      if (current.rowCount !== 1) throw new Error("QA Study Log review fixture changed before restoration.");
      const value = current.rows[0].status;
      if (value === original) return;
      if (value !== expectedCurrent) throw new Error("QA Study Log review status changed concurrently; restoration was skipped.");
      await fixture.setStudyLogReviewStatus({ id, expected: expectedCurrent, next: original });
    },
  };
  return Object.freeze(fixture);
}
