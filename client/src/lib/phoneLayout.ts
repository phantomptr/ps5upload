import { useSyncExternalStore } from "react";

/** The phone layout, as the `phone:` variant in index.css has it: narrower than `sm`, or a touch
 *  screen held sideways (about 520 px tall or less). Keep the two the same. */
export const PHONE_LAYOUT_QUERY =
  "not all and (min-width: 40rem), (pointer: coarse) and (max-height: 520px)";

function watch(query: string) {
  return {
    subscribe(onChange: () => void): () => void {
      if (typeof window === "undefined" || !window.matchMedia) return () => {};
      const mq = window.matchMedia(query);
      mq.addEventListener?.("change", onChange);
      return () => mq.removeEventListener?.("change", onChange);
    },
    snapshot: (): boolean => typeof window !== "undefined" && !!window.matchMedia?.(query).matches,
  };
}
const phoneLayout = watch(PHONE_LAYOUT_QUERY);

/** True while the phone layout is on show (the `phone:` variant), live. */
export function usePhoneLayout(): boolean {
  return useSyncExternalStore(phoneLayout.subscribe, phoneLayout.snapshot, () => false);
}

/** True while `query` matches, live (one watcher per query). */
const watchers = new Map<string, ReturnType<typeof watch>>();
export function useMediaQuery(query: string): boolean {
  let w = watchers.get(query);
  if (!w) {
    w = watch(query);
    watchers.set(query, w);
  }
  return useSyncExternalStore(w.subscribe, w.snapshot, () => false);
}
