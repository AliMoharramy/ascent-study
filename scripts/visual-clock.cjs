const fixedNow = process.env.VISUAL_FIXED_NOW;
if (!fixedNow) throw new Error("VISUAL_FIXED_NOW must be set for disposable visual captures.");
const fixedTimestamp = Date.parse(fixedNow);
if (!Number.isFinite(fixedTimestamp)) throw new Error("VISUAL_FIXED_NOW must be a valid timestamp.");

const NativeDate = globalThis.Date;
class VisualFixedDate extends NativeDate {
  constructor(...args) {
    super(...(args.length === 0 ? [fixedTimestamp] : args));
  }
  static now() {
    return fixedTimestamp;
  }
}
globalThis.Date = VisualFixedDate;
