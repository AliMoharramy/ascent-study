import { afterEach, describe, expect, it } from "vitest";
import { createTestDb } from "../src/db/testing.ts";

const pools = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((database) => database.close()));
});

describe("QA SQL read boundary", () => {
  it("uses a PostgreSQL read-only transaction and extended protocol for one statement", async () => {
    const database = await createTestDb({ label: "qaread" });
    pools.push(database);
    await database.pool.query("CREATE TABLE protected_fixture (id text PRIMARY KEY)");
    await database.pool.query("INSERT INTO protected_fixture (id) VALUES ($1)", ["keep"]);

    const { executeReadOnlyTransaction } = await import("./qa-isolation.mjs");
    await expect(executeReadOnlyTransaction(database.pool, {
      text: "DELETE FROM protected_fixture WHERE id = $1",
      values: ["keep"],
      queryMode: "extended",
    })).rejects.toMatchObject({ code: "25006" });

    await expect(executeReadOnlyTransaction(database.pool, {
      text: "SELECT 1; DELETE FROM protected_fixture WHERE id = $1",
      values: ["keep"],
      queryMode: "extended",
    })).rejects.toBeInstanceOf(Error);

    const remaining = await database.pool.query("SELECT id FROM protected_fixture");
    expect(remaining.rows).toEqual([{ id: "keep" }]);
  });
});
