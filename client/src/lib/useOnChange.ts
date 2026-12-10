import { useEffect, useRef } from "react";

/**
 * Runs `fn` when `value` changes while the component lives: not on the first render, and not
 * when a hidden screen is shown again.
 *
 * A screen behind another one (or behind another console) stays mounted in a hidden <Activity>,
 * which runs every effect again when it comes back. An effect that resets what belonged to the
 * last console or folder therefore also ran on a return to the same one, and threw away what was
 * typed or picked there.
 */
export function useOnChange<T>(value: T, fn: () => void): void {
  const last = useRef(value);
  useEffect(() => {
    if (Object.is(last.current, value)) return;
    last.current = value;
    fn();
  });
}
