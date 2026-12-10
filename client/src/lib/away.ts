/** Runs `fn` when the page is no longer in front (hidden, the app in the background, focus gone to
 *  another app or window): whatever is held on the PS5 is let go then, as no release will come.
 *  Returns the stop. */
export function onAway(fn: () => void): () => void {
  const vis = () => {
    if (document.visibilityState === "hidden") fn();
  };
  document.addEventListener("visibilitychange", vis);
  window.addEventListener("blur", fn);
  window.addEventListener("pagehide", fn);
  return () => {
    document.removeEventListener("visibilitychange", vis);
    window.removeEventListener("blur", fn);
    window.removeEventListener("pagehide", fn);
  };
}
