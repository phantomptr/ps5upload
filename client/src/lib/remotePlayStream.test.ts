import { NO_PICTURE_TRIES, noPictureStep } from "./rpCodec";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  avcCodecString,
  BacklogGate,
  canDecodeAvc,
  MSE_PROBLEM_LOG_GAP_MS,
  rateLimitedLine,
  isNoDecoderError,
  canvasClass,
  DEFAULT_KEYMAP,
  isKeyframe,
  keysFor,
  mergePads,
  padFromKeys,
  PadButton,
  IDLE_PAD,
  rebind,
  nextRtt,
  isPasscode,
  streamRefusal,
  ps5SendMbps,
  flowLogText,
  nextPlaneMode,
  pageLogText,
  StallMeter,
  writtenRowsText,
} from "./remotePlayStream";

describe("flowLogText (#972)", () => {
  it("says what the PS5 sent and what was skipped for a slow page", () => {
    expect(flowLogText(60, 0)).toBe("PS5 sent 60 frames/s, skipped for a slow page 0");
    expect(flowLogText(null, null)).toBe("PS5 frames ?/s, page skips ?");
  });
});

describe("nextPlaneMode (#996)", () => {
  const none = new Set<"visible" | "coded" | "padded">();
  it("tries the coded frame first when it is larger than the picture, then padded rows", () => {
    expect(nextPlaneMode("visible", true, 1920, none)).toBe("coded");
    expect(nextPlaneMode("coded", true, 1920, new Set(["coded"]))).toBe("padded");
    expect(nextPlaneMode("padded", true, 1920, new Set(["coded", "padded"]))).toBeNull();
  });
  it("goes to padded rows when coded and visible are the same (1080p as WebKitGTK reported it)", () => {
    expect(nextPlaneMode("visible", false, 1920, none)).toBe("padded");
    expect(nextPlaneMode("padded", false, 1920, new Set(["padded"]))).toBeNull();
  });
  it("gives up where padding would change nothing", () => {
    expect(nextPlaneMode("visible", false, 1280, none)).toBeNull();
  });
});

describe("page diagnostics (#996)", () => {
  it("counts a timer firing late as a stall, not one on time or a paused one", () => {
    const m = new StallMeter();
    m.tick(0);
    m.tick(50);
    m.tick(105);
    expect(m.stalls).toBe(0);
    m.tick(105 + 50 + 180);
    expect(m.stalls).toBe(1);
    expect(m.longestMs).toBe(180);
    m.pause();
    m.tick(10_000);
    expect(m.stalls).toBe(1);
    m.tick(10_000 + 50 + 70);
    expect(m.stalls).toBe(2);
    expect(m.totalMs).toBe(250);
    expect(m.longestMs).toBe(180);
  });
  it("says where frames were lost on the page and how busy it was", () => {
    const m = new StallMeter();
    expect(pageLogText({ received: 1115, decoded: 613, behindSkips: 4, behindFrames: 480, stalls: m })).toBe(
      "page got 1115 frames, decoded 613; decoder behind 4 times (480 frames skipped to a keyframe); page held up over 50 ms: never",
    );
    m.tick(0);
    m.tick(1250);
    expect(pageLogText({ received: 1, decoded: 1, behindSkips: 0, behindFrames: 0, stalls: m })).toContain(
      "page held up over 50 ms: 1 times, longest 1200 ms, 1.2 s in all",
    );
  });
  it("says how often the decoder caught up by itself, and its frames' format (#996)", () => {
    const m = new StallMeter();
    expect(pageLogText({ received: 600, decoded: 600, behindSkips: 1, behindFrames: 40, behindAvoided: 7, frameFormat: "I420", stalls: m })).toBe(
      "page got 600 frames, decoded 600; decoder behind 1 times (40 frames skipped to a keyframe), caught up by itself 7 times, frames come out as I420; page held up over 50 ms: never",
    );
  });
  it("BacklogGate: a skip only for a queue that stays over the limit (#996)", () => {
    const g = new BacklogGate();
    // Under the limit: nothing.
    expect(g.check(2, 2, 0)).toBe(false);
    expect(g.avoided).toBe(0);
    // Over it for 11 frames at 60 fps, then back: no skip, one avoided.
    let t = 0;
    for (let i = 0; i < 12; i++) expect(g.check(3, 2, (t += 1000 / 60))).toBe(false);
    expect(g.check(2, 2, (t += 1000 / 60))).toBe(false);
    expect(g.avoided).toBe(1);
    // Over it for 200 ms of frames: the skip, on the frame that completes them, and once.
    const at: number[] = [];
    for (let i = 0; i < 20; i++) if (g.check(3, 2, (t += 1000 / 60))) at.push(i);
    expect(at).toEqual([12]);
    expect(g.avoided).toBe(1);
    // Past the hard cap: at once, whatever the time.
    const h = new BacklogGate();
    expect(h.check(BacklogGate.HARD_CAP, 2, 0)).toBe(false);
    expect(h.check(BacklogGate.HARD_CAP + 1, 2, 0)).toBe(true);
    // The steadier setting has its own limit: 4 waiting is not over 4.
    expect(new BacklogGate().check(4, 4, 0)).toBe(false);
  });
  it("names a short copy's rows", () => {
    expect(writtenRowsText({ luma: 1013, chroma: 506, lumaRows: 1080, chromaRows: 540 })).toBe(
      "luma rows 1013 of 1080, chroma rows 506 of 540",
    );
    expect(writtenRowsText(undefined)).toBe("rows written unknown");
  });
});

