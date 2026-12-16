// Clips being converted to MP4 now, by their download key: kept here so a row still shows it after
// leaving the screen and coming back. And whether the person wants MP4 (kept on this device).

import { create } from "zustand";

import { convertToMp4 } from "../api/videoMp4";

const WANT_KEY = "ps5upload.videos.mp4";

function readWant(): boolean {
  try {
    return window.localStorage.getItem(WANT_KEY) === "1";
  } catch {
    return false;
  }
}

interface VideoMp4State {
  want: boolean;
  setWant: (on: boolean) => void;
  /** Percent done, or null while it is not known. */
  byKey: Record<string, number | null>;
  convert: (key: string, path: string) => Promise<string>;
}

export const useVideoMp4 = create<VideoMp4State>((set) => ({
  want: readWant(),
  setWant(on) {
    try {
      if (on) window.localStorage.setItem(WANT_KEY, "1");
      else window.localStorage.removeItem(WANT_KEY);
    } catch {
      // Kept for this session only.
    }
    set({ want: on });
  },
  byKey: {},
  async convert(key, path) {
    const at = (percent: number | null) => set((s) => ({ byKey: { ...s.byKey, [key]: percent } }));
    at(null);
    try {
      return await convertToMp4(path, at);
    } finally {
      set((s) => {
        const byKey = { ...s.byKey };
        delete byKey[key];
        return { byKey };
      });
    }
  },
}));
