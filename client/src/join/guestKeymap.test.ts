import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_KEYMAP, PadButton, rebind } from "../lib/remotePlayStream";
import { DEFAULT_PTT_KEY } from "../lib/room/voice";
import { installWindowStub } from "../test-utils/storage";
import { GUEST_KEYMAP, guestKeyAllowed, guestKeymap, readGuestKeymap, setGuestKeymap } from "./guestKeymap";
import { devicePad, guestHeld, isPadKey } from "./session";

const KEY = "ps5upload.join_keymap.v1";
const body = { tagName: "BODY" } as unknown as EventTarget;
const press = (code: string) => ({ code, target: body, ctrlKey: false, metaKey: false, altKey: false });

afterEach(() => {
  guestHeld.clear();
  vi.unstubAllGlobals();
});

describe("a guest's own keys", () => {
  it("defaults to Remote Play's keys without Escape and the push-to-talk key", () => {
    installWindowStub();
    expect(DEFAULT_PTT_KEY).toBe("Backquote");
    expect(GUEST_KEYMAP.Escape).toBeUndefined();
    expect(GUEST_KEYMAP.Backquote).toBeUndefined();
    expect(GUEST_KEYMAP.KeyW).toEqual(DEFAULT_KEYMAP.KeyW);
    expect(guestKeymap()).toBe(GUEST_KEYMAP);
  });

  it("loads a remap saved on this device", () => {
    const saved = rebind(GUEST_KEYMAP, { button: PadButton.CROSS }, "KeyX");
    installWindowStub({ [KEY]: JSON.stringify(saved) });
    const k = guestKeymap();
    expect(k.KeyX).toEqual({ button: PadButton.CROSS });
    expect(k.Enter).toBeUndefined();
    expect(k.Space).toBeUndefined();
  });

  it("never takes Escape, the push-to-talk key or a modifier, even from a saved map", () => {
    for (const code of ["Escape", DEFAULT_PTT_KEY, "ControlLeft", "MetaRight", "AltLeft"]) expect(guestKeyAllowed({ code })).toBe(false);
    expect(guestKeyAllowed({ code: "KeyX", ctrlKey: true })).toBe(false);
    expect(guestKeyAllowed({ code: "KeyX", altKey: true })).toBe(false);
    expect(guestKeyAllowed({ code: "KeyX", metaKey: true })).toBe(false);
    expect(guestKeyAllowed({ code: "KeyX" })).toBe(true);
    const tampered = {
      Escape: { button: PadButton.CIRCLE },
      Backquote: { button: PadButton.SHARE },
      ControlLeft: { button: PadButton.L1 },
      KeyX: { button: PadButton.CROSS },
      KeyY: { button: 1 << 30 },
    };
    expect(readGuestKeymap(JSON.stringify(tampered))).toEqual({ KeyX: { button: PadButton.CROSS } });
    installWindowStub();
    setGuestKeymap(tampered);
    expect(Object.keys(guestKeymap())).toEqual(["KeyX"]);
  });

  it("falls back to the defaults on a broken or empty save", () => {
    expect(readGuestKeymap("{nope")).toBe(GUEST_KEYMAP);
    expect(readGuestKeymap("{}")).toBe(GUEST_KEYMAP);
    expect(readGuestKeymap("[1]")).toBe(GUEST_KEYMAP);
    expect(readGuestKeymap(JSON.stringify({ Escape: { button: PadButton.CIRCLE } }))).toBe(GUEST_KEYMAP);
  });

  it("Reset to defaults forgets the remap", () => {
    const storage = installWindowStub();
    setGuestKeymap(rebind(GUEST_KEYMAP, { button: PadButton.CROSS }, "KeyX"));
    expect(storage.getItem(KEY)).not.toBeNull();
    expect(setGuestKeymap(null)).toBe(GUEST_KEYMAP);
    expect(storage.getItem(KEY)).toBeNull();
  });

  it("the session plays the remapped keys, not the old ones", () => {
    installWindowStub();
    vi.stubGlobal("navigator", { getGamepads: () => [] });
    setGuestKeymap(rebind(GUEST_KEYMAP, { button: PadButton.CROSS }, "KeyX"));
    expect(isPadKey(press("KeyX"))).toBe(true);
    expect(isPadKey(press("Enter"))).toBe(false);
    expect(isPadKey(press("Escape"))).toBe(false);
    expect(isPadKey(press(DEFAULT_PTT_KEY))).toBe(false);
    guestHeld.add("KeyX");
    expect(devicePad().buttons & PadButton.CROSS).toBeTruthy();
    guestHeld.clear();
    guestHeld.add("Enter");
    expect(devicePad().buttons).toBe(0);
  });
});
