// What the Play setup checklist can't read from the console (screens/Play/setup): the user's
// tick for the rest-mode settings, whether a picture ever came through, and a pairing the PS5 no
// longer recognised, per console; and whether Home shows its Play card. Kept on this device.

import { create } from "zustand";

import { safeGetItem, safeSetItem } from "../lib/safeStorage";
import { useRemotePlayStore } from "./remotePlay";

const KEY = "ps5upload.play_setup.v1";

interface Marks {
  rest: Record<string, true>;
  played: Record<string, true>;
  /** A pairing the PS5 said it no longer recognises (#1009), per console: a fingerprint of that
   *  pairing's regist key (never the key). A new pairing has another key, so it is not stale. */
  stale: Record<string, string>;
  /** Home's Play card is hidden (Play › Set up shows it again). */
  homeHidden: boolean;
}

function load(): Marks {
  try {
    const v = JSON.parse(safeGetItem(KEY) ?? "{}") as Partial<Marks>;
    const ticks = (o: unknown): Record<string, true> =>
      Object.fromEntries(
        Object.entries(o && typeof o === "object" ? o : {}).filter(([k, x]) => k && x === true),
      ) as Record<string, true>;
    const stale = Object.fromEntries(
      Object.entries(v.stale && typeof v.stale === "object" ? v.stale : {}).filter(
        ([k, x]) => k && typeof x === "string" && x,
      ),
    ) as Record<string, string>;
    return { rest: ticks(v.rest), played: ticks(v.played), stale, homeHidden: v.homeHidden === true };
  } catch {
    return { rest: {}, played: {}, stale: {}, homeHidden: false };
  }
}

/** A short, one-way fingerprint of a regist key (FNV-1a), so the mark never stores the key. */
export function pairingFingerprint(registKey: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < registKey.length; i++) {
    h ^= registKey.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** The console's saved pairing (its regist key) is the one the PS5 said it no longer knows. */
export function pairingStale(
  stale: Record<string, string>,
  host: string,
  registKey: string | null | undefined,
): boolean {
  const h = host.trim();
  return !!h && !!registKey && stale[h] === pairingFingerprint(registKey);
}

interface State extends Marks {
  setRest: (host: string, on: boolean) => void;
  setPlayed: (host: string) => void;
  /** The PS5 no longer recognises this pairing: Set up asks to pair again. Keys are kept. */
  markPairingStale: (host: string, registKey: string) => void;
  /** That pairing works after all (a picture came through with it). */
  clearPairingStale: (host: string, registKey: string) => void;
  setHomeHidden: (hidden: boolean) => void;
}

export const usePlaySetupMarks = create<State>((set, get) => {
  const save = (m: Marks) =>
    safeSetItem(
      KEY,
      JSON.stringify({ rest: m.rest, played: m.played, stale: m.stale, homeHidden: m.homeHidden }),
    );
  return {
    ...load(),
    setRest(host, on) {
      const h = host.trim();
      if (!h) return;
      const rest = { ...get().rest };
      if (on) rest[h] = true;
      else delete rest[h];
      set({ rest });
      save({ ...get(), rest });
    },
    setPlayed(host) {
      const h = host.trim();
      if (!h || get().played[h]) return;
      const played = { ...get().played, [h]: true as const };
      set({ played });
      save({ ...get(), played });
    },
    markPairingStale(host, registKey) {
      const h = host.trim();
      if (!h || !registKey) return;
      const stale = { ...get().stale, [h]: pairingFingerprint(registKey) };
      set({ stale });
      save({ ...get(), stale });
    },
    clearPairingStale(host, registKey) {
      const h = host.trim();
      if (!pairingStale(get().stale, h, registKey)) return;
      const stale = { ...get().stale };
      delete stale[h];
      set({ stale });
      save({ ...get(), stale });
    },
    setHomeHidden(homeHidden) {
      set({ homeHidden });
      save({ ...get(), homeHidden });
    },
  };
});

/** Stream errors that mean the PS5 did not take this app's pairing. */
const PAIR_AGAIN = new Set(["keys", "pairing_unknown"]);

// The first picture from a console ticks its last step. A stream refused for its pairing marks that
// pairing as it happens: Home and Set up then ask to pair again too, not only the stream's own
// message (Set up said "Play is ready" right after "Pair again: Play › Set up › Pair").
useRemotePlayStore.subscribe((s, prev) => {
  if (s.phase === "playing" && prev.phase !== "playing" && s.target?.host) {
    usePlaySetupMarks.getState().setPlayed(s.target.host);
    usePlaySetupMarks.getState().clearPairingStale(s.target.host, s.target.registKey);
  }
  if (s.error && s.error !== prev.error && s.target && PAIR_AGAIN.has(s.error.code)) {
    usePlaySetupMarks.getState().markPairingStale(s.target.host, s.target.registKey);
  }
});
