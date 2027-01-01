import { beforeEach, describe, expect, it, vi } from "vitest";

const raw = vi.fn();
const logged = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => raw(...a) }));
vi.mock("./invokeLogged", () => ({ invoke: (...a: unknown[]) => logged(...a) }));

const { DualSenseEffects, HAPTICS_SILENCE_MS, HapticsRumble, PadLight, PadRumble, dualSenseHinted, findDualSenseAtStart, nativePadStats } = await import("./dualSense");

/** A 10 ms haptics frame (30 stereo samples) at one level on both sides. */
function frame(l: number, r = l): Uint8Array {
  const b = new Uint8Array(120);
  const v = new DataView(b.buffer);
  for (let i = 0; i < 30; i++) {
    v.setInt16(i * 4, l, true);
    v.setInt16(i * 4 + 2, r, true);
  }
  return b;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  raw.mockReset();
  logged.mockReset();
  logged.mockResolvedValue(undefined);
});

describe("HapticsRumble", () => {
  it("averages three frames into one rumble level, the louder side", () => {
    const h = new HapticsRumble();
    // |±8192| × 2 = 16384 per frame on the right, quiet left: level 16384 >> 8 = 64.
    expect(h.push(frame(0, 8192))).toBeNull();
    expect(h.push(frame(0, -8192))).toBeNull();
    expect(h.push(frame(0, 8192))).toBe(64);
  });

  it("ignores near-silence, lifts faint haptics to a level a pad feels, and stops once", () => {
    const h = new HapticsRumble();
    for (let i = 0; i < 3; i++) expect(h.push(frame(40))).toBeNull(); // 80 < 100: nothing
    h.push(frame(100));
    h.push(frame(100));
    expect(h.push(frame(100))).toBe(2); // 200 → floor 512 → 2
    h.push(frame(0));
    h.push(frame(0));
    expect(h.push(frame(0))).toBe(0); // stop
    h.push(frame(0));
    h.push(frame(0));
    expect(h.push(frame(0))).toBeNull(); // already stopped
  });
});

