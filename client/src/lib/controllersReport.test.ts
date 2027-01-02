import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  MAX_PADS,
  collectControllers,
  controllerLines,
  feedbackSummary,
  noteControllers,
  resetControllersSeen,
  watchControllers,
  withoutIdentifiers,
  type ControllerProbes,
} from "./controllersReport";
import { gamepadsOf, installNativePad, resetNativePad } from "./nativePad";
import type { RpClientSession, RpPadFeedback } from "./rpClientSessions";

// #1435, #1358: nobody on the project has a PlayStation Portal, so a bug report has to show how a
// device's controllers appear to the app. These are the page's part of it.

/** A serial number and an address a browser object could carry: never to be found in a report. */
const SERIAL = "SN-PLANTED-0042";
const ADDRESS = "a4:53:85:12:34:56";

function pad(over: Record<string, unknown> = {}): Gamepad {
  return {
    id: "DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)",
    index: 0,
    connected: true,
    mapping: "standard",
    timestamp: 0,
    axes: [0, 0, 0, 0],
    buttons: Array.from({ length: 18 }, () => ({ pressed: false, touched: false, value: 0 })),
    vibrationActuator: { type: "dual-rumble", effects: ["dual-rumble", "trigger-rumble"], playEffect: () => {}, serialNumber: SERIAL },
    hapticActuators: [],
    serialNumber: SERIAL,
    ...over,
  } as unknown as Gamepad;
}

const nav = (pads: Array<Gamepad | null>, extra: Record<string, unknown> = {}) =>
  ({ getGamepads: () => pads, serialNumber: SERIAL, ...extra }) as unknown as Navigator;

/** The probes of a plain browser: no app beside the page. */
const probes = (n: Navigator | undefined, over: Partial<ControllerProbes> = {}): Partial<ControllerProbes> => ({
  nav: n,
  readPads: (x) => [...(x?.getGamepads?.() ?? [])],
  sessions: () => [],
  desktop: async () => null,
  android: async () => null,
  usb: async () => null,
  desktopApp: false,
  now: () => 1_000_000,
  ...over,
});

beforeEach(() => resetControllersSeen());
afterEach(() => {
  resetControllersSeen();
  resetNativePad();
  vi.unstubAllGlobals();
});

