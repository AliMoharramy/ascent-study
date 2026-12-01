const fixedNow = process.env.VISUAL_FIXED_NOW;
if (!fixedNow) throw new Error("VISUAL_FIXED_NOW must be set for disposable visual captures.");
const fixedTimestamp = Date.parse(fixedNow);
if (!Number.isFinite(fixedTimestamp)) throw new Error("VISUAL_FIXED_NOW must be a valid timestamp.");

function activateVisualClock() {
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

  const readyPath = process.env.VISUAL_CLOCK_READY_FILE;
  if (readyPath) require("node:fs").writeFileSync(readyPath, "ready\n", { mode: 0o600 });
}

const activationPath = process.env.VISUAL_CLOCK_ACTIVATE_FILE;
if (!activationPath) {
  activateVisualClock();
} else {
  const fs = require("node:fs");
  if (fs.existsSync(activationPath)) {
    activateVisualClock();
  } else {
    const activationPoll = setInterval(() => {
      if (!fs.existsSync(activationPath)) return;
      clearInterval(activationPoll);
      activateVisualClock();
    }, 25);
    activationPoll.unref();
  }
}