describe("ps5SendMbps", () => {
  it("is the PS5's own target first (bit/s, as a 15000 kbit/s session reported 14563000)", () => {
    expect(ps5SendMbps({ quality: { target_bitrate: 14_563_000 }, video_bytes: 500_000 })).toBeCloseTo(14.563);
    // A small value reads as kbit/s.
    expect(ps5SendMbps({ quality: { target_bitrate: 9000 } })).toBe(9);
  });

  it("is what reached the engine without a report, and nothing before either", () => {
    expect(ps5SendMbps({ video_bytes: 2_500_000 })).toBe(20);
    expect(ps5SendMbps({ quality: { target_bitrate: 0 }, video_bytes: 0 })).toBeNull();
    expect(ps5SendMbps(null)).toBeNull();
    expect(ps5SendMbps({ quality: "odd" })).toBeNull();
  });
});

describe("rebind", () => {
  it("moves an action to a new key and frees the old one", () => {
    const next = rebind(DEFAULT_KEYMAP, { button: PadButton.CROSS }, "KeyX");
    expect(keysFor(next, { button: PadButton.CROSS })).toEqual(["KeyX"]);
    expect(next.Enter).toBeUndefined();
    expect(padFromKeys(["KeyX"], next).buttons).toBe(PadButton.CROSS);
  });
  it("takes the key off whatever it did before", () => {
    const next = rebind(DEFAULT_KEYMAP, { button: PadButton.CROSS }, "KeyQ");
    expect(keysFor(next, { button: PadButton.SQUARE })).toEqual([]);
  });
});

describe("padFromKeys", () => {
  it("maps buttons, sticks and triggers", () => {
    const p = padFromKeys(["Enter", "ArrowUp", "KeyD", "Digit3"]);
    expect(p.buttons).toBe(PadButton.CROSS | PadButton.UP);
    expect(p.lx).toBe(32767);
    expect(p.r2).toBe(255);
  });
  it("opposite keys cancel", () => {
    expect(padFromKeys(["KeyA", "KeyD"]).lx).toBe(0);
  });
  it("ignores unmapped keys", () => {
    expect(padFromKeys(["KeyP"])).toEqual(IDLE_PAD);
  });
});

describe("mergePads", () => {
  it("ORs buttons and clamps sticks", () => {
    const m = mergePads({ ...IDLE_PAD, buttons: 1, lx: 30000 }, { ...IDLE_PAD, buttons: 2, lx: 30000 });
    expect(m.buttons).toBe(3);
    expect(m.lx).toBe(32767);
  });
});

describe("isKeyframe", () => {
  it("knows an H.264 IDR from a P slice", () => {
    expect(isKeyframe(new Uint8Array([0, 0, 0, 1, 0x65, 0x88]), false)).toBe(true);
    expect(isKeyframe(new Uint8Array([0, 0, 0, 1, 0x41, 0x9a]), false)).toBe(false);
  });
  it("knows an HEVC IDR from a trailing picture", () => {
    expect(isKeyframe(new Uint8Array([0, 0, 0, 1, 19 << 1, 1]), true)).toBe(true);
    expect(isKeyframe(new Uint8Array([0, 0, 0, 1, 1 << 1, 1]), true)).toBe(false);
  });
});

describe("avcCodecString", () => {
  it("reads profile, constraints and level from the SPS", () => {
    expect(avcCodecString(new Uint8Array([0, 0, 0, 1, 0x67, 0x4d, 0x40, 0x32, 0x99]))).toBe("avc1.4d4032");
  });
});

describe("canvasClass", () => {
  it("leaves the picture's size to the browser and maps each fit to object-fit", () => {
    for (const fit of ["fit", "fill", "stretch"] as const) {
      const c = canvasClass(fit).split(" ");
      for (const k of ["rp-picture", "pointer-events-none"]) expect(c).toContain(k);
    }
    expect(canvasClass("fit")).toContain("object-contain");
    expect(canvasClass("fill")).toContain("object-cover");
    expect(canvasClass("stretch")).toContain("object-fill");
    // A stored value from elsewhere falls back to the whole picture.
    expect(canvasClass("zoom" as never)).toContain("object-contain");
  });
});

