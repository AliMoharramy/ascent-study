import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "@/db/testing";
import { dailyCheckins, reviews } from "@/db/schema";
import { eq } from "drizzle-orm";
import { createUser } from "./auth";
import { getCheckin } from "./checkins";
import { hasNightlyReview } from "./reviews";

let fixture: TestDb;
let ownerId: string;
let otherOwnerId: string;
const day = "2026-11-28";
const at = "2026-11-28T12:00:00.000Z";

beforeEach(async () => {
  fixture = await createTestDb({ label: "today-reflection" });
  await fixture.query('DROP INDEX "uq_users_singleton"');
  ownerId = await createUser(fixture.db, {
    username: "today-reflection-owner",
    name: "Owner",
    password: "local test password",
  });
  otherOwnerId = await createUser(fixture.db, {
    username: "today-reflection-other",
    name: "Other owner",
    password: "local test password",
  });
});

afterEach(async () => {
  await fixture?.close();
});

describe("Today reflection status", () => {
  it("keeps check-in and nightly-review readiness independent and owner-scoped", async () => {
    await fixture.db.insert(dailyCheckins).values({
      id: "owner-checkin",
      userId: ownerId,
      date: day,
      energyMorning: 3,
      blocker: "private reflection text",
      createdAt: at,
      updatedAt: at,
    });
    await fixture.db.insert(reviews).values({
      id: "other-nightly",
      userId: otherOwnerId,
      kind: "nightly",
      date: day,
      json: JSON.stringify({ spark: "other owner private text", envDone: [] }),
      createdAt: at,
      updatedAt: at,
    });

    expect(await getCheckin(fixture.db, ownerId, day)).toMatchObject({
      id: "owner-checkin",
      userId: ownerId,
    });
    expect(await hasNightlyReview(fixture.db, ownerId, day)).toBe(false);
    expect(await hasNightlyReview(fixture.db, otherOwnerId, day)).toBe(true);

    await fixture.db.insert(reviews).values({
      id: "owner-nightly",
      userId: ownerId,
      kind: "nightly",
      date: day,
      json: JSON.stringify({ spark: "owner private text", envDone: [] }),
      createdAt: at,
      updatedAt: at,
    });
    expect(await hasNightlyReview(fixture.db, ownerId, day)).toBe(true);

    await fixture.db.delete(dailyCheckins).where(eq(dailyCheckins.id, "owner-checkin"));
    expect(await getCheckin(fixture.db, ownerId, day)).toBeNull();
    expect(await hasNightlyReview(fixture.db, ownerId, day)).toBe(true);
    expect(await hasNightlyReview(fixture.db, ownerId, "2026-11-27")).toBe(false);
  });
});