describe("DualSenseEffects", () => {
  it("plays haptics on the pad over USB, and rumbles once the pad cannot", async () => {
    const rumble = vi.fn();
    raw.mockResolvedValue(true);
    const fx = new DualSenseEffects({ connected: true, usb: true, haptics: true }, rumble);
    expect(logged).toHaveBeenCalledWith("pad_haptics_set", { on: true });
    fx.haptics(frame(1000));
    await flush();
    expect(raw).toHaveBeenCalledWith("pad_haptics_push", { pcm: Array.from(frame(1000)) });
    expect(rumble).not.toHaveBeenCalled();
    // The pad's audio could not be opened: from then on, rumble.
    raw.mockResolvedValue(false);
    fx.haptics(frame(1000));
    await flush();
    for (let i = 0; i < 3; i++) fx.haptics(frame(8192));
    expect(rumble).toHaveBeenCalledWith(64, 64);
  });

  // A Portal's own controller (#1435): its two switches work in the middle of a stream.
  it("goes from fine to plain vibration when its switch goes off, and never plays both", async () => {
    const rumble = vi.fn();
    raw.mockResolvedValue(true);
    let choice: "fine" | "plain" | "none" = "fine";
    const fx = new DualSenseEffects({ connected: true, usb: true, haptics: true }, rumble, () => choice);
    const pushes = () => raw.mock.calls.filter((c) => c[0] === "pad_haptics_push").length;
    fx.haptics(frame(8192));
    await flush();
    expect(pushes()).toBe(1);
    // Vibration off in Settings: neither.
    choice = "none";
    for (let i = 0; i < 6; i++) fx.haptics(frame(8192));
    expect(pushes()).toBe(1);
    expect(rumble).not.toHaveBeenCalled();
    choice = "fine";
    fx.haptics(frame(8192));
    expect(pushes()).toBe(2);
    expect(rumble).not.toHaveBeenCalled();
    // Fine vibration off: its player is closed before the first plain level.
    choice = "plain";
    logged.mockClear();
    for (let i = 0; i < 2; i++) fx.haptics(frame(8192));
    expect(logged).toHaveBeenCalledWith("pad_haptics_set", { on: false });
    expect(rumble).not.toHaveBeenCalled();
    fx.haptics(frame(8192));
    expect(rumble.mock.calls).toEqual([[64, 64]]);
    // And it stays plain until the next start.
    choice = "fine";
    fx.haptics(frame(8192));
    expect(pushes()).toBe(2);
    fx.stop();
  });

  it("rumbles straight away over Bluetooth, and not at all with vibration off on the console", () => {
    const rumble = vi.fn();
    const fx = new DualSenseEffects({ connected: true, usb: false, haptics: false }, rumble);
    expect(logged).not.toHaveBeenCalledWith("pad_haptics_set", { on: true });
    for (let i = 0; i < 3; i++) fx.haptics(frame(8192));
    expect(rumble).toHaveBeenCalledTimes(1);
    expect(raw).not.toHaveBeenCalled();
    fx.intensity(0, 1);
    expect(logged).toHaveBeenCalledWith("pad_dualsense_intensity", { haptics: 0, triggers: 1 });
    // The level that was on stops, and no other starts.
    expect(rumble.mock.calls).toEqual([[64, 64], [0, 0]]);
    for (let i = 0; i < 3; i++) fx.haptics(frame(8192));
    expect(rumble).toHaveBeenCalledTimes(2);
  });

  it("stops vibrating soon after the last haptics frame, which no zero follows (#1435)", () => {
    vi.useFakeTimers();
    const rumble = vi.fn();
    const fx = new DualSenseEffects({ connected: true, usb: true, haptics: false }, rumble);
    // Frames every 10 ms, one of them late: one level after another, no stop between.
    for (let i = 0; i < 9; i++) {
      fx.haptics(frame(8192));
      vi.advanceTimersByTime(i === 4 ? 100 : 10);
    }
    expect(rumble.mock.calls).toEqual([[64, 64], [64, 64], [64, 64]]);
    vi.advanceTimersByTime(HAPTICS_SILENCE_MS);
    expect(rumble).toHaveBeenLastCalledWith(0, 0);
    vi.advanceTimersByTime(5000);
    expect(rumble).toHaveBeenCalledTimes(4);
    // Half a level left over from before the silence is not part of the next effect.
    fx.haptics(frame(8192));
    vi.advanceTimersByTime(1000);
    for (let i = 0; i < 2; i++) fx.haptics(frame(8192));
    expect(rumble).toHaveBeenCalledTimes(4);
    fx.haptics(frame(8192));
    expect(rumble).toHaveBeenCalledTimes(5);
    // Vibration switched off on the console mid-effect.
    fx.intensity(0, 1);
    expect(rumble).toHaveBeenLastCalledWith(0, 0);
    vi.useRealTimers();
  });

  it("hands the triggers to the app and lets them go at the end", () => {
    const fx = new DualSenseEffects({ connected: true, usb: false, haptics: false }, vi.fn());
    const left = [0x21, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const right = [0x05, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    fx.triggers(left, right);
    expect(logged).toHaveBeenCalledWith("pad_dualsense_triggers", { left, right });
    fx.stop();
    expect(logged).toHaveBeenCalledWith("pad_dualsense_reset");
    expect(logged).toHaveBeenCalledWith("pad_haptics_set", { on: false });
  });

  // #1009: the console's rumble is written to the pad by the app; the answer says whether it took it.
  it("hands the rumble to the app as two motor levels, and says whether a pad took it", async () => {
    const fx = new DualSenseEffects({ connected: true, usb: true, haptics: false }, vi.fn());
    raw.mockResolvedValue(true);
    await expect(fx.rumble(200, 64)).resolves.toBe(true);
    expect(raw).toHaveBeenCalledWith("pad_dualsense_rumble", { strong: 200, weak: 64 });
    // Out-of-range levels are clamped to a byte.
    await fx.rumble(300.4, -5);
    expect(raw).toHaveBeenLastCalledWith("pad_dualsense_rumble", { strong: 255, weak: 0 });
    raw.mockResolvedValue(false);
    await expect(fx.rumble(10, 10)).resolves.toBe(false);
    raw.mockRejectedValue(new Error("no such command"));
    await expect(fx.rumble(10, 10)).resolves.toBe(false);
    // Many a second: not written to the app's log.
    expect(logged).not.toHaveBeenCalledWith("pad_dualsense_rumble", expect.anything());
    fx.stop();
  });

  // A game can hold one level for many seconds; the app stops a level nothing renewed for 5 s.
  it("renews a held level every second until it changes to off or the stream stops", async () => {
    vi.useFakeTimers();
    try {
      const fx = new DualSenseEffects({ connected: true, usb: true, haptics: false }, vi.fn());
      raw.mockReset();
      raw.mockResolvedValue(true);
      await fx.rumble(120, 40);
      expect(raw).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(raw).toHaveBeenCalledTimes(11);
      expect(raw).toHaveBeenLastCalledWith("pad_dualsense_rumble", { strong: 120, weak: 40 });
      await fx.rumble(0, 0);
      const after = raw.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(raw.mock.calls.length).toBe(after);
      await fx.rumble(50, 50);
      fx.stop();
      const stopped = raw.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(raw.mock.calls.length).toBe(stopped);
    } finally {
      vi.useRealTimers();
    }
  });
});

// #1009: a stream started before the DualSense was there has no DualSense mode, and its rumble
// still goes to the pad once the app opens it.
describe("PadRumble", () => {
  it("takes no answer as final: refused while no pad is open, taken once one is, refused again when it goes", async () => {
    const pad = new PadRumble();
    raw.mockResolvedValue(false);
    await expect(pad.rumble(200, 0)).resolves.toBe(false);
    raw.mockResolvedValue(true);
    await expect(pad.rumble(150, 30)).resolves.toBe(true);
    expect(raw).toHaveBeenLastCalledWith("pad_dualsense_rumble", { strong: 150, weak: 30 });
    raw.mockResolvedValue(false);
    await expect(pad.rumble(100, 0)).resolves.toBe(false);
    raw.mockRejectedValue(new Error("no such command"));
    await expect(pad.rumble(10, 10)).resolves.toBe(false);
    pad.stop();
  });

  it("renews a held level, so a pad opened while it is held gets it, and stops at the end", async () => {
    vi.useFakeTimers();
    try {
      const pad = new PadRumble();
      raw.mockResolvedValue(false);
      await expect(pad.rumble(120, 40)).resolves.toBe(false);
      // The pad is opened while the game holds the level: the next renewal reaches it.
      raw.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(raw).toHaveBeenCalledTimes(2);
      expect(raw).toHaveBeenLastCalledWith("pad_dualsense_rumble", { strong: 120, weak: 40 });
      pad.stop();
      expect(logged).toHaveBeenCalledWith("pad_dualsense_reset");
      // Not the DualSense-mode end: the pad's audio is not touched.
      expect(logged).not.toHaveBeenCalledWith("pad_haptics_set", expect.anything());
      const stopped = raw.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(raw.mock.calls.length).toBe(stopped);
    } finally {
      vi.useRealTimers();
    }
  });
});

// #1013: the console sends its light-bar colour many times a second; the app is handed changes.
describe("PadLight", () => {
  it("hands the app only a change, the same colour again once a second, and clamps", () => {
    let t = 0;
    const light = new PadLight(() => t);
    raw.mockResolvedValue(true);
    expect(light.light([0, 0, 64])).toBe(true);
    for (let i = 0; i < 100; i++) {
      t += 5;
      expect(light.light([0, 0, 64])).toBe(false);
    }
    expect(raw).toHaveBeenCalledTimes(1);
    expect(raw).toHaveBeenLastCalledWith("pad_dualsense_light", { r: 0, g: 0, b: 64 });
    t = 1000;
    expect(light.light([0, 0, 64])).toBe(true);
    expect(light.light([300, -4, 12.6])).toBe(true);
    expect(raw).toHaveBeenLastCalledWith("pad_dualsense_light", { r: 255, g: 0, b: 13 });
    expect(raw).toHaveBeenCalledTimes(3);
  });

  it("leaves the pad's own light alone until the console names a colour (#1009)", () => {
    const light = new PadLight(() => 0);
    raw.mockResolvedValue(true);
    expect(light.light([0, 0, 0])).toBe(false);
    expect(light.light([0, 0, 0])).toBe(false);
    expect(raw).not.toHaveBeenCalled();
    expect(light.light([255, 0, 0])).toBe(true);
    // A game turning the light off after a colour is passed on.
    expect(light.light([0, 0, 0])).toBe(true);
    expect(raw).toHaveBeenLastCalledWith("pad_dualsense_light", { r: 0, g: 0, b: 0 });
  });

  it("does not throw when the app has no such command", async () => {
    raw.mockRejectedValue(new Error("no such command"));
    expect(new PadLight().light([1, 2, 3])).toBe(true);
    await flush();
  });

  it("hands the console's player number over, and again with each colour handed over", () => {
    let t = 0;
    const light = new PadLight(() => t);
    raw.mockResolvedValue(true);
    light.player(1.5);
    light.player(-1);
    expect(raw).not.toHaveBeenCalled();
    light.player(2);
    expect(raw).toHaveBeenLastCalledWith("pad_dualsense_player", { index: 2 });
    light.light([1, 2, 3]);
    expect(raw).toHaveBeenCalledWith("pad_dualsense_light", { r: 1, g: 2, b: 3 });
    expect(raw).toHaveBeenLastCalledWith("pad_dualsense_player", { index: 2 });
    t = 5;
    raw.mockClear();
    light.light([1, 2, 3]);
    expect(raw).not.toHaveBeenCalled();
  });
});

describe("outside the desktop app", () => {
  it("never looks for a DualSense, and has no reader to ask", async () => {
    const got = await findDualSenseAtStart(() => true);
    expect(got.info).toBeNull();
    expect(await nativePadStats()).toBeNull();
    expect(logged).not.toHaveBeenCalled();
    expect(raw).not.toHaveBeenCalled();
  });
});

describe("dualSenseHinted", () => {
  const pad = (id: string, connected = true) => ({ id, connected }) as Gamepad;

  it("knows a DualSense by its name or by Sony's ids for it", () => {
    expect(dualSenseHinted([pad("DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)")])).toBe(true);
    expect(dualSenseHinted([null, pad("Wireless Controller (Vendor: 054c Product: 0df2)")])).toBe(true);
    expect(dualSenseHinted([pad("Sony Interactive Entertainment DualSense Wireless Controller (app)")])).toBe(true);
  });

  it("is not fooled by other controllers, or one that is gone", () => {
    expect(dualSenseHinted([])).toBe(false);
    expect(dualSenseHinted([pad("Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)")])).toBe(false);
    expect(dualSenseHinted([pad("Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 09cc)")])).toBe(false);
    expect(dualSenseHinted([pad("DualSense Wireless Controller", false)])).toBe(false);
  });
});
