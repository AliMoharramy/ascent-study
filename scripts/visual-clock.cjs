const fixedNow = process.env.VISUAL_FIXED_NOW;
if (!fixedNow) throw new Error("VISUAL_FIXED_NOW must be set for disposable visual captures.");
const fixedTimestamp = Date.parse(fixedNow);
if (!Number.isFinite(fixedTimestamp)) throw new Error("VISUAL_FIXED_NOW must be a valid timestamp.");

const NativeDate = globalThis.Date;
const VisualFixedDate = new Proxy(NativeDate, {
  apply() {
    return new NativeDate(fixedTimestamp).toString();
  },
  construct(target, args, newTarget) {
    return Reflect.construct(target, args.length === 0 ? [fixedTimestamp] : args, newTarget);
  },
});
VisualFixedDate.now = () => fixedTimestamp;
globalThis.Date = VisualFixedDate;
