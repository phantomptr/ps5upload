/** How long after the page opened a field counts as having taken the cursor by itself. */
export const OPENING_MS = 1500;

const TEXT_FIELD = "textarea, input:not([type=checkbox], [type=radio], [type=file])";

/**
 * On a touch screen, no text field keeps the cursor just because the page opened: the keyboard
 * came up with it and covered the lists (#1358, a PlayStation Portal). Nothing in the page asks
 * for that focus, so it is given back when it comes from the device, until the first touch or key
 * and for no longer than the opening. A computer with a mouse is left alone. Returns the undo.
 */
export function keepKeyboardShut(page: HTMLElement): () => void {
  if (!window.matchMedia?.("(pointer: coarse)").matches) return () => {};
  const letGo = (el: Element | null) => {
    if (el instanceof HTMLElement && page.contains(el) && el.matches(TEXT_FIELD)) el.blur();
  };
  const onFocus = (e: FocusEvent) => letGo(e.target as Element | null);
  const stop = () => {
    clearTimeout(timer);
    page.removeEventListener("focusin", onFocus);
    window.removeEventListener("pointerdown", stop, true);
    window.removeEventListener("keydown", stop, true);
  };
  const timer = setTimeout(stop, OPENING_MS);
  page.addEventListener("focusin", onFocus);
  window.addEventListener("pointerdown", stop, true);
  window.addEventListener("keydown", stop, true);
  letGo(document.activeElement);
  return stop;
}
