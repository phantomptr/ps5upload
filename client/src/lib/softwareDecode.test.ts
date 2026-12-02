import { describe, expect, it } from "vitest";

import faqText from "virtual:doc/faq";

import { parseFaq } from "./faqDoc";
import type { GstProbe } from "./linuxGraphics";
import {
  SLOW_DECODE_TICKS,
  decodeFactsLine,
  decodeOverBudget,
  frameBudgetMs,
  probeFacts,
  softwareDecodeReason,
  vaUsable,
} from "./softwareDecode";
import { SOFTWARE_DECODE_FAQ_ITEM } from "../screens/Play/SoftwareDecodeNote";

const software: GstProbe = {
  h264: [{ name: "avdec_h264", rank: 256, hw: false }],
  h265: [{ name: "avdec_h265", rank: 256, hw: false }],
  hardware_h264: false,
  hardware_h265: false,
  libva: [],
  va_plugin: true,
  libva_preloaded: null,
  appimage: false,
  error: null,
};
const card: GstProbe = {
  ...software,
  h265: [
    { name: "vah265dec", rank: 257, hw: true },
    { name: "avdec_h265", rank: 256, hw: false },
  ],
  hardware_h265: true,
};

describe("decoding on the processor (#996)", () => {
  it("is said at 1080p when the probe or the frames say software, not below", () => {
    const base = { hardware: null, frameFormat: "NV12", height: 1080, slowTicks: 0 };
    expect(softwareDecodeReason({ ...base, hardware: false })).toBe("software");
    // The probe had no answer, but the frames come out as a software decoder gives them.
    expect(softwareDecodeReason({ ...base, frameFormat: "I420" })).toBe("software");
    expect(softwareDecodeReason({ ...base, hardware: false, height: 720 })).toBeNull();
    expect(softwareDecodeReason({ ...base, hardware: true })).toBeNull();
  });

  it("is said when decoding takes longer than a frame for a few seconds in a row", () => {
    const base = { hardware: null, frameFormat: "NV12", height: 720 };
    expect(softwareDecodeReason({ ...base, slowTicks: SLOW_DECODE_TICKS - 1 })).toBeNull();
    expect(softwareDecodeReason({ ...base, slowTicks: SLOW_DECODE_TICKS })).toBe("slow");
    expect(softwareDecodeReason({ ...base, hardware: false, slowTicks: SLOW_DECODE_TICKS })).toBe("slow");
    expect(frameBudgetMs(60)).toBeCloseTo(16.67, 1);
    expect(frameBudgetMs(30)).toBeCloseTo(33.33, 1);
    expect(frameBudgetMs(undefined)).toBeCloseTo(16.67, 1);
    expect(decodeOverBudget(20, 60)).toBe(true);
    expect(decodeOverBudget(20, 30)).toBe(false);
    expect(decodeOverBudget(null, 60)).toBe(false);
  });

  it("is not said when the graphics card decodes, however long decoding takes (#996)", () => {
    // #996's RX 560: vah264dec/vah265dec picked, NV12 frames, decode p95 217 ms at 720p with no
    // frame skipped and 1.4 s at 1080p. The note said to install the card's decoding.
    const hw = { hardware: true, frameFormat: "NV12", slowTicks: 60 };
    expect(softwareDecodeReason({ ...hw, height: 720 })).toBeNull();
    expect(softwareDecodeReason({ ...hw, height: 1080 })).toBeNull();
    // The probe says the card, but the frames come out as a software decoder gives them.
    expect(softwareDecodeReason({ ...hw, frameFormat: "I420", height: 1080 })).toBe("software");
    expect(softwareDecodeReason({ ...hw, frameFormat: "I420", height: 720 })).toBe("slow");
  });

  it("names what GStreamer picks and whether VA-API is usable", () => {
    expect(vaUsable(null)).toBeNull();
    expect(vaUsable(software)).toBe(false);
    expect(vaUsable(card)).toBe(true);
    expect(vaUsable({ ...card, va_plugin: false })).toBe(false);
    expect(vaUsable({ ...card, error: "no GStreamer" })).toBeNull();
    expect(probeFacts(card)).toEqual({
      va_usable: true,
      gst_h264: "avdec_h264",
      gst_h265: "vah265dec",
      cards: null,
      ranked_out_by_app: false,
    });
    const line = decodeFactsLine(
      { gpu: "AMD Radeon", ...probeFacts(software), decode_p50: null, decode_p95: null, frame_budget_ms: 16.7, software_note: null },
      "hvc1.1.6.L153.B0",
      "webcodecs-sw",
    );
    expect(line).toBe(
      "video decoding: GPU AMD Radeon; VA-API usable false; GStreamer picks avdec_h264 for H.264, avdec_h265 for HEVC; this stream hvc1.1.6.L153.B0 as webcodecs-sw; frame budget 16.7 ms",
    );
  });

  it("says VA-API works when the app itself ranked the card out (#996's 13.0.19 report)", () => {
    // Hardware video decoding saved off after a crash: the app set the VA decoders to NONE, so
    // GStreamer picks software, but the card's VA decoders are registered.
    const rankedOut: GstProbe = {
      ...software,
      h264: [
        { name: "vah264dec", rank: 0, hw: true },
        { name: "vaapih264dec", rank: 0, hw: true },
        { name: "avdec_h264", rank: 256, hw: false },
      ],
      h265: [
        { name: "vah265dec", rank: 0, hw: true },
        { name: "avdec_h265", rank: 256, hw: false },
      ],
      render_nodes: [{ node: "renderD128", driver: "amdgpu", va_driver: "radeonsi" }],
      ranked_out_by_app: true,
    };
    const facts = probeFacts(rankedOut);
    expect(facts).toEqual({
      va_usable: true,
      gst_h264: "avdec_h264",
      gst_h265: "avdec_h265",
      cards: "renderD128 amdgpu, VA radeonsi",
      ranked_out_by_app: true,
    });
    const line = decodeFactsLine(
      { gpu: null, ...facts, decode_p50: null, decode_p95: null, frame_budget_ms: 16.7, software_note: null },
      "hev1.1.6.L153.B0",
      "webcodecs-sw",
    );
    expect(line).toContain("cards renderD128 amdgpu, VA radeonsi;");
    expect(line).toContain("(hardware video decoding is off in the app)");
    // Only the old VA-API plugin's element: not counted as VA working.
    expect(
      vaUsable({ ...software, h264: [{ name: "vaapih264dec", rank: 0, hw: true }] }),
    ).toBe(false);
  });

  it("links to an answer the FAQ has", () => {
    const ids = parseFaq(faqText).topics.flatMap((t) => t.items.map((i) => i.id));
    expect(ids).toContain(SOFTWARE_DECODE_FAQ_ITEM);
  });
});
