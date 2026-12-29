import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Check } from "lucide-react";

import { isPlayStationPortal } from "../lib/platform";
import { Modal } from "./Modal";

/** The list a `<select>` opens with, when it is one this can stand in for. */
function selectOf(target: EventTarget | null): HTMLSelectElement | null {
  const el = target instanceof Element ? target.closest("select") : null;
  return el && !el.disabled && !el.multiple && el.size <= 1 ? el : null;
}

/** What the list is called: its label's own words, without the choices of a list inside the label. */
function nameOf(select: HTMLSelectElement): string | undefined {
  const own = select.getAttribute("aria-label");
  if (own) return own;
  const label = select.labels?.[0]?.cloneNode(true) as HTMLElement | undefined;
  label?.querySelectorAll("select").forEach((s) => s.remove());
  return label?.textContent?.trim() || undefined;
}

/** Puts `value` in as a pick in the browser's own list does, so React hears it. */
function pick(select: HTMLSelectElement, value: string) {
  if (!select.isConnected || select.value === value) return;
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
  select.dispatchEvent(new Event("input", { bubbles: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

/**
 * The app's own list for every drop-down on a PlayStation Portal, whose system WebView crashes the
 * app as it opens its own (#1358). Everywhere else this does nothing: the native list is better.
 */
export function SelectSheet() {
  const [select, setSelect] = useState<HTMLSelectElement | null>(null);

  useEffect(() => {
    if (!isPlayStationPortal()) return;
    const open = (e: Event) => {
      const el = selectOf(e.target);
      if (!el) return;
      if (e instanceof KeyboardEvent && !["Enter", " ", "ArrowDown", "ArrowUp"].includes(e.key)) return;
      // This is what keeps the WebView's own list shut.
      e.preventDefault();
      el.focus();
      setSelect(el);
    };
    document.addEventListener("mousedown", open, true);
    document.addEventListener("keydown", open, true);
    return () => {
      document.removeEventListener("mousedown", open, true);
      document.removeEventListener("keydown", open, true);
    };
  }, []);

  if (!select) return null;
  const name = nameOf(select);
  // In full screen only what is inside that element shows.
  return createPortal(
    <Modal open onClose={() => setSelect(null)} title={name} ariaLabel={name} size="sm" variant="sheet" onTop bodyClassName="p-3">
      <ul role="listbox" aria-label={name} className="flex flex-col gap-1">
        {Array.from(select.options)
          .filter((o) => !o.hidden)
          .map((o) => (
            <li key={o.index} role="presentation">
              <button
                type="button"
                role="option"
                aria-selected={o.selected}
                disabled={o.disabled}
                className="flex min-h-11 w-full items-center justify-between gap-3 rounded-[var(--radius-control)] px-3 py-2 text-start text-sm hover:bg-[var(--color-surface-2)] disabled:opacity-50"
                onClick={() => {
                  setSelect(null);
                  pick(select, o.value);
                }}
              >
                <span>{o.label || o.text}</span>
                {o.selected && <Check size={16} aria-hidden />}
              </button>
            </li>
          ))}
      </ul>
    </Modal>,
    document.fullscreenElement ?? document.body,
  );
}