describe("collectControllers", () => {
  it("describes a controller with trigger rumble as the Gamepad API shows it", async () => {
    const c = await collectControllers(probes(nav([pad()], { hid: {}, usb: {}, vibrate: () => true })));
    expect(c.seen).toBe("now");
    expect(c.note).toBeNull();
    expect(c.pads).toEqual([
      {
        id: "DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)",
        index: 0,
        connected: true,
        mapping: "standard",
        axes: 4,
        buttons: 18,
        vibration: { type: "dual-rumble", effects: ["dual-rumble", "trigger-rumble"] },
        haptic_actuators: { count: 0, types: [] },
        input_path: "gamepad_api",
        in_use: true,
        now: true,
        last_seen_s: 0,
      },
    ]);
    expect(c.web_view).toMatchObject({ gamepad_api: true, web_hid: true, web_usb: true, web_bluetooth: false, vibration_api: true });
    // A plain browser: no reader beside the Gamepad API, and no app to ask.
    expect(c.app_reader).toBeNull();
    expect(c.desktop_app).toBeNull();
    expect(c.android_app).toBeNull();
  });

  it("lists a controller once though the browser hands out a new object for it on every call", async () => {
    // Chromium's getGamepads() gives snapshots: the app's reading and the page's are two objects.
    const fresh = { getGamepads: () => [pad()] } as unknown as Navigator;
    const c = await collectControllers(probes(fresh));
    expect(c.pads).toHaveLength(1);
    expect(c.pads[0].in_use).toBe(true);
    // Two controllers of the same make are two, each in its own place.
    const two = await collectControllers(probes({ getGamepads: () => [pad(), pad({ index: 1 })] } as unknown as Navigator));
    expect(two.pads.map((p) => [p.index, p.in_use])).toEqual([
      [0, true],
      [1, true],
    ]);
  });

  it("says a controller has no vibration actuator, and no layout", async () => {
    const c = await collectControllers(
      probes(nav([pad({ id: "Generic   USB  Joystick", mapping: "", vibrationActuator: null, hapticActuators: undefined, axes: [0, 0, 0, 0, 0, 0, 0] })])),
    );
    expect(c.pads[0]).toMatchObject({ mapping: "none", axes: 7, vibration: null, haptic_actuators: null });
    expect(controllerLines(c)[0]).toBe(
      'Controllers (listed now): "Generic   USB  Joystick" no standard layout, 7 axes, 18 buttons, no vibration actuator, read through gamepad_api',
    );
  });

  it("says none was seen yet when no button was ever pressed", async () => {
    // What every browser answers until a button is pressed: an empty list, or empty places.
    for (const list of [[], [null, null, null, null]]) {
      const c = await collectControllers(probes(nav(list)));
      expect(c.seen).toBe("none seen yet");
      expect(c.pads).toEqual([]);
      expect(c.note).toContain("after a button is pressed or, on Android, a stick is moved");
      expect(controllerLines(c)[0]).toContain("none seen yet");
    }
    // No Gamepad API at all, and no navigator at all.
    const none = await collectControllers(probes({} as Navigator));
    expect(none.web_view.gamepad_api).toBe(false);
    expect(none.seen).toBe("none seen yet");
    expect((await collectControllers(probes(undefined))).seen).toBe("none seen yet");
  });

  it("keeps a controller seen earlier in this run for a report made after playing", async () => {
    let now = 1_000_000;
    const playing = nav([pad()]);
    await collectControllers(probes(playing, { now: () => now }));
    // Later the browser lists nothing (the pad went to sleep, or the page was reloaded into rest).
    now += 90_000;
    const c = await collectControllers(probes(nav([]), { now: () => now }));
    expect(c.seen).toBe("earlier");
    expect(c.note).toBeNull();
    expect(c.pads).toHaveLength(1);
    expect(c.pads[0]).toMatchObject({ now: false, in_use: false, last_seen_s: 90, buttons: 18 });
    expect(c.pads[0].vibration?.effects).toEqual(["dual-rumble", "trigger-rumble"]);
    expect(controllerLines(c)[0]).toContain("seen earlier, none listed now");
    // Back again: listed once, as now.
    const back = await collectControllers(probes(playing, { now: () => now + 1000 }));
    expect(back.seen).toBe("now");
    expect(back.pads).toHaveLength(1);
    expect(back.pads[0].now).toBe(true);
  });

  it("notes controllers as they connect, with no report being made", async () => {
    const listeners = new Map<string, (e?: unknown) => void>();
    vi.stubGlobal("window", { addEventListener: (t: string, f: (e?: unknown) => void) => listeners.set(t, f), dispatchEvent: () => true });
    vi.stubGlobal("navigator", nav([pad()]));
    watchControllers();
    watchControllers();
    expect([...listeners.keys()].sort()).toEqual(["gamepadconnected", "gamepaddisconnected"]);
    listeners.get("gamepadconnected")?.({ gamepad: pad() });
    vi.stubGlobal("navigator", nav([]));
    listeners.get("gamepaddisconnected")?.({ gamepad: pad() });
    const c = await collectControllers(probes(nav([])));
    expect(c.seen).toBe("earlier");
    expect(c.pads[0].id).toContain("DualSense");
  });

  it("counts from when a controller went away, not from when it came", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const listeners = new Map<string, (e?: unknown) => void>();
      vi.stubGlobal("window", { addEventListener: (t: string, f: (e?: unknown) => void) => listeners.set(t, f), dispatchEvent: () => true });
      vi.stubGlobal("navigator", nav([pad()]));
      watchControllers();
      listeners.get("gamepadconnected")?.({ gamepad: pad() });
      vi.setSystemTime(1_600_000);
      vi.stubGlobal("navigator", nav([]));
      listeners.get("gamepaddisconnected")?.({ gamepad: pad() });
      const c = await collectControllers(probes(nav([]), { now: () => 1_605_000 }));
      expect(c.pads[0]).toMatchObject({ now: false, last_seen_s: 5 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("never throws when the Gamepad API does, and says what it said", async () => {
    const broken = {
      getGamepads: () => {
        throw new Error("SecurityError: gamepad access is not allowed here");
      },
      get hid(): unknown {
        throw new Error("no");
      },
    } as unknown as Navigator;
    const c = await collectControllers(
      probes(broken, {
        readPads: gamepadsOf,
        sessions: () => {
          throw new Error("no sessions");
        },
        desktop: async () => {
          throw new Error("no app");
        },
        android: async () => {
          throw new Error("no bridge");
        },
      }),
    );
    expect(c.gamepad_api_error).toContain("gamepad access is not allowed");
    expect(c.pads).toEqual([]);
    expect(c.ps5_feedback).toEqual([]);
    expect(c.desktop_app).toBeNull();
    expect(c.android_app).toBeNull();
    expect(noteControllers).not.toThrow();
  });

  it("the app's own reading failing leaves the browser's list", async () => {
    const c = await collectControllers(
      probes(nav([pad()]), {
        readPads: () => {
          throw new Error("the app's reader broke");
        },
      }),
    );
    expect(c.gamepad_api_error).toBeNull();
    expect(c.pads).toHaveLength(1);
    expect(c.pads[0]).toMatchObject({ input_path: "gamepad_api", in_use: true });
  });

  it("a controller whose own fields throw is still listed, with the error", async () => {
    const odd = {
      id: "Odd Pad",
      index: 2,
      connected: true,
      mapping: "standard",
      get axes(): number[] {
        throw new Error("detached");
      },
      buttons: [],
    } as unknown as Gamepad;
    const c = await collectControllers(probes(nav([odd, pad({ index: 1 })])));
    expect(c.pads).toHaveLength(2);
    expect(c.pads[0]).toMatchObject({ id: "Odd Pad", index: 2, error: "detached" });
    expect(c.pads[1].buttons).toBe(18);
  });

  it("lists at most eight controllers and says how many it left out", async () => {
    const many = Array.from({ length: MAX_PADS + 4 }, (_, i) => pad({ index: i, id: `Pad ${i}` }));
    const c = await collectControllers(probes(nav(many)));
    expect(c.pads).toHaveLength(MAX_PADS);
    expect(c.more).toBe(4);
    expect(controllerLines(c)[0]).toContain("and 4 more");
    // The ones remembered are bounded too: after many controllers came and went, still eight.
    let now = 2_000_000;
    for (let i = 0; i < 40; i++) {
      now += 1000;
      await collectControllers(probes(nav([pad({ index: 0, id: `Visitor ${i}` })]), { now: () => now }));
    }
    const after = await collectControllers(probes(nav([]), { now: () => now + 1000 }));
    expect(after.pads).toHaveLength(MAX_PADS);
    expect(after.more).toBe(0);
    // The newest are the ones kept.
    expect(after.pads[0].id).toBe("Visitor 39");
  });

  it("keeps no serial number or address a browser or the app planted", async () => {
    const c = await collectControllers(
      probes(nav([pad({ id: `Wireless Controller (${ADDRESS}) Vendor: 054c Product: 09cc`, mapping: `standard ${ADDRESS}` })]), {
        desktopApp: true,
        desktop: async () => ({ sony_pads: [{ vendor_id: "054c", product_id: "0ce6", serial_number: SERIAL, path: `hid#${ADDRESS}` }], serial: SERIAL }),
        android: async () => ({
          build: { model: "Test", android_id: SERIAL, serial: SERIAL },
          input_devices: [{ name: `Pad ${ADDRESS}`, descriptor: SERIAL, uniq: ADDRESS, bt_address: ADDRESS, nested: [{ SerialNumber: SERIAL }] }],
          accounts: [SERIAL],
        }),
      }),
    );
    const text = JSON.stringify(c);
    expect(text).not.toContain(SERIAL);
    expect(text).not.toContain(ADDRESS);
    expect(controllerLines(c).join("\n")).not.toContain(SERIAL);
    expect(controllerLines(c).join("\n")).not.toContain(ADDRESS);
    // What says which hardware it is stays.
    expect(c.pads[0].id).toBe("Wireless Controller (<mac>) Vendor: 054c Product: 09cc");
    expect(c.desktop_app).toEqual({ sony_pads: [{ vendor_id: "054c", product_id: "0ce6", path: "hid#<mac>" }] });
    expect(c.android_app).toEqual({ build: { model: "Test" }, input_devices: [{ name: "Pad <mac>", nested: [{}] }] });
  });

  it("names the reader the app uses for each controller", async () => {
    // The Android app: its WebView's Gamepad API lists the pad, and the app forwards a corrected
    // reading of the same one, which takes its place (lib/nativePad.ts).
    vi.stubGlobal("window", { dispatchEvent: () => true, __TAURI_INTERNALS__: {} });
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Linux; Android 13; Bengal for arm64 Build/7.3.0-1) AppleWebKit/537.36" });
    installNativePad();
    const own = pad();
    (window as unknown as { __ps5uNativePad: (s: unknown) => void }).__ps5uNativePad({
      slot: 0,
      id: "DualSense Wireless Controller",
      connected: true,
      fixed: true,
      buttons: Array.from({ length: 18 }, () => 0),
      axes: [0, 0, 0, 0],
    });
    const c = await collectControllers(probes(nav([own]), { readPads: gamepadsOf }));
    expect(c.app_reader).toBe("android_forwarded_keys");
    expect(c.pads.map((p) => [p.id, p.input_path, p.in_use])).toEqual([
      ["DualSense Wireless Controller - fixed layout (app)", "android_forwarded_keys", true],
      ["DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)", "gamepad_api", false],
    ]);
    // The forwarded reading borrows the browser's vibration, which is the only one there is.
    expect(c.pads[0].vibration?.type).toBe("dual-rumble");
    expect(controllerLines(c)[0]).toContain("read through android_forwarded_keys");
    expect(controllerLines(c)[0]).toContain("read through gamepad_api (not used)");
  });

  it("tells the Windows app's XInput reader from its HID reader", async () => {
    vi.stubGlobal("window", { dispatchEvent: () => true, __TAURI_INTERNALS__: {} });
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/131.0" });
    installNativePad();
    const forward = (slot: number, id: string) =>
      (window as unknown as { __ps5uNativePad: (s: unknown) => void }).__ps5uNativePad({
        slot,
        id,
        connected: true,
        buttons: Array.from({ length: 17 }, () => 0),
        axes: [0, 0, 0, 0],
      });
    forward(0, "DualSense Wireless Controller (USB)");
    forward(8, "Xbox Controller 1 (XInput)");
    const c = await collectControllers(probes(nav([]), { readPads: gamepadsOf }));
    expect(c.pads.map((p) => [p.id, p.input_path, p.in_use])).toEqual([
      ["DualSense Wireless Controller (USB) (app)", "desktop_hid", true],
      ["Xbox Controller 1 (XInput) (app)", "desktop_xinput", true],
    ]);
  });

  it("lists the app's own reading too when the browser's is the one in use", async () => {
    // The usual case on Android: the WebView lists the pad and the app forwards the same one, with
    // nothing to correct, so the browser's reading plays. Both are what a report needs.
    vi.stubGlobal("window", { dispatchEvent: () => true, __TAURI_INTERNALS__: {} });
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Linux; Android 13; Pixel) AppleWebKit/537.36" });
    installNativePad();
    (window as unknown as { __ps5uNativePad: (s: unknown) => void }).__ps5uNativePad({
      slot: 0,
      id: "Built-in Controller",
      connected: true,
      buttons: Array.from({ length: 17 }, () => 0),
      axes: [0, 0, 0, 0],
    });
    const c = await collectControllers(probes(nav([pad({ id: "Built-in Controller (Vendor: 054c Product: 0df2)" })]), { readPads: gamepadsOf }));
    expect(c.pads.map((p) => [p.id, p.input_path, p.in_use])).toEqual([
      ["Built-in Controller (Vendor: 054c Product: 0df2)", "gamepad_api", true],
      ["Built-in Controller (app)", "android_forwarded_keys", false],
    ]);
    // With no pad in the browser's list at all, the app's reading is the one in use, listed once
    // (and the browser's, seen a moment ago, as seen earlier).
    const only = await collectControllers(probes(nav([]), { readPads: gamepadsOf }));
    expect(only.pads.map((p) => [p.id, p.input_path, p.in_use, p.now])).toEqual([
      ["Built-in Controller (app)", "android_forwarded_keys", true, true],
      ["Built-in Controller (Vendor: 054c Product: 0df2)", "gamepad_api", false, false],
    ]);
  });

  it("carries the desktop app's and the Android app's own answers, and one line for each", async () => {
    const desktop = {
      supported: true,
      hid_access: true,
      sony_pads: [{ vendor_id: "054c", product_id: "0ce6", model: "DualSense", bus: "usb", usage_page: 1, usage: 5, interface: 3 }],
      more: 0,
      dualsense: { connected: true, usb: true, haptics: true, blocked: false },
      reader_running: true,
      output_ok: true,
      haptics_audio: "playing",
      stats: { triggers_written: 12 },
    };
    const android = {
      complete: true,
      build: { manufacturer: "Sony", model: "CFI-Y1000", device: "bengal", sdk_int: 33 },
      input_devices: [
        { name: "Virtual", source_names: ["keyboard"] },
        { name: "Built-in controller", vendor_id: "054c", product_id: "0df2", source_names: ["keyboard", "gamepad", "joystick"], vibrators: [{ id: 0 }, { id: 1 }], lights: [], sensors: [{ type: 1 }, { type: 4 }] },
      ],
      system_vibrator: { default: { id: -1, has_vibrator: false } },
      audio: { haptic_playback_supported: true },
    };
    const c = await collectControllers(probes(nav([]), { desktopApp: true, desktop: async () => desktop, android: async () => android }));
    expect(c.desktop_app).toEqual(desktop);
    expect(c.android_app).toEqual(android);
    const lines = controllerLines(c).join("\n");
    expect(lines).toContain("The app's own controller reader: DualSense 054c:0ce6 on usb; reading yes, effects reach it yes, haptics sound playing");
    expect(lines).toContain(
      'Android inventory: Sony CFI-Y1000 (bengal), API 33; 2 input devices, 1 of them controllers ("Built-in controller" 054c:0df2 with 2 vibrators, 0 lights, 2 sensors); its own vibrator no; haptics as sound yes',
    );
    // An inventory the app could not finish says where it stopped.
    const cut = await collectControllers(probes(nav([]), { android: async () => ({ complete: false, state: "running:audio", build: {} }) }));
    expect(controllerLines(cut).join("\n")).toContain("cut short at running:audio");
  });
});

describe("the Android app and a DualSense on a USB cable (#1435)", () => {
  const state = {
    supported: true, state: "off", model: "DualSense", portal_here: false, asked: 1, allowed: 1, refused: 0, taken: 2, given_back: 1, unplugged: 1,
    system_has_it_again: true, last_reason: "the app left the foreground", healed: 0, reports_read: 5000, reports_unknown: 0, reports_written: 40,
    read_errors: 1, write_errors: 0, last_error: { step: "read", error: "ENODEV" }, effects: { triggers_written: 12 },
  };

  it("says whether it was asked for, taken and given back, with the error's own name", async () => {
    const c = await collectControllers(probes(nav([]), { usb: async () => state }));
    expect(c.android_usb).toEqual(state);
    expect(controllerLines(c).join("\n")).toContain(
      "Controller on USB: off (DualSense); asked 1, allowed 1, refused 0; taken 2, given back 1, unplugged 1, left behind and given back at the next start 0; Android had it again yes (the app left the foreground); reports read 5000, written 40, errors 1 and 0, the last ENODEV (read)",
    );
  });

  it("says what became of a Portal's fine vibration", async () => {
    const fine = {
      offered: true, switch_on: true, state: "plain", card: false, kernel_card: "not readable", players_created: 1, player_error: null,
      frames_played: 120, frames_dropped: 3, frames_left_out: 50, why: "no sound card of the controller",
    };
    const line = async (f: unknown) => controllerLines(await collectControllers(probes(nav([]), { usb: async () => ({ ...state, fine: f }) }))).join("\n");
    expect(await line(fine)).toContain(
      "Fine vibration: switch on, plain (no sound card of the controller); the controller's sound card no, in the kernel's list not readable; players created 1; frames played 120, dropped 3, left out 50",
    );
    expect(await line({ ...fine, switch_on: false, state: "off", why: null })).toContain("Fine vibration: switch off, off;");
    expect(await line({ ...fine, players_created: 0, player_error: 2 })).toContain("players created 0, refused with 2;");
    // No stream with a controller on USB yet.
    expect(await line({ ...fine, switch_on: null })).not.toContain("Fine vibration");
  });

  it("adds no line for someone who never used it, and nothing that names the controller", async () => {
    const never = { ...state, asked: 0, taken: 0, serial: SERIAL, last_reason: ADDRESS };
    const c = await collectControllers(probes(nav([]), { usb: async () => never }));
    expect(controllerLines(c).join("\n")).not.toContain("Controller on USB");
    expect(JSON.stringify(c)).not.toContain(SERIAL);
    expect(JSON.stringify(c)).not.toContain(ADDRESS);
    const none = await collectControllers(probes(nav([]), { usb: async () => { throw new Error("no"); } }));
    expect(none.android_usb).toBeNull();
  });
});

describe("what became of the PS5's controller effects", () => {
  const session = (pad_feedback: RpPadFeedback | null, ended: number | null = 2000): RpClientSession => ({
    started_at: 1000,
    ended_at: ended,
    codec_asked: "h264",
    video_path: null,
    draw_path: null,
    hdr: null,
    audio_path: null,
    frames_decoded: null,
    pad_feedback,
    events: [],
    fallbacks: [],
    end_reason: null,
  });

  it("a session on a device with nothing to take them: everything arrives and goes nowhere", () => {
    // What a phone with a controller the WebView gives no vibration for records: no DualSense mode
    // (only the desktop app starts one), so the PS5 sends rumble and the light bar, and both are
    // dropped.
    const [s] = feedbackSummary(
      [
        session({
          dualsense: false,
          rumble_received: 120,
          rumble_played: 0,
          rumble_hid: 0,
          rumble_browser: 0,
          rumble_none: 118,
          rumble_pads: 1,
          rumble_actuators: 0,
          triggers_received: 0,
          intensity_received: 0,
          haptics_received: 0,
          light_received: 300,
          light_sent: 0,
          light_last: "#0000ff",
        }),
      ],
      false,
    );
    expect(s).toEqual({
      started_at: 1000,
      ended_at: 2000,
      dualsense_mode: false,
      rumble: { received: 120, to_dualsense_hid: 0, to_gamepad_api: 0, to_nowhere: 118, not_passed_on: 2 },
      trigger_effects: { received: 0, to_dualsense_hid: 0, to_nowhere: 0 },
      haptics_audio: { received: 0, to_dualsense: 0, to_nowhere: 0, as_rumble: { to_dualsense_hid: 0, to_gamepad_api: 0, to_nowhere: 0 } },
      light_bar: { received: 300, to_dualsense_hid: 0, to_nowhere: 300, last: "#0000ff" },
      strength_settings: 0,
      pads_at_first_rumble: { pads: 1, with_vibration: 0 },
      desktop_counts: null,
    });
  });

  it("a DualSense-mode session in the desktop app: triggers and haptics go to the pad", () => {
    const [s] = feedbackSummary(
      [
        session({
          dualsense: true,
          rumble_received: 10,
          rumble_played: 10,
          rumble_hid: 10,
          rumble_browser: 0,
          rumble_none: 0,
          triggers_received: 40,
          intensity_received: 1,
          haptics_received: 900,
          haptics_rumble_hid: 30,
          light_received: 50,
          light_sent: 2,
          native: { triggers_written: 40, haptics_played: 0, haptics_not_played: 900 },
        }),
      ],
      true,
    );
    expect(s.dualsense_mode).toBe(true);
    expect(s.trigger_effects).toEqual({ received: 40, to_dualsense_hid: 40, to_nowhere: 0 });
    expect(s.haptics_audio).toEqual({ received: 900, to_dualsense: 900, to_nowhere: 0, as_rumble: { to_dualsense_hid: 30, to_gamepad_api: 0, to_nowhere: 0 } });
    // Only a new colour is handed over; a repeat is not a colour lost.
    expect(s.light_bar).toEqual({ received: 50, to_dualsense_hid: 2, to_nowhere: 0, last: null });
    expect(s.desktop_counts).toEqual({ triggers_written: 40, haptics_played: 0, haptics_not_played: 900 });
    expect(s.pads_at_first_rumble).toBeNull();
  });

  it("trigger effects and haptics that came with no DualSense to take them count as dropped", () => {
    // A page that joined a session another device started in DualSense mode.
    const [s] = feedbackSummary(
      [session({ dualsense: false, rumble_received: 0, rumble_played: 0, triggers_received: 7, intensity_received: 0, haptics_received: 250 })],
      false,
    );
    expect(s.trigger_effects).toEqual({ received: 7, to_dualsense_hid: 0, to_nowhere: 7 });
    expect(s.haptics_audio).toMatchObject({ received: 250, to_dualsense: 0, to_nowhere: 250 });
  });

  it("leaves out sessions that recorded none, and the report names the last one", async () => {
    const sessions = [
      session(null),
      session({ dualsense: false, rumble_received: 3, rumble_played: 3, rumble_browser: 3, triggers_received: 0, intensity_received: 0, haptics_received: 0 }, null),
    ];
    expect(feedbackSummary(sessions, false)).toHaveLength(1);
    const c = await collectControllers(probes(nav([]), { sessions: () => sessions }));
    expect(c.ps5_feedback).toHaveLength(1);
    const line = controllerLines(c).find((l) => l.startsWith("PS5 controller effects"));
    expect(line).toBe(
      "PS5 controller effects, last Remote Play session (still running): DualSense mode off; rumble 3 (to a DualSense 0, through the Gamepad API 3, nowhere 0, not passed on 0); trigger effects 0 (to a DualSense 0, nowhere 0); haptics 0 (to a DualSense 0, nowhere 0); light bar 0 (to a DualSense 0, nowhere 0)",
    );
  });
});

describe("withoutIdentifiers", () => {
  it("drops fields that name a device's own number or address, at any depth", () => {
    expect(
      withoutIdentifiers({
        vendor_id: "054c",
        product_id: "0ce6",
        Serial: "x",
        serial_number: "x",
        HID_UNIQ: "x",
        androidId: "x",
        android_id: "x",
        imei: "x",
        mac_address: "x",
        address: "x",
        address_family: "usb",
        list: [{ descriptor: "x", ok: 1 }],
        text: `phys ${ADDRESS}`,
        led: `battery_${ADDRESS} ${ADDRESS}`,
      }),
    ).toEqual({ vendor_id: "054c", product_id: "0ce6", address_family: "usb", list: [{ ok: 1 }], text: "phys <mac>", led: "battery_<mac> <mac>" });
    expect(withoutIdentifiers(null)).toBeNull();
    expect(withoutIdentifiers(5)).toBe(5);
  });
});
