const INTERACTIVE_TARGETS = [
  "input",
  "textarea",
  "select",
  "button",
  "a[href]",
  "summary",
  "[contenteditable]:not([contenteditable='false'])",
  "[role='button']",
  "[role='link']",
  "[role='tab']",
  "[role='menuitem']",
  "[role='checkbox']",
  "[role='switch']",
  "[role='slider']",
  "[role='textbox']",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

/** True when a global shortcut would compete with a native or custom interactive control. */
export function isInteractiveShortcutTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) return true;
  return target.isContentEditable || target.closest(INTERACTIVE_TARGETS) !== null;
}
