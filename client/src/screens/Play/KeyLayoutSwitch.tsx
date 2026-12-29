// Another key layout with one tap, on the touchpad itself (#1199): a button beside the ones already
// there, once the person has two of their own to switch between.

import { useState } from "react";
import { Check, LayoutGrid } from "lucide-react";

import { READY_MADE } from "../../lib/keyLayouts";
import { useBackDismiss } from "../../lib/systemBack";
import { findLayout, useKeyLayouts } from "../../state/keyLayouts";
import { useTr } from "../../state/lang";
import { layoutName } from "./KeyLayoutPanel";

interface Place {
  /** The side of the screen it is on, and how far in past the buttons already there. */
  side: "left" | "right";
  past: string;
}

/** `on`: the keys can be pressed now. Goes beside the touchpad, not in it: a finger on the button or
 *  on the list must never reach the PS5. */
export function KeyLayoutSwitch({ on, ...place }: Place & { on: boolean }) {
  const several = useKeyLayouts((s) => s.mine.length > 1);
  return on && several ? <Switch {...place} /> : null;
}

const quiet = (e: React.SyntheticEvent) => e.stopPropagation();

/** A tap, also by a second finger while another holds a key: a browser makes no click of that one. */
const tap = (act: () => void) => ({
  onClick: act,
  onPointerUp: (e: React.PointerEvent) => {
    if (!e.isPrimary) act();
  },
});

function Switch({ side, past }: Place) {
  const tr = useTr();
  const { mine, chosen, choose } = useKeyLayouts();
  const [open, setOpen] = useState(false);
  useBackDismiss(open, () => setOpen(false));
  const edge = `max(12px, env(safe-area-inset-${side}))`;
  const bottom = "max(12px, env(safe-area-inset-bottom))";
  const now = findLayout(mine, chosen)?.id ?? "";
  const title = tr("kl_title", undefined, "Keys on the touchpad");
  const items = [
    ...[...mine, ...READY_MADE].map((l) => ({ id: l.id, name: layoutName(tr, l) })),
    { id: "", name: tr("kl_none", undefined, "None") },
  ];
  return (
    <div
      // The stream's own taps are not for these, and the phone's keyboard, if open, stays open.
      onPointerDown={quiet}
      onClick={quiet}
      onDoubleClick={quiet}
      onMouseDown={(e) => e.preventDefault()}
      onContextMenu={(e) => {
        e.preventDefault();
        quiet(e);
      }}
    >
      <button
        type="button"
        aria-label={title}
        title={title}
        aria-haspopup="menu"
        aria-expanded={open}
        {...tap(() => setOpen(true))}
        className="absolute z-10 flex h-11 w-11 items-center justify-center rounded-full border border-white/25 bg-black/45 text-white"
        style={{ [side]: `calc(${edge} + ${past})`, bottom }}
        data-testid="key-layout-switch"
      >
        <LayoutGrid size={18} aria-hidden />
      </button>
      {open && (
        <div className="absolute inset-0 z-40 touch-none">
          {/* A tap beside the list closes it, and does nothing else. */}
          <button type="button" tabIndex={-1} aria-label={tr("close", undefined, "Close")} className="absolute inset-0 h-full w-full cursor-default" {...tap(() => setOpen(false))} />
          <div
            role="menu"
            aria-label={title}
            className="absolute w-56 max-w-[calc(100%-1.5rem)] overflow-y-auto overscroll-contain rounded-2xl border border-white/20 bg-neutral-900 p-1 text-sm text-white"
            style={{ touchAction: "pan-y", [side]: edge, bottom: `calc(${bottom} + 3.5rem)`, maxHeight: `calc(100% - ${bottom} - 4rem - env(safe-area-inset-top))` }}
            data-testid="key-layout-list"
          >
            {items.map((l) => (
              <button
                key={l.id}
                type="button"
                role="menuitemradio"
                aria-checked={l.id === now}
                // What is held is let go as the keys change (KeyLayer).
                {...tap(() => {
                  choose(l.id);
                  setOpen(false);
                })}
                className={`flex min-h-11 w-full items-center gap-2 rounded-xl px-3 text-start ${l.id === now ? "bg-white/15" : ""}`}
              >
                <span className="flex min-w-0 flex-1">
                  <span dir="auto" className="truncate">
                    {l.name}
                  </span>
                </span>
                {l.id === now && <Check size={16} className="shrink-0" aria-hidden />}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
