// The whole phone screen as the controller's touchpad (#1267), for a controller snapped to the
// phone that has no touchpad of its own: in full screen, a finger anywhere on the picture is a
// finger on the DualSense touchpad, and a tap is a press of it. "halves": each half of the screen
// is the whole touchpad, so a thumb on either side can swipe all the way across.

import { useEffect, useRef, useState } from "react";

import { IDLE_PAD, PadButton, touchAt, type PadState, type RemotePlayStream } from "../../lib/remotePlayStream";
import type { RpPrefs } from "../../state/remotePlay";
import { rpInput } from "../../state/rpInput";
import { TOUCHPAD_HOLD_MS, TOUCHPAD_TAP_MS, type TapFinger, tapEnded, tapMove, tapPressed, tapStart } from "./touchpadTap";


/** The touchpad point (fractions 0-1) for a finger at (x, y) on a screen `w` by `h`. */
export function screenTouchPoint(
  mode: Exclude<RpPrefs["screenTouchpad"], "off">,
  x: number,
  y: number,
  w: number,
  h: number,
): [number, number] {
  const fy = h > 0 ? y / h : 0;
  if (w <= 0) return [0, fy];
  if (mode === "whole") return [x / w, fy];
  const half = w / 2;
  return [x < half ? x / half : (x - half) / half, fy];
}

export function ScreenTouchpad({
  stream,
  mode,
}: {
  stream: Pick<RemotePlayStream, "sendPad"> | null;
  mode: Exclude<RpPrefs["screenTouchpad"], "off">;
}) {
  // The finger that is on the touchpad (the pad has one point): the first one down.
  const finger = useRef<{ id: number; tap: TapFinger; touch: [number, number] } | null>(null);
  const [on, setOn] = useState(false);
  // The hold timer (a finger kept still presses) and a tap's short press after the finger lifts.
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTimer = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };

  useEffect(
    () => () => {
      clearTimer();
      rpInput.touchPad = { ...IDLE_PAD };
    },
    [],
  );

  const send = (touch: [number, number] | null, pressed: boolean) => {
    const p: PadState = { ...IDLE_PAD, touch };
    if (pressed) p.buttons |= PadButton.TOUCHPAD;
    rpInput.touchPad = p;
    stream?.sendPad();
    setOn(touch !== null);
  };
  const pointAt = (e: React.PointerEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const [fx, fy] = screenTouchPoint(mode, e.clientX - r.left, e.clientY - r.top, r.width, r.height);
    return touchAt(fx, fy);
  };

  const down = (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (finger.current) return;
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      // The finger still sends its own pointerup and pointercancel.
    }
    clearTimer();
    const touch = pointAt(e);
    const f = { id: e.pointerId, tap: tapStart(e.clientX, e.clientY, e.timeStamp), touch };
    finger.current = f;
    navigator.vibrate?.(8);
    // Touching is not pressing: only a finger that stays still presses (see touchpadTap).
    timer.current = setTimeout(() => {
      if (finger.current !== f) return;
      f.tap = tapMove(f.tap, f.tap.x0, f.tap.y0, f.tap.at + TOUCHPAD_HOLD_MS);
      send(f.touch, tapPressed(f.tap));
    }, TOUCHPAD_HOLD_MS);
    send(touch, false);
  };
  const move = (e: React.PointerEvent) => {
    const f = finger.current;
    if (!f || f.id !== e.pointerId) return;
    e.stopPropagation();
    f.tap = tapMove(f.tap, e.clientX, e.clientY, e.timeStamp);
    f.touch = pointAt(e);
    send(f.touch, tapPressed(f.tap));
  };
  const up = (e: React.PointerEvent) => {
    const f = finger.current;
    if (!f || f.id !== e.pointerId) return;
    e.stopPropagation();
    finger.current = null;
    clearTimer();
    if (tapEnded(f.tap)) {
      // A tap: press briefly where the finger was, then lift.
      send(f.touch, true);
      timer.current = setTimeout(() => {
        timer.current = null;
        if (!finger.current) send(null, false);
      }, TOUCHPAD_TAP_MS);
      return;
    }
    send(null, false);
  };
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();

  return (
    <div
      className="absolute inset-0 z-10 touch-none select-none [-webkit-touch-callout:none]"
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onClick={stop}
      onDoubleClick={stop}
      onContextMenu={(e) => e.preventDefault()}
      data-testid="rp-screen-touchpad"
      data-mode={mode}
    >
      {/* Each half is the whole touchpad: a faint line between them while a finger is down. */}
      {mode === "halves" && on && (
        <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-white/25" aria-hidden />
      )}
    </div>
  );
}
