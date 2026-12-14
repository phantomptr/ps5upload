import { useEffect, useState, type RefObject } from "react";

/**
 * Where the room's chat and mic go while the on-screen controller is over the game (#1236): at
 * fixed spots on the right edge they covered R1 and ○.
 *
 * - "under": held sideways, the middle of the screen is free under the touchpad strip. `top` is
 *   where, in px from the top of the box the strip is placed in.
 * - "above": held upright, the controller is the lower half, so the top right corner is free.
 * - null: no on-screen controller (the corner, and the big mic button, as ever).
 */
export type RoomPad = { at: "under"; top: number } | { at: "above" } | null;

const GAP = 8;

/** From the touchpad strip, the game's box and the box the room's strip is placed in. */
export function roomPad(
  touchpad: { top: number; bottom: number } | null,
  game: { top: number; height: number } | null,
  box: { top: number } | null,
): RoomPad {
  if (!touchpad || !game || !box || game.height <= 0) return null;
  if ((touchpad.top - game.top) / game.height > 0.25) return { at: "above" };
  return { at: "under", top: Math.max(0, Math.round(touchpad.bottom - box.top + GAP)) };
}

const same = (a: RoomPad, b: RoomPad) => a?.at === b?.at && (a?.at !== "under" || b?.at !== "under" || a.top === b.top);

/** [`roomPad`] for the game `strip` is drawn over, read again as the screen turns or the
 *  controller comes and goes (it is another component's, so it is looked at, not told). */
export function useRoomPad(strip: RefObject<HTMLElement | null>, on: boolean): RoomPad {
  const [pad, setPad] = useState<RoomPad>(null);
  useEffect(() => {
    if (!on) return;
    const look = () => {
      const el = strip.current;
      const game = el?.closest<HTMLElement>("[data-room-strip-host], [data-full]");
      const touchpad = game?.querySelector("[data-touchpad-strip]");
      const next = roomPad(
        touchpad?.getBoundingClientRect() ?? null,
        game?.getBoundingClientRect() ?? null,
        el?.offsetParent?.getBoundingClientRect() ?? null,
      );
      setPad((was) => (same(was, next) ? was : next));
    };
    look();
    const t = setInterval(look, 500);
    window.addEventListener("resize", look);
    return () => {
      clearInterval(t);
      window.removeEventListener("resize", look);
    };
  }, [strip, on]);
  return on ? pad : null;
}
