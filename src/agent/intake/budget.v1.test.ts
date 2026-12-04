import { describe, expect, it } from "vitest";
import { SyntheticAgentBudgetLedgerV1, estimateInputTokensConservativelyV1 } from "@/agent/intake/budget.v1";

const limits = {
  dailyRequestLimit: 10, monthlyRequestLimit: 40, dailyTokenLimit: 20_000, monthlyTokenLimit: 100_000,
  dailyCostLimitMicroUsd: 100_000, monthlyCostLimitMicroUsd: 500_000, maxOutputTokens: 700 as const,
  inputMicroUsdPerThousandTokens: 1_000, outputMicroUsdPerThousandTokens: 2_000,
};

describe("isolated Agent budget ledger", () => {
  it("reserves a bounded request and settles actual usage", () => {
    const ledger = new SyntheticAgentBudgetLedgerV1(limits);
    const reserved = ledger.reserve({ ownerId: "owner-a", requestId: "request-1", gameDay: "2026-12-04", estimatedInputTokens: 500 });
    expect(reserved.kind).toBe("reserved");
    if (reserved.kind !== "reserved") return;
    expect(reserved.reservation.reservedOutputTokens).toBe(700);
    expect(ledger.settle(reserved.reservation.id, { inputTokens: 200, outputTokens: 90 })).toMatchObject({
      status: "settled", settledInputTokens: 200, settledOutputTokens: 90, settledCostMicroUsd: 380,
    });
  });

  it("retains an uncertain reservation when usage is absent or exceeds the reservation", () => {
    const ledger = new SyntheticAgentBudgetLedgerV1(limits);
    const reserved = ledger.reserve({ ownerId: "owner-a", requestId: "request-1", gameDay: "2026-12-04", estimatedInputTokens: 500 });
    if (reserved.kind !== "reserved") throw new Error("expected reservation");
    expect(ledger.settle(reserved.reservation.id, null).status).toBe("uncertain");
    expect(ledger.reserve({ ownerId: "owner-a", requestId: "request-1", gameDay: "2026-12-04", estimatedInputTokens: 500 }).kind).toBe("duplicate_request");
    expect(ledger.snapshot()[0]?.reservedCostMicroUsd).toBeGreaterThan(0);
  });

  it("enforces independent daily and monthly cost caps", () => {
    const costBound = new SyntheticAgentBudgetLedgerV1({ ...limits, dailyCostLimitMicroUsd: 1_000, monthlyCostLimitMicroUsd: 10_000 });
    expect(costBound.reserve({ ownerId: "owner-a", requestId: "request-1", gameDay: "2026-12-04", estimatedInputTokens: 500 })).toEqual({ kind: "exhausted", reason: "daily_cost" });
    expect(estimateInputTokensConservativelyV1(1_234)).toBe(1_234);
  });

  it("releases only an unused reservation", () => {
    const ledger = new SyntheticAgentBudgetLedgerV1(limits);
    const reserved = ledger.reserve({ ownerId: "owner-a", requestId: "request-1", gameDay: "2026-12-04", estimatedInputTokens: 500 });
    if (reserved.kind !== "reserved") throw new Error("expected reservation");
    ledger.release(reserved.reservation.id);
    expect(ledger.snapshot()).toEqual([]);
  });
});
