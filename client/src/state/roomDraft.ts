// Play Rooms: what the host changed on "Create a Play Room" before the room exists. The form
// starts from what the engine keeps (`room_saved` of GET /api/join: the last room's settings),
// and only the changes are here. Sent once with the open (POST /api/join/open `room`), then the
// engine keeps them (play_together.json `room`). The password is never kept here past the open,
// and never saved.

import { create } from "zustand";

import type { RoomBody } from "../lib/room/room";

/** A draft: a room body, and "Remove password" (a kept password goes when the room opens). */
export type RoomDraft = RoomBody & { password_remove?: boolean };

interface RoomDraftState {
  /** The console (its address) the form is for; "" before one is picked. */
  host: string;
  /** The shown console's draft: only what the host changed (the engine fills the rest from its
   *  saved room). */
  draft: RoomDraft;
  /** Each console's own draft: what was typed for one PS5 never opens another's room. */
  drafts: Record<string, RoomDraft>;
  /** The form now shows this console: `draft` is its own. */
  use: (host: string) => void;
  set: (patch: RoomDraft) => void;
  /** The draft for the open, once; cleared after. */
  take: () => RoomDraft | null;
  /** Forgets a console's draft (the shown one when none is named). */
  clear: (host?: string) => void;
}

export const useRoomDraft = create<RoomDraftState>((set, get) => ({
  host: "",
  draft: {},
  drafts: {},
  use: (host) => set((s) => (s.host === host ? s : { host, draft: s.drafts[host] ?? {} })),
  set: (patch) =>
    set((s) => {
      const draft = { ...s.draft, ...patch };
      return { draft, drafts: { ...s.drafts, [s.host]: draft } };
    }),
  take: () => {
    const d = get().draft;
    get().clear();
    return Object.keys(d).length ? d : null;
  },
  clear: (host) =>
    set((s) => {
      const key = host ?? s.host;
      const drafts = { ...s.drafts };
      delete drafts[key];
      return key === s.host ? { draft: {}, drafts } : { drafts };
    }),
}));

/** The first time a room goes Public on this device, one confirm (design 5.1); never again. */
const PUBLIC_OK = "ps5upload.rooms.public_ok";
export function publicConfirmed(): boolean {
  try {
    return localStorage.getItem(PUBLIC_OK) === "1";
  } catch {
    return false;
  }
}
export function confirmPublic(): void {
  try {
    localStorage.setItem(PUBLIC_OK, "1");
  } catch {
    // Asked again next time: harmless.
  }
}
