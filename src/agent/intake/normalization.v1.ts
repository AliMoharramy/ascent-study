import { gameDay, localParts } from "@/lib/time";
import { jalaliToIso } from "@/i18n/jalali";

const ARABIC_INDIC_ZERO = 0x0660;
const PERSIAN_ZERO = 0x06f0;

/** A matching surface only. The original user-authored string is never replaced by this value. */
export function normalizeForMatchingV1(value: string): string {
  return value
    .normalize("NFC")
    .replace(/[\u0660-\u0669\u06f0-\u06f9]/gu, (digit) => {
      const codePoint = digit.codePointAt(0)!;
      const zero = codePoint >= PERSIAN_ZERO ? PERSIAN_ZERO : ARABIC_INDIC_ZERO;
      return String(codePoint - zero);
    })
    .replace(/[\u064a\u0649]/gu, "ی")
    .replace(/\u0643/gu, "ک")
    .replace(/[\t\n\r\f\v\p{Zs}]+/gu, " ")
    .trim();
}

/** Bidi overrides can make quoted evidence appear different from what is evaluated. Preserve, but refuse to process, them. */
export function containsUnsafeBidiControlsV1(value: string): boolean {
  return /[\u202a-\u202e\u2066-\u2069]/u.test(value);
}

export function evidenceOccursInMessageV1(message: string, quote: string): boolean {
  const source = normalizeForMatchingV1(message);
  const evidence = normalizeForMatchingV1(quote);
  return evidence.length > 0 && source.includes(evidence);
}

export interface IntakeDateEnvironmentV1 {
  now: string;
  timeZone: string;
  rolloverHour: number;
}

export type DateMentionV1 = {
  calendarDate: string;
  expression: string;
  basis: "explicit_gregorian" | "explicit_jalali" | "relative_local_calendar";
};

export function resolveGameDayMentionV1(text: string, environment: IntakeDateEnvironmentV1): string | null {
  const mention = resolveDateMentionV1(text, environment);
  if (!mention) return null;
  if (/\bgame\s*day\b|روز\s*بازی/u.test(normalizeForMatchingV1(text).toLocaleLowerCase())) return mention.calendarDate;
  if (mention.basis !== "relative_local_calendar") return null;
  try {
    const localToday = localParts(new Date(environment.now), environment.timeZone).date;
    const delta = (Date.parse(`${mention.calendarDate}T00:00:00Z`) - Date.parse(`${localToday}T00:00:00Z`)) / 86_400_000;
    if (!Number.isInteger(delta) || Math.abs(delta) > 30) return null;
    return addCalendarDaysV1(gameDay(new Date(environment.now), environment.timeZone, environment.rolloverHour), delta);
  } catch { return null; }
}

export type LocalWallTimeResultV1 =
  | { kind: "resolved"; instant: string }
  | { kind: "ambiguous" }
  | { kind: "nonexistent" }
  | { kind: "invalid_timezone" }
  | { kind: "invalid_local_time" };

const relativeExpressions: Array<{ pattern: RegExp; delta: number }> = [
  { pattern: /\bday after tomorrow\b/i, delta: 2 },
  { pattern: /\btomorrow\b/i, delta: 1 },
  { pattern: /\byesterday\b/i, delta: -1 },
  { pattern: /\btoday\b/i, delta: 0 },
  { pattern: /پس\s*فردا/u, delta: 2 },
  { pattern: /فردا/u, delta: 1 },
  { pattern: /دیروز/u, delta: -1 },
  { pattern: /امروز/u, delta: 0 },
];

