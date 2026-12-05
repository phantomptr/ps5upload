import { describe, expect, it, vi } from "vitest";

import * as storage from "../lib/safeStorage";
import { DEFAULT_RP_PREFS, LOWEST_AUDIO_BUFFER_MS, audioBufferFor, loadRpPrefs, soundToggle } from "./remotePlay";

describe("audioBufferFor", () => {
  it("is the chosen sound buffer, or the smallest one in low-latency mode", () => {
    expect(audioBufferFor({ lowLatency: false, audioBufferMs: 120 })).toBe(120);
    expect(audioBufferFor({ lowLatency: true, audioBufferMs: 120 })).toBe(LOWEST_AUDIO_BUFFER_MS);
    expect(audioBufferFor({ lowLatency: true, audioBufferMs: 40 })).toBe(40);
  });

  it("starts with low latency off and the 720p offer on", () => {
    expect(DEFAULT_RP_PREFS.lowLatency).toBe(false);
    expect(DEFAULT_RP_PREFS.autoQuality).toBe(true);
  });
});

describe("the picture on this device", () => {
  it("is on unless the setting says otherwise", () => {
    expect(DEFAULT_RP_PREFS.pictureHere).toBe(true);
  });
});

describe("picture in picture Keep on top", () => {
  it("is on by default and in settings saved before it existed", () => {
    expect(DEFAULT_RP_PREFS.pipOnTop).toBe(true);
    vi.spyOn(storage, "safeGetItem").mockReturnValueOnce(JSON.stringify({ rumble: false }));
    expect(loadRpPrefs().pipOnTop).toBe(true);
  });

  it("stays off once turned off", () => {
    vi.spyOn(storage, "safeGetItem").mockReturnValueOnce(JSON.stringify({ pipOnTop: false }));
    expect(loadRpPrefs().pipOnTop).toBe(false);
  });
});

describe("picture in picture Keep the picture's shape", () => {
  it("is on by default and in settings saved before it existed", () => {
    expect(DEFAULT_RP_PREFS.pipKeepShape).toBe(true);
    vi.spyOn(storage, "safeGetItem").mockReturnValueOnce(JSON.stringify({ rumble: false }));
    expect(loadRpPrefs().pipKeepShape).toBe(true);
  });

  it("stays off once turned off", () => {
    vi.spyOn(storage, "safeGetItem").mockReturnValueOnce(JSON.stringify({ pipKeepShape: false }));
    expect(loadRpPrefs().pipKeepShape).toBe(false);
  });
});

describe("loadRpPrefs", () => {
  const stored = (v: unknown) => vi.spyOn(storage, "safeGetItem").mockReturnValue(v === null ? null : JSON.stringify(v));

  it("loads settings saved before the button map and HDR, keeping what was set", () => {
    // A 10.0.3 save: no buttonMap, picture with the Upscale switch.
    stored({ res: "1280x720", codec: "h264", picture: { sharpen: 30, upscale: true }, rumble: false });
    const p = loadRpPrefs();
    expect(p.res).toBe("1280x720");
    expect(p.codec).toBe("h264");
    expect(p.rumble).toBe(false);
    expect(p.buttonMap).toEqual({});
    expect(p.picture).toMatchObject({ enhance: "fsr", sharpen: 30 });
    vi.restoreAllMocks();
  });

  it("falls back from values this version has no use for", () => {
    stored({ res: "4k", fps: 144, fit: "zoom", touchSize: "xl", decoding: "gpu" });
    const p = loadRpPrefs();
    expect(p).toMatchObject({
      res: DEFAULT_RP_PREFS.res,
      fps: DEFAULT_RP_PREFS.fps,
      fit: DEFAULT_RP_PREFS.fit,
      touchSize: DEFAULT_RP_PREFS.touchSize,
      decoding: DEFAULT_RP_PREFS.decoding,
    });
    vi.restoreAllMocks();
  });

  it("shows the Controller/Touchpad switch in full screen unless it was turned off (#722)", () => {
    stored({});
    expect(loadRpPrefs().touchModeSwitchFull).toBe(true);
    stored({ touchModeSwitchFull: false });
    expect(loadRpPrefs().touchModeSwitchFull).toBe(false);
    vi.restoreAllMocks();
  });

  it("keeps the controller playing in the background only when turned on (#1078)", () => {
    expect(DEFAULT_RP_PREFS.padInBackground).toBe(false);
    stored({});
    expect(loadRpPrefs().padInBackground).toBe(false);
    stored({ padInBackground: "yes" });
    expect(loadRpPrefs().padInBackground).toBe(false);
    stored({ padInBackground: true });
    expect(loadRpPrefs().padInBackground).toBe(true);
    vi.restoreAllMocks();
  });

  it("keeps the system media player as the video decoding (#720)", () => {
    stored({ decoding: "mse" });
    expect(loadRpPrefs().decoding).toBe("mse");
    vi.restoreAllMocks();
  });

  it("keeps a button map and HDR, and drops what it does not know", () => {
    stored({ codec: "hdr", buttonMap: { cross: "circle", nope: "cross" } });
    expect(loadRpPrefs()).toMatchObject({ codec: "hdr", buttonMap: { cross: "circle" } });
    stored({ codec: "av1" });
    expect(loadRpPrefs().codec).toBe("auto");
    stored(null);
    expect(loadRpPrefs()).toEqual(DEFAULT_RP_PREFS);
    vi.restoreAllMocks();
  });
});

describe("the Mute / Sound on button", () => {
  it("mutes when sound plays, and brings the sound back when muted", () => {
    expect(soundToggle({ muted: false, volume: 0.6 })).toEqual({ muted: true });
    expect(soundToggle({ muted: true, volume: 0.6 })).toEqual({ muted: false, volume: 0.6 });
  });

  it("at volume 0 (the slider at its end) one press is Sound on, not a second muted state", () => {
    // The button shows "Sound on" there; flipping only `muted` left it silent for a press.
    expect(soundToggle({ muted: false, volume: 0 })).toEqual({ muted: false, volume: 1 });
    expect(soundToggle({ muted: true, volume: 0 })).toEqual({ muted: false, volume: 1 });
  });
});
