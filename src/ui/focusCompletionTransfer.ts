import type { FocusCompletionReceipt } from "@/server/focus";

declare global {
  interface Window {
    __ascentFocusCompletion?: FocusCompletionReceipt;
  }
}

/** Transfers one confirmed receipt across client-side navigation only; a reload clears the window-scoped value. */
export function stageFocusCompletion(receipt: FocusCompletionReceipt) {
  window.__ascentFocusCompletion = receipt;
}

/** Consumes the single-use receipt so refreshes and later visits cannot replay the prompt. */
export function takeFocusCompletion(): FocusCompletionReceipt | null {
  const receipt = window.__ascentFocusCompletion ?? null;
  delete window.__ascentFocusCompletion;
  return receipt;
}
