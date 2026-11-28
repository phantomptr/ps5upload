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
  /** Only what the host changed (the engine fills the rest from its saved room). */
  draft: RoomDraft;
  set: (patch: RoomDraft) => void;
  /** The draft for the open, once; cleared after. */
  take: () => RoomDraft | null;
  clear: () => void;
}

export const useRoomDraft = create<RoomDraftState>((set, get) => ({
  draft: {},
  set: (patch) => set((s) => ({ draft: { ...s.draft, ...patch } })),
  take: () => {
    const d = get().draft;
    set({ draft: {} });
    return Object.keys(d).length ? d : null;
  },
  clear: () => set({ draft: {} }),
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
