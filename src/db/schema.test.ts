import { describe, expect, it } from "vitest";
import { pgTables } from "./schema";

describe("Drizzle study-log schema", () => {
  it("registers both study-log tables for migrations and database operations", () => {
    const names = Object.keys(pgTables);
    expect(names).toContain("study_logs");
    expect(names).toContain("study_log_reviews");
    expect(names).toContain("ai_budget_reservations");
    expect(names).toContain("agent_export_audit");
    expect(names).toHaveLength(88);
  });
});