describe("canDecodeAvc", () => {
  afterEach(() => vi.unstubAllGlobals());
  const decoder = (check: (codec: string) => boolean | Error) =>
    vi.stubGlobal("VideoDecoder", {
      isConfigSupported: async ({ codec }: { codec: string }) => {
        const r = check(codec);
        if (r instanceof Error) throw r;
        return { supported: r };
      },
    });

  it("is false when every H.264 form is refused (Linux without GStreamer's decoder, #548)", async () => {
    decoder(() => false);
    expect(await canDecodeAvc(1920, 1080)).toBe(false);
  });
  it("is true when any form decodes", async () => {
    decoder((c) => c === "avc1.42e01f");
    expect(await canDecodeAvc(1920, 1080)).toBe(true);
  });
  it("does not treat a check that throws as a no", async () => {
    decoder(() => new TypeError("unsupported config dictionary"));
    expect(await canDecodeAvc(1920, 1080)).toBe(true);
  });
  it("is false with no WebCodecs at all", async () => {
    vi.stubGlobal("VideoDecoder", undefined);
    expect(await canDecodeAvc(1920, 1080)).toBe(false);
  });
});

describe("streamRefusal", () => {
  it("has nothing to refuse where a stream can play", () => {
    vi.stubGlobal("VideoDecoder", class {});
    vi.stubGlobal("window", { isSecureContext: false });
    expect(streamRefusal()).toBeNull();
  });
  it("names a plain http page, where a newer browser would not help", () => {
    vi.stubGlobal("VideoDecoder", undefined);
    vi.stubGlobal("window", { isSecureContext: false });
    expect(streamRefusal()).toBe("insecure_page");
  });
  it("blames the browser only on a secure page", () => {
    vi.stubGlobal("VideoDecoder", undefined);
    vi.stubGlobal("window", { isSecureContext: true });
    expect(streamRefusal()).toBe("no_decoder");
  });
});

describe("isNoDecoderError", () => {
  it("knows WebKitGTK's missing-decoder error", () => {
    const e = new DOMException("No decoder found for codec avc1.4d4032", "NotSupportedError");
    expect(isNoDecoderError(e)).toBe(true);
    expect(isNoDecoderError("NotSupportedError: No decoder found for codec avc1.4d4032")).toBe(true);
  });
  it("leaves a broken picture to the restart path", () => {
    expect(isNoDecoderError(new DOMException("Decoding error.", "EncodingError"))).toBe(false);
  });
});

describe("nextRtt", () => {
  it("takes the first round trip as it is and smooths the ones after", () => {
    expect(nextRtt(null, 100, 112)).toBe(12);
    expect(nextRtt(12, 200, 224)).toBe(15);
  });

  it("ignores a pong that is not one of this page's timestamps", () => {
    expect(nextRtt(8, "x", 100)).toBe(8);
    expect(nextRtt(null, null, 100)).toBeNull();
    expect(nextRtt(null, Number.NaN, 100)).toBeNull();
  });

  it("never goes below zero", () => {
    expect(nextRtt(null, 150, 100)).toBe(0);
  });
});

describe("isPasscode", () => {
  it("is four digits, nothing else", () => {
    expect(isPasscode("0042")).toBe(true);
    expect(isPasscode("123")).toBe(false);
    expect(isPasscode("12345")).toBe(false);
    expect(isPasscode("12a4")).toBe(false);
    expect(isPasscode(" 1234")).toBe(false);
  });
});

describe("noPictureStep (#683)", () => {
  it("tries a setup a few times, then HEVC to H.264, hardware to software, then gives up", () => {
    const hw = { hevc: false, software: false };
    expect(noPictureStep(1, { hevc: true, software: false })).toBe("retry");
    expect(noPictureStep(NO_PICTURE_TRIES - 1, hw)).toBe("retry");
    expect(noPictureStep(NO_PICTURE_TRIES, { hevc: true, software: false })).toBe("h264");
    expect(noPictureStep(NO_PICTURE_TRIES, { hevc: true, software: true })).toBe("h264");
    expect(noPictureStep(NO_PICTURE_TRIES, hw)).toBe("software");
    expect(noPictureStep(NO_PICTURE_TRIES, { hevc: false, software: true })).toBe("give_up");
  });
});

describe("the media player's problem log (#720)", () => {
  it("says a problem at most once a gap, counting the rest into the next line", () => {
    let t = 0;
    const line = rateLimitedLine(MSE_PROBLEM_LOG_GAP_MS, () => t);
    expect(line("media player: decode")).toBe("media player: decode");
    // Thousands in the same millisecond: none logged.
    for (let i = 0; i < 5000; i++) expect(line("media player: decode")).toBeNull();
    t = MSE_PROBLEM_LOG_GAP_MS;
    expect(line("media player: decode")).toBe("media player: decode (5000 more since the last)");
    t += MSE_PROBLEM_LOG_GAP_MS;
    expect(line("media player: decode")).toBe("media player: decode");
  });
});
