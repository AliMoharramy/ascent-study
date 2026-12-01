import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";

const DISABLE_MOTION = "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}";

export async function installVisualPageOverrides(page, fixedNow = null) {
  const fixedNowMs = fixedNow ? Date.parse(fixedNow) : null;
  if (fixedNow && !Number.isFinite(fixedNowMs)) throw new Error("VISUAL_FIXED_NOW must be a valid fixed timestamp.");

  await page.evaluateOnNewDocument((nowMs, motionCss) => {
    if (Number.isFinite(nowMs)) {
      const NativeDate = Date;
      class FixedDate extends NativeDate {
        constructor(...args) {
          super(...(args.length === 0 ? [nowMs] : args));
        }
        static now() { return nowMs; }
      }
      Object.defineProperty(globalThis, "Date", { configurable: true, writable: true, value: FixedDate });
    }

    const applyMotionStyle = () => {
      if (!document.head) return;
      const style = document.createElement("style");
      style.textContent = motionCss;
      document.head.appendChild(style);
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", applyMotionStyle, { once: true });
    } else {
      applyMotionStyle();
    }
  }, fixedNowMs, DISABLE_MOTION);
}

export async function captureReadyVisualPage(page, label, timeoutMs = 30_000) {
  await page.waitForFunction(() => {
    const main = document.querySelector("main");
    const rect = main?.getBoundingClientRect();
    const images = [...document.images].filter((image) => {
      const bounds = image.getBoundingClientRect();
      return bounds.width > 0 && bounds.height > 0;
    });
    return document.readyState === "complete" &&
      document.fonts.status === "loaded" &&
      Boolean(main && rect && rect.width > 0 && rect.height > 0) &&
      Boolean(document.body?.innerText.trim()) &&
      images.every((image) => image.complete && image.naturalWidth > 0);
  }, { timeout: timeoutMs });

  const metadata = await page.evaluate(async () => {
    await document.fonts.ready;
    return {
      fonts: [...document.fonts].map((font) => ({
        family: font.family,
        weight: font.weight,
        style: font.style,
        status: font.status,
      })),
      locale: navigator.language,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      readiness: {
        documentReady: document.readyState === "complete",
        fontsReady: document.fonts.status === "loaded",
        visibleMain: (() => {
          const rect = document.querySelector("main")?.getBoundingClientRect();
          return Boolean(rect && rect.width > 0 && rect.height > 0);
        })(),
        visibleImagesReady: [...document.images].filter((image) => {
          const bounds = image.getBoundingClientRect();
          return bounds.width > 0 && bounds.height > 0;
        }).every((image) => image.complete && image.naturalWidth > 0),
      },
    };
  });

  let previous = null;
  for (let sample = 1; sample <= 8; sample += 1) {
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const buffer = await page.screenshot({ type: "png" });
    const current = PNG.sync.read(buffer);
    if (previous) {
      if (current.width !== previous.width || current.height !== previous.height) {
        throw new Error(label + " changed screenshot dimensions while rendering.");
      }
      const diff = new PNG({ width: current.width, height: current.height });
      const changed = pixelmatch(previous.data, current.data, diff.data, current.width, current.height, {
        threshold: 0,
        includeAA: true,
      });
      if (changed === 0) {
        return {
          buffer,
          fonts: metadata.fonts,
          locale: metadata.locale,
          timezone: metadata.timezone,
          readiness: { ...metadata.readiness, stableSamples: 2, sampleCount: sample },
        };
      }
    }
    previous = current;
  }
  throw new Error(label + " rendered pixels did not stabilize after 8 samples.");
}
