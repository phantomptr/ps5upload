// The Android app's Games and Files as the PS5's own page (#1226): the person's choice, kept on
// this phone. Off unless turned on.

import { create } from "zustand";

import { isAndroid } from "../lib/platform";
import { isTauriEnv } from "../lib/tauriEnv";
import { engineIsOnThisDevice } from "./engine";

const KEY = "ps5upload.ps5Pages";

function read(): boolean {
  try {
    return window.localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

/** Only the Android app with its own engine, which brings the page to it (minionRelay): a browser can open the page itself, and nothing else may frame it. */
export function ps5PagesOffered(): boolean {
  return isAndroid() && isTauriEnv() && engineIsOnThisDevice();
}

export const usePs5Pages = create<{ on: boolean; set: (on: boolean) => void }>((set) => ({
  on: read(),
  set(on) {
    try {
      if (on) window.localStorage.setItem(KEY, "1");
      else window.localStorage.removeItem(KEY);
    } catch {
      // Kept for this session only.
    }
    set({ on });
  },
}));
