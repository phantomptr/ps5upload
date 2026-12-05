import { useEffect, type RefObject } from "react";

/**
 * The room strip (RoomOverlay) sits top right over the guest's game, outside the top bar's flow.
 * It says how wide it is in this CSS variable on the game's box, and the top bar (and the small
 * delay reading in the corner) keep that much clear on their end side, so nothing is drawn over
 * "You are Player 2" whatever the strip holds (#1079).
 */
export const ROOM_STRIP_W = "--room-strip-w";

/** The box that holds the game and the strip: where the variable goes. */
export const ROOM_STRIP_HOST = "[data-room-strip-host]";

/** The gap kept between the bar's last item and the strip, in px. */
const GAP = 6;

/** Keeps ROOM_STRIP_W on the nearest ROOM_STRIP_HOST as wide as `strip` (0 when it goes). */
export function useRoomStripWidth(strip: RefObject<HTMLElement | null>, shown: boolean): void {
  useEffect(() => {
    const el = strip.current;
    const host = el?.closest<HTMLElement>(ROOM_STRIP_HOST);
    if (!el || !host || !shown) return;
    const set = () => {
      const w = el.getBoundingClientRect().width;
      host.style.setProperty(ROOM_STRIP_W, w > 0 ? `${Math.ceil(w) + GAP}px` : "0px");
    };
    set();
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(set) : null;
    ro?.observe(el);
    return () => {
      ro?.disconnect();
      host.style.removeProperty(ROOM_STRIP_W);
    };
  }, [strip, shown]);
}
