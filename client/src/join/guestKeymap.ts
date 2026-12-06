// A Play Together guest's keyboard (#654): Remote Play's keys, changeable and saved on this device
// (the guest's own, apart from the host's Remote Play keys, which the app's Join a friend view
// shares a device with). Some keys are never the game's: Escape (it leaves full screen and brings
// back the page's buttons), the push-to-talk key, and Ctrl / Alt / Command (a shortcut).

import { DEFAULT_KEYMAP, PAD_ACTIONS, type KeyAction } from "../lib/remotePlayStream";
import { DEFAULT_PTT_KEY } from "../lib/room/voice";
import { safeGetItem, safeRemoveItem, safeSetItem } from "../lib/safeStorage";

const MODIFIER_KEY = /^(Control|Meta|Alt|OS)(Left|Right)?$/;

/** Whether a key may be one of the guest's game keys (a key press: modifier combos are not). */
export function guestKeyAllowed(e: { code: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean }): boolean {
  if (!e.code || e.code === "Escape" || e.code === DEFAULT_PTT_KEY || MODIFIER_KEY.test(e.code)) return false;
  return !(e.ctrlKey || e.metaKey || e.altKey);
}

const only = (keymap: Record<string, KeyAction>): Record<string, KeyAction> =>
  Object.fromEntries(Object.entries(keymap).filter(([code]) => guestKeyAllowed({ code })));

/** The guest's default keys: Remote Play's, without Escape and the push-to-talk key. */
export const GUEST_KEYMAP: Record<string, KeyAction> = only(DEFAULT_KEYMAP);

const ACTIONS = new Set(PAD_ACTIONS.map((a) => JSON.stringify(a.action)));
const KEY = "ps5upload.join_keymap.v1";

/** A saved map read back: only allowed keys doing a known action; nothing usable is the default. */
export function readGuestKeymap(raw: string | null): Record<string, KeyAction> {
  if (!raw) return GUEST_KEYMAP;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return GUEST_KEYMAP;
    const kept = Object.fromEntries(
      Object.entries(v as Record<string, KeyAction>).filter(([code, a]) => guestKeyAllowed({ code }) && ACTIONS.has(JSON.stringify(a))),
    );
    return Object.keys(kept).length ? kept : GUEST_KEYMAP;
  } catch {
    return GUEST_KEYMAP;
  }
}

let cache: { raw: string | null; map: Record<string, KeyAction> } | null = null;

/** The guest's keys on this device now (read every frame: parsed again only when changed). */
export function guestKeymap(): Record<string, KeyAction> {
  const raw = safeGetItem(KEY);
  if (!cache || cache.raw !== raw) cache = { raw, map: readGuestKeymap(raw) };
  return cache.map;
}

/** Keep the guest's keys on this device (null: back to the defaults). */
export function setGuestKeymap(keymap: Record<string, KeyAction> | null): Record<string, KeyAction> {
  const kept = keymap ? only(keymap) : null;
  if (kept && Object.keys(kept).length) safeSetItem(KEY, JSON.stringify(kept));
  else safeRemoveItem(KEY);
  return guestKeymap();
}
