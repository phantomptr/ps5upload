/** How long the page may still grow above the place after the jump: cards that load their content. */
const SETTLE_MS = 2500;

/** Brings `el` to the top of its page and keeps it there while what is above it still loads, until
 *  the person scrolls or types. Returns the way to stop. */
export function scrollToAndStay(el: HTMLElement): () => void {
  const go = () => el.scrollIntoView({ block: "start" });
  let frame = 0;
  const again = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(go);
  };
  // Everything before it, on each level up to the page: what moves it when it changes its height.
  const sizes = new ResizeObserver(again);
  for (let at: HTMLElement | null = el; at && at !== document.body; at = at.parentElement)
    for (let before = at.previousElementSibling; before; before = before.previousElementSibling) sizes.observe(before);
  const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
  const stop = () => {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    sizes.disconnect();
    for (const e of events) window.removeEventListener(e, stop, true);
  };
  const timer = setTimeout(stop, SETTLE_MS);
  for (const e of events) window.addEventListener(e, stop, { capture: true, passive: true });
  go();
  return stop;
}
