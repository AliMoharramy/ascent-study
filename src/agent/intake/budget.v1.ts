export interface AgentBudgetLimitsV1 {
  /** Approved Agent policy is deliberately not present in the repository; callers must inject an isolated setting. */
  dailyRequestLimit: number;
  monthlyRequestLimit: number;
  dailyTokenLimit: number;
  monthlyTokenLimit: number;
  dailyCostLimitMicroUsd: number;
  monthlyCostLimitMicroUsd: number;
  maxOutputTokens: 700;
  inputMicroUsdPerThousandTokens: number;
  outputMicroUsdPerThousandTokens: number;
}

export type AgentBudgetReservationV1 = {
  id: string;
  ownerId: string;
  requestId: string;
  gameDay: string;
  budgetMonth: string;
  reservedInputTokens: number;
  reservedOutputTokens: number;
  reservedCostMicroUsd: number;
  status: "reserved" | "settled" | "uncertain";
  settledInputTokens: number | null;
  settledOutputTokens: number | null;
  settledCostMicroUsd: number | null;
};

export type BudgetReservationResultV1 =
  | { kind: "reserved"; reservation: AgentBudgetReservationV1 }
  | { kind: "exhausted"; reason: "daily_requests" | "monthly_requests" | "daily_tokens" | "monthly_tokens" | "daily_cost" | "monthly_cost" }
  | { kind: "duplicate_request" };

export type ProviderUsageV1 = { inputTokens: number; outputTokens: number };

function safeNonNegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function safeLimit(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function estimatedCostMicroUsd(tokensIn: number, tokensOut: number, limits: AgentBudgetLimitsV1): number {
  return Math.ceil(
    (tokensIn * limits.inputMicroUsdPerThousandTokens + tokensOut * limits.outputMicroUsdPerThousandTokens) / 1000,
  );
}

/**
 * In-memory ledger for deterministic tests only. It has no production fallback and is not shared with ai_budget_reservations.
 * An uncertain or unreported request retains its full reservation until an explicit test reconciliation.
 */
export class SyntheticAgentBudgetLedgerV1 {
  private readonly reservations = new Map<string, AgentBudgetReservationV1>();
  private sequence = 0;

  constructor(private readonly limits: AgentBudgetLimitsV1) {
    if (
      !safeLimit(limits.dailyRequestLimit) || !safeLimit(limits.monthlyRequestLimit) ||
      !safeLimit(limits.dailyTokenLimit) || !safeLimit(limits.monthlyTokenLimit) ||
      !safeLimit(limits.dailyCostLimitMicroUsd) || !safeLimit(limits.monthlyCostLimitMicroUsd) ||
      limits.maxOutputTokens !== 700 || !safeNonNegativeInteger(limits.inputMicroUsdPerThousandTokens) ||
      !safeNonNegativeInteger(limits.outputMicroUsdPerThousandTokens)
    ) throw new RangeError("Synthetic Agent budget limits are invalid");
  }

  reserve(input: {
    ownerId: string;
    requestId: string;
    gameDay: string;
    estimatedInputTokens: number;
  }): BudgetReservationResultV1 {
    if (!input.ownerId || !input.requestId || !/^\d{4}-\d{2}-\d{2}$/u.test(input.gameDay) ||
      !safeNonNegativeInteger(input.estimatedInputTokens)) throw new TypeError("Synthetic Agent reservation input is invalid");
    const requestKey = `${input.ownerId}\u0000${input.requestId}`;
    if ([...this.reservations.values()].some((row) => `${row.ownerId}\u0000${row.requestId}` === requestKey)) {
      return { kind: "duplicate_request" };
    }

    const budgetMonth = input.gameDay.slice(0, 7);
    const daily = [...this.reservations.values()].filter((row) => row.ownerId === input.ownerId && row.gameDay === input.gameDay);
    const monthly = [...this.reservations.values()].filter((row) => row.ownerId === input.ownerId && row.budgetMonth === budgetMonth);
    if (daily.length >= this.limits.dailyRequestLimit) return { kind: "exhausted", reason: "daily_requests" };
    if (monthly.length >= this.limits.monthlyRequestLimit) return { kind: "exhausted", reason: "monthly_requests" };

    const reservedInputTokens = input.estimatedInputTokens;
    const reservedOutputTokens = this.limits.maxOutputTokens;
    const reservedTokens = reservedInputTokens + reservedOutputTokens;
    const accountedTokens = (row: AgentBudgetReservationV1) => row.status === "settled"
      ? (row.settledInputTokens ?? row.reservedInputTokens) + (row.settledOutputTokens ?? row.reservedOutputTokens)
      : row.reservedInputTokens + row.reservedOutputTokens;
    const accountedCost = (row: AgentBudgetReservationV1) => row.status === "settled"
      ? (row.settledCostMicroUsd ?? row.reservedCostMicroUsd)
      : row.reservedCostMicroUsd;
    if (daily.reduce((total, row) => total + accountedTokens(row), 0) + reservedTokens > this.limits.dailyTokenLimit) {
      return { kind: "exhausted", reason: "daily_tokens" };
    }
    if (monthly.reduce((total, row) => total + accountedTokens(row), 0) + reservedTokens > this.limits.monthlyTokenLimit) {
      return { kind: "exhausted", reason: "monthly_tokens" };
    }
    const reservedCostMicroUsd = estimatedCostMicroUsd(reservedInputTokens, reservedOutputTokens, this.limits);
    if (daily.reduce((total, row) => total + accountedCost(row), 0) + reservedCostMicroUsd > this.limits.dailyCostLimitMicroUsd) {
      return { kind: "exhausted", reason: "daily_cost" };
    }
    if (monthly.reduce((total, row) => total + accountedCost(row), 0) + reservedCostMicroUsd > this.limits.monthlyCostLimitMicroUsd) {
      return { kind: "exhausted", reason: "monthly_cost" };
    }

    const reservation: AgentBudgetReservationV1 = {
      id: `synthetic-agent-reservation-${++this.sequence}`,
      ownerId: input.ownerId,
      requestId: input.requestId,
      gameDay: input.gameDay,
      budgetMonth,
      reservedInputTokens,
      reservedOutputTokens,
      reservedCostMicroUsd,
      status: "reserved",
      settledInputTokens: null,
      settledOutputTokens: null,
      settledCostMicroUsd: null,
    };
    this.reservations.set(reservation.id, reservation);
    return { kind: "reserved", reservation: { ...reservation } };
  }

  settle(reservationId: string, usage: ProviderUsageV1 | null): AgentBudgetReservationV1 {
    const row = this.reservations.get(reservationId);
    if (!row || row.status !== "reserved") throw new Error("Synthetic Agent reservation is unavailable");
    if (!usage || !safeNonNegativeInteger(usage.inputTokens) || !safeNonNegativeInteger(usage.outputTokens) ||
      usage.outputTokens > this.limits.maxOutputTokens || usage.inputTokens > row.reservedInputTokens) {
      row.status = "uncertain";
      return { ...row };
    }
    row.status = "settled";
    row.settledInputTokens = usage.inputTokens;
    row.settledOutputTokens = usage.outputTokens;
    row.settledCostMicroUsd = estimatedCostMicroUsd(usage.inputTokens, usage.outputTokens, this.limits);
    return { ...row };
  }

  markUncertain(reservationId: string): AgentBudgetReservationV1 {
    const row = this.reservations.get(reservationId);
    if (!row || row.status !== "reserved") throw new Error("Synthetic Agent reservation is unavailable");
    row.status = "uncertain";
    return { ...row };
  }

  release(reservationId: string): void {
    const row = this.reservations.get(reservationId);
    if (!row || row.status !== "reserved") throw new Error("Synthetic Agent reservation is unavailable");
    this.reservations.delete(reservationId);
  }

  snapshot(): AgentBudgetReservationV1[] {
    return [...this.reservations.values()].map((row) => ({ ...row }));
  }
}

export function estimateInputTokensConservativelyV1(serializedPromptBytes: number): number {
  if (!Number.isSafeInteger(serializedPromptBytes) || serializedPromptBytes < 0) throw new RangeError("Prompt byte count is invalid");
  // Byte-level tokenization is a deliberately pessimistic bound for Persian and mixed-script input.
  return serializedPromptBytes;
}
