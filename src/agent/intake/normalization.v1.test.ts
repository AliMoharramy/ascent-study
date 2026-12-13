import { describe, expect, it } from "vitest";
import {
  containsUnsafeBidiControlsV1, normalizeForMatchingV1, parseExplicitDurationMinutesV1,
  resolveDateMentionV1, resolveGameDayMentionV1, resolveLocalWallTimeV1,
} from "@/agent/intake/normalization.v1";

const environment = { now: "2026-12-04T20:45:00.000Z", timeZone: "Asia/Tehran", rolloverHour: 4 };

describe("bounded bilingual intake normalization", () => {
  it("normalizes Persian and Arabic digits only on the matching surface", () => {
    expect(normalizeForMatchingV1("  ١٤۰۵   کِتاب  ")).toBe("1405 کِتاب");
    expect(parseExplicitDurationMinutesV1("یک ١ ساعت و ٣٠ دقیقه")).toBe(90);
  });

  it("resolves Jalali and relative local dates without mixing them with Game Day", () => {
    const jalali = resolveDateMentionV1("در تاریخ ۱۳ آذر ۱۴۰۵", environment);
    expect(jalali?.basis).toBe("explicit_jalali");
    expect(jalali?.calendarDate).toBe("2026-12-04");
    const tomorrow = resolveDateMentionV1("tomorrow", environment);
    expect(tomorrow?.calendarDate).toBe("2026-12-06");
    expect(resolveGameDayMentionV1("tomorrow", environment)).toBe("2026-12-05");
    expect(resolveGameDayMentionV1("Game Day 2026-12-03", environment)).toBe("2026-12-03");
    expect(resolveGameDayMentionV1("2026-12-03", environment)).toBeNull();
  });

  it("fails closed for ambiguous, missing, and invalid local wall times", () => {
    expect(resolveLocalWallTimeV1({ localDate: "2026-11-01", localTime: "01:30", timeZone: "America/New_York" }).kind).toBe("ambiguous");
    expect(resolveLocalWallTimeV1({ localDate: "2026-03-08", localTime: "02:30", timeZone: "America/New_York" }).kind).toBe("nonexistent");
    expect(resolveLocalWallTimeV1({ localDate: "2026-03-08", localTime: "02:30", timeZone: "Not/AZone" }).kind).toBe("invalid_timezone");
  });

  it("preserves and rejects bidi controls for processing", () => {
    expect(containsUnsafeBidiControlsV1("درس \u202elog")).toBe(true);
    expect(containsUnsafeBidiControlsV1("درس log")).toBe(false);
  });
});
