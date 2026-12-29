/** Whether `el` is shown and in the window now. To follow it as the user scrolls: useOnScreen. */
export function onScreen(el: Element): boolean {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.bottom > 0 && r.top < window.innerHeight;
}
