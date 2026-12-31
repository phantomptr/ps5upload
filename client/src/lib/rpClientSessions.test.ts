import { beforeEach, describe, expect, it } from "vitest";

import {
  MAX_EVENTS,
  RP_CLIENT_SESSIONS,
  beginRpClientSession,
  padFeedbackCounts,
  padFeedbackLine,
  resetRpClientSessions,
  rpClientSessions,
  seenWebcodecsPath,
  videoConfigFacts,
  webcodecsPath,
} from "./rpClientSessions";

describe("rpClientSessions", () => {
  beforeEach(() => resetRpClientSessions());

  it("keeps the last sessions, oldest first", () => {
    for (let i = 0; i < RP_CLIENT_SESSIONS + 3; i++) beginRpClientSession(`c${i}`, i);
    const all = rpClientSessions();
    expect(all).toHaveLength(RP_CLIENT_SESSIONS);
    expect(all[0].codec_asked).toBe("c3");
    expect(all[all.length - 1].codec_asked).toBe(`c${RP_CLIENT_SESSIONS + 2}`);
  });

  it("keeps what the controller effects did, as a copy", () => {
    const s = beginRpClientSession("h264");
    const fed = { dualsense: true, rumble_received: 0, rumble_played: 0, triggers_received: 12, intensity_received: 1, haptics_received: 900 };
    s.set({ pad_feedback: fed });
    // The app's readers answer a moment after the session ends: still recorded.
    s.end("stopped");
    s.set({ pad_feedback: { ...fed, native: { pad_opens: 6, pad_lost: 5, triggers_written: 14 } } });
    const [r] = rpClientSessions();
    expect(r.pad_feedback).toEqual({ ...fed, native: { pad_opens: 6, pad_lost: 5, triggers_written: 14 } });
    r.pad_feedback!.native!.pad_lost = 0;
    expect(rpClientSessions()[0].pad_feedback?.native?.pad_lost).toBe(5);
  });

  it("reads a running session's counts when asked, and no more once it has ended (#1435)", () => {
    let rumble = 0;
    let reads = 0;
    const fed = () => ({ dualsense: false, rumble_received: rumble, rumble_played: 0, triggers_received: 0, intensity_received: 0, haptics_received: 0 });
    const s = beginRpClientSession("h264");
    s.live(() => {
      reads++;
      return { pad_feedback: fed() };
    });
    // Nothing is read until the sessions are.
    expect(reads).toBe(0);
    rumble = 7;
    expect(rpClientSessions()[0].pad_feedback?.rumble_received).toBe(7);
    rumble = 9;
    expect(rpClientSessions()[0].pad_feedback?.rumble_received).toBe(9);
    expect(reads).toBe(2);
    // The end keeps what was set last, and lets go of the reader (and so of the stream behind it).
    s.set({ pad_feedback: fed() });
    s.end("stopped");
    rumble = 99;
    expect(rpClientSessions()[0].pad_feedback?.rumble_received).toBe(9);
    expect(reads).toBe(2);
    // One given after the end is not kept.
    s.live(() => ({ pad_feedback: fed() }));
    expect(rpClientSessions()[0].pad_feedback?.rumble_received).toBe(9);
  });

  it("a reader that throws leaves the session as it was recorded", () => {
    const s = beginRpClientSession("h264");
    s.set({ video_path: "mse" });
    s.live(() => {
      throw new Error("the stream is gone");
    });
    expect(rpClientSessions()[0].video_path).toBe("mse");
  });

  it("says where each kind of controller effect went, and in one line (#1435)", () => {
    const c = padFeedbackCounts(
      { dualsense: false, rumble_received: 12, rumble_played: 4, rumble_hid: 1, rumble_browser: 3, rumble_none: 5, triggers_received: 2, intensity_received: 1, haptics_received: 30, light_received: 8, light_sent: 0, light_last: "#102030" },
      false,
    );
    expect(c.rumble).toEqual({ received: 12, to_dualsense_hid: 1, to_gamepad_api: 3, to_nowhere: 5, not_passed_on: 3 });
    expect(c.trigger_effects).toEqual({ received: 2, to_dualsense_hid: 0, to_nowhere: 2 });
    expect(c.haptics_audio.to_nowhere).toBe(30);
    expect(c.light_bar).toEqual({ received: 8, to_dualsense_hid: 0, to_nowhere: 8, last: "#102030" });
    expect(c.strength_settings).toBe(1);
    expect(padFeedbackLine(c)).toBe(
      "DualSense mode off; rumble 12 (to a DualSense 1, through the Gamepad API 3, nowhere 5, not passed on 3); trigger effects 2 (to a DualSense 0, nowhere 2); haptics 30 (to a DualSense 0, nowhere 30); light bar 8 (to a DualSense 0, nowhere 8)",
    );
    // With the desktop app's writers: handed over, and a repeated colour is not a colour lost.
    const d = padFeedbackCounts(
      { dualsense: true, rumble_received: 0, rumble_played: 0, triggers_received: 2, intensity_received: 0, haptics_received: 30, haptics_rumble_browser: 10, light_received: 8, light_sent: 1 },
      true,
    );
    expect(d.trigger_effects).toEqual({ received: 2, to_dualsense_hid: 2, to_nowhere: 0 });
    expect(d.light_bar.to_nowhere).toBe(0);
    expect(padFeedbackLine(d)).toContain("haptics 30 (to a DualSense 30, nowhere 0, 10 rumble levels made of them)");
    // An older record with no counts at all reads as zeros, never NaN.
    const old = padFeedbackCounts({ dualsense: false } as never, false);
    expect(old.rumble).toEqual({ received: 0, to_dualsense_hid: 0, to_gamepad_api: 0, to_nowhere: 0, not_passed_on: 0 });
    expect([old.trigger_effects.received, old.haptics_audio.received, old.light_bar.received, old.strength_settings]).toEqual([0, 0, 0, 0]);
  });

  it("stops taking decoder events once a session holds MAX_EVENTS, and says so", () => {
    const s = beginRpClientSession("h264");
    for (let i = 0; i < MAX_EVENTS; i++) expect(s.event({ event: "decode_error", error: `e${i}` })).toBe(true);
    expect(s.event({ event: "decode_error", error: "one too many" })).toBe(false);
    const [r] = rpClientSessions();
    expect(r.events).toHaveLength(MAX_EVENTS);
    // A new session starts with room again.
    expect(beginRpClientSession("h264").event({ event: "configure" })).toBe(true);
  });

  it("records choices, failures with their config, fallbacks and the end", () => {
    const s = beginRpClientSession("h264");
    s.set({ video_path: "webcodecs-hw", draw_path: "gl", hdr: false });
    s.event({
      event: "decode_error",
      ...videoConfigFacts(
        { codec: "avc1.640028", hardwareAcceleration: "prefer-hardware", description: new Uint8Array(40) },
        { width: 1920, height: 1080 },
      ),
      error: "x".repeat(1000),
    });
    s.fallback("hardware gave no picture: software");
    s.end("stopped");
    s.end("later reasons do not count");
    const [r] = rpClientSessions();
    expect(r.video_path).toBe("webcodecs-hw");
    expect(r.events[0]).toMatchObject({ codec: "avc1.640028", coded_width: 1920, hw: "prefer-hardware", desc_len: 40 });
    expect(r.events[0].error!.length).toBeLessThan(400);
    expect(r.fallbacks).toEqual(["hardware gave no picture: software"]);
    expect(r.end_reason).toBe("stopped");
    expect(r.ended_at).not.toBeNull();
    // Never the description's bytes.
    expect(JSON.stringify(r)).not.toContain("\"description\"");
  });

  it("bounds events per session and hands out copies", () => {
    const s = beginRpClientSession(null);
    for (let i = 0; i < 100; i++) s.event({ event: "decode_error" });
    const a = rpClientSessions();
    expect(a[0].events.length).toBe(32);
    a[0].events.length = 0;
    expect(rpClientSessions()[0].events.length).toBe(32);
  });

  it("names the WebCodecs path", () => {
    expect(webcodecsPath("prefer-hardware")).toBe("webcodecs-hw");
    expect(webcodecsPath("prefer-software")).toBe("webcodecs-sw");
    expect(webcodecsPath(undefined)).toBe("webcodecs-default");
  });

  it("names the path that was used, not only the one asked (#996)", () => {
    // WebKitGTK took prefer-hardware, but GStreamer had no graphics card decoder.
    expect(seenWebcodecsPath("prefer-hardware", false)).toBe("webcodecs-sw");
    expect(seenWebcodecsPath("prefer-hardware", true)).toBe("webcodecs-hw");
    // The browser's default decoder, which here is the graphics card's.
    expect(seenWebcodecsPath(undefined, true)).toBe("webcodecs-hw");
    expect(seenWebcodecsPath(undefined, false)).toBe("webcodecs-default");
    // Software asked stays software.
    expect(seenWebcodecsPath("prefer-software", true)).toBe("webcodecs-sw");
    // Not known (every platform but the Linux app): as asked.
    expect(seenWebcodecsPath("prefer-hardware", null)).toBe("webcodecs-hw");
    expect(seenWebcodecsPath(undefined, null)).toBe("webcodecs-default");
  });
});
