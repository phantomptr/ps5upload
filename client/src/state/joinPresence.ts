// A friend's game this app is in, for the app shell's banner. Apart from state/joinSession, which
// brings the whole player with it.

import { create } from "zustand";

interface JoinPresence {
  /** The friend's name; null when no game is joined. */
  host: string | null;
  /** It is the person's own PS5 at home, not a friend's game. */
  self: boolean;
  leave: (() => void) | null;
  /** The game's own view is on show: the keyboard plays only then. */
  onScreen: boolean;
}

export const useJoinPresence = create<JoinPresence>(() => ({ host: null, self: false, leave: null, onScreen: false }));
