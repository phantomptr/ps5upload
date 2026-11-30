import { useEffect, useRef } from "react";

import { PS_LONG_PRESS_MS } from "../../lib/psButton";
import { rpInput } from "../../state/rpInput";

/** Hold the page's PS button down (true) or let it go, and send the pad at once. */
export function setPagePs(down: boolean, send: () => void): void {
  if (rpInput.ps === down) return;
  rpInput.ps = down;
  send();
}

/** Press PS for `ms` (a tap, or PS_LONG_PRESS_MS for a long press), then let it go. */
export function pressPagePs(send: () => void, ms: number = PS_LONG_PRESS_MS): () => void {
  setPagePs(true, send);
  const t = setTimeout(() => setPagePs(false, send), ms);
  return () => {
    clearTimeout(t);
    setPagePs(false, send);
  };
}

/** The page's PS button: down while a finger, the mouse or Enter / Space holds it, so a tap is a
 *  short press (the control center) and holding it is a long one (the home screen). Its presses are
 *  the console's only: never a click on the picture, never the game's ✕ from Enter. */
export function PsButton({
  send,
  label,
  className,
  testId,
  children,
}: {
  /** Send the pad now (the stream's or the friend's session's sendPad). */
  send: () => void;
  /** Its name and what it does (title and screen reader). */
  label: string;
  className: string;
  testId: string;
  children: React.ReactNode;
}) {
  const held = useRef(false);
  const sendRef = useRef(send);
  useEffect(() => {
    sendRef.current = send;
  }, [send]);
  const press = (down: boolean) => {
    if (held.current === down) return;
    held.current = down;
    setPagePs(down, () => sendRef.current());
  };
  // Gone while held (the bar hid, the stream stopped): let go.
  useEffect(
    () => () => {
      if (!held.current) return;
      held.current = false;
      setPagePs(false, () => sendRef.current());
    },
    [],
  );
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      data-testid={testId}
      className={`touch-none select-none ${className}`}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        try {
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        } catch {
          // Without capture it still sees its own pointerup.
        }
        press(true);
      }}
      onPointerUp={(e) => {
        e.stopPropagation();
        press(false);
      }}
      onPointerCancel={() => press(false)}
      onLostPointerCapture={() => press(false)}
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) press(true);
      }}
      onKeyUp={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        e.stopPropagation();
        press(false);
      }}
      onBlur={() => press(false)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      {children}
    </button>
  );
}