function addCalendarDaysV1(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function validIsoDateV1(date: string): boolean {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function explicitDateMentionV1(text: string): DateMentionV1 | null {
  const numeric = /(?<!\d)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/u.exec(text);
  if (numeric) {
    const raw = numeric[0];
    const year = Number(numeric[1]);
    const month = Number(numeric[2]);
    const day = Number(numeric[3]);
    if (year >= 1300 && year <= 1600) {
      try {
        return { calendarDate: jalaliToIso(`${year}/${month}/${day}`), expression: raw, basis: "explicit_jalali" };
      } catch {
        return null;
      }
    }
    const date = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return validIsoDateV1(date) ? { calendarDate: date, expression: raw, basis: "explicit_gregorian" } : null;
  }

  const months = new Map([
    ["فروردین", 1], ["اردیبهشت", 2], ["خرداد", 3], ["تیر", 4], ["مرداد", 5], ["شهریور", 6],
    ["مهر", 7], ["آبان", 8], ["آذر", 9], ["دی", 10], ["بهمن", 11], ["اسفند", 12],
  ]);
  const jalaliName = /(\d{1,2})\s+(فروردین|اردیبهشت|خرداد|تیر|مرداد|شهریور|مهر|آبان|آذر|دی|بهمن|اسفند)\s+(\d{4})/u.exec(text);
  if (jalaliName) {
    const day = Number(jalaliName[1]);
    const month = months.get(jalaliName[2]!);
    const year = Number(jalaliName[3]);
    if (month !== undefined) {
      try {
        return { calendarDate: jalaliToIso(`${year}/${month}/${day}`), expression: jalaliName[0], basis: "explicit_jalali" };
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** Resolves only an explicit date expression. It never substitutes Game Day for a local calendar date. */
export function resolveDateMentionV1(text: string, environment: IntakeDateEnvironmentV1): DateMentionV1 | null {
  const normalized = normalizeForMatchingV1(text);
  const explicit = explicitDateMentionV1(normalized);
  if (explicit) return explicit;
  const relative = relativeExpressions.find(({ pattern }) => pattern.test(normalized));
  if (!relative) return null;
  let localToday: string;
  try { localToday = localParts(new Date(environment.now), environment.timeZone).date; }
  catch { return null; }
  const expression = relative.pattern.exec(normalized)?.[0] ?? normalized;
  return {
    calendarDate: addCalendarDaysV1(localToday, relative.delta),
    expression,
    basis: "relative_local_calendar",
  };
}

function localDateTimePartsV1(instant: Date, formatter: Intl.DateTimeFormat): string | null {
  try {
    const parts = formatter.formatToParts(instant);
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}`;
  } catch {
    return null;
  }
}

/**
 * Maps a wall clock time to UTC only when the timezone has exactly one matching instant.
 * Unlike localToUtc, this never chooses one DST fold or shifts a nonexistent time.
 */
export function resolveLocalWallTimeV1(input: {
  localDate: string;
  localTime: string;
  timeZone: string;
}): LocalWallTimeResultV1 {
  const target = `${input.localDate}T${input.localTime}`;
  if (!validIsoDateV1(input.localDate) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(input.localTime)) {
    return { kind: "invalid_local_time" };
  }
  const wallEpoch = Date.parse(`${target}:00Z`);
  if (!Number.isFinite(wallEpoch)) return { kind: "invalid_local_time" };

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: input.timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  } catch { return { kind: "invalid_timezone" }; }

  // Discover the small set of timezone offsets around this date, then verify every candidate exactly.
  const offsets = new Set<number>();
  for (let hours = -48; hours <= 48; hours += 3) {
    const sample = wallEpoch + hours * 3_600_000;
    const represented = localDateTimePartsV1(new Date(sample), formatter);
    if (represented === null) return { kind: "invalid_timezone" };
    const localAsUtc = Date.parse(`${represented}:00Z`);
    offsets.add(localAsUtc - sample);
  }
  const exact: number[] = [];
  for (const offset of offsets) {
    const candidate = wallEpoch - offset;
    if (localDateTimePartsV1(new Date(candidate), formatter) === target) exact.push(candidate);
  }
  const unique = [...new Set(exact)].sort((a, b) => a - b);
  if (unique.length === 0) return { kind: "nonexistent" };
  if (unique.length > 1) return { kind: "ambiguous" };
  return { kind: "resolved", instant: new Date(unique[0]!).toISOString() };
}

export function gameDayForResolvedStartV1(input: {
  startAt: string;
  timeZone: string;
  rolloverHour: number;
}): string {
  if (!Number.isInteger(input.rolloverHour) || input.rolloverHour < 0 || input.rolloverHour > 23) {
    throw new RangeError("Invalid Game Day rollover hour");
  }
  return gameDay(new Date(input.startAt), input.timeZone, input.rolloverHour);
}

export function parseExplicitDurationMinutesV1(text: string): number | null {
  const normalized = normalizeForMatchingV1(text).toLowerCase();
  const hours = /(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h|ساعت)/u.exec(normalized);
  const minutes = /(\d+)\s*(?:minutes?|mins?|min|m|دقیقه)/u.exec(normalized);
  const hourMinutes = hours ? Number(hours[1]) * 60 : 0;
  const minuteValue = minutes ? Number(minutes[1]) : 0;
  if (!hours && !minutes) return null;
  if (!Number.isFinite(hourMinutes) || !Number.isInteger(hourMinutes) || hourMinutes < 0) return null;
  return hourMinutes + minuteValue;
}

export function extractExplicitClockTimesV1(text: string): string[] {
  const normalized = normalizeForMatchingV1(text);
  return [...normalized.matchAll(/(?<!\d)(\d{1,2}):(\d{2})(?!\d)/gu)]
    .map((match) => `${String(Number(match[1])).padStart(2, "0")}:${match[2]}`)
    .filter((time) => /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(time));
}
