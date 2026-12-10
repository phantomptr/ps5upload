import { useState, useSyncExternalStore } from "react";

import { Button } from "../../components";
import {
  connectWebHidTouchpad,
  onPadTouchpadLimited,
  padTouchpadLimited,
  webHidTouchpadAvailable,
  webHidTouchpadConnected,
} from "../../lib/padTouchpad";
import { useTr } from "../../state/lang";

/** What this device reads from a controller's touchpad, and what to do when it can't. */
export function PadTouchpadNote() {
  return (
    <>
      <WebHidTouchpad />
      <LimitedTouchpad />
    </>
  );
}

/** The app reads the controller over Bluetooth, where it sends no finger positions. */
function LimitedTouchpad() {
  const tr = useTr();
  const limited = useSyncExternalStore(onPadTouchpadLimited, padTouchpadLimited);
  if (!limited) return null;
  return (
    <p className="text-xs text-[var(--color-warn)]" role="status" data-testid="rp-touchpad-limited">
      {tr(
        "rp_touchpad_bt_limited",
        undefined,
        "Over this Bluetooth connection, your controller doesn't say where your finger is on its touchpad. To swipe, connect it with a USB cable.",
      )}
    </p>
  );
}

/** In a browser with WebHID (Chrome, Edge): let it read a DualSense or DualShock 4 touchpad, which the
 *  Gamepad API never gives. The browser asks which controller first, so this needs a click.
 *  The app reads the touchpad by itself and shows nothing here. */
function WebHidTouchpad() {
  const tr = useTr();
  const [on, setOn] = useState(webHidTouchpadConnected);
  if (!webHidTouchpadAvailable()) return null;
  if (on) {
    return (
      <p className="text-xs text-[var(--color-muted)]" data-testid="rp-hid-touchpad-on">
        {tr("rp_hid_touchpad_on", undefined, "The controller touchpad is read in this browser.")}
      </p>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" onClick={() => void connectWebHidTouchpad().then(setOn)} data-testid="rp-hid-touchpad">
        {tr("rp_hid_touchpad", undefined, "Use the controller touchpad")}
      </Button>
      <span className="text-xs text-[var(--color-muted)]">
        {tr("rp_hid_touchpad_hint", undefined, "The browser asks which controller: pick your DualSense or DualShock 4.")}
      </span>
    </div>
  );
}
