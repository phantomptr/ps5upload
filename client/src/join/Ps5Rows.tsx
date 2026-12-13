// The PS5s a remembered device can play, each with its own Play: the same rows on /play and /me.
// Nothing here says one is on or reachable: this device hasn't asked.

import { Play } from "lucide-react";

import { useTr } from "../state/lang";
import { lastConsole, type SelfDevice } from "./selfCode";

const RING = "focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-white";
const BUTTON = `inline-flex h-[52px] min-w-[7rem] shrink-0 items-center justify-center gap-2 rounded-xl px-5 text-[17px] font-semibold ${RING}`;

export function Ps5Rows({
  dev,
  retry = false,
  focusFirst = false,
  href,
  onPlay,
}: {
  dev: SelfDevice;
  /** The last one didn't start: its button says Try again. */
  retry?: boolean;
  focusFirst?: boolean;
  /** Where Play goes (another page), or what it does here. `null`: the last one played. */
  href?: (id: string | null) => string;
  onPlay?: (id: string | null) => void;
}) {
  const tr = useTr();
  const now = lastConsole(dev);
  // The one played last comes first, whatever order the list at home has.
  const rows = dev.consoles?.length
    ? [...dev.consoles].sort((a, b) => Number(b.id === now?.id) - Number(a.id === now?.id))
    : [{ id: "", name: dev.host || "PS5", now: true }];
  return (
    <ul className="space-y-2" data-testid="ps5-rows">
      {rows.map((c) => {
        const main = c.id === (now?.id ?? "");
        const label = retry && main ? tr("me_retry", undefined, "Try again") : tr("play_title", undefined, "Play");
        const look = `${BUTTON} ${main ? "bg-white text-black" : "border border-white/25 text-white hover:bg-white/10"}`;
        const inside = (
          <>
            <Play size={16} fill="currentColor" aria-hidden />
            {label}
          </>
        );
        return (
          <li key={c.id || "last"} className="flex min-w-0 items-center gap-3 rounded-xl bg-white/[0.07] px-4 py-3" data-testid="me-ps5">
            <span className="min-w-0 flex-1">
              <span className="block text-[17px] font-medium [overflow-wrap:anywhere]">{c.name}</span>
              {main && (
                <span className="block text-[13px] text-white/65">
                  {rows.length > 1 ? tr("me_last", undefined, "Played last") : tr("me_remembered", undefined, "Remembered")}
                </span>
              )}
            </span>
            {href ? (
              <a href={href(c.id || null)} className={look} aria-label={`${label} · ${c.name}`} data-testid="me-play">
                {inside}
              </a>
            ) : (
              <button type="button" className={look} autoFocus={focusFirst && main} onClick={() => onPlay?.(c.id || null)} aria-label={`${label} · ${c.name}`} data-testid="me-play">
                {inside}
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
