import { afterEach, describe, expect, it, vi } from "vitest";

import type { GstProbe } from "./linuxGraphics";

// #996: the Linux app's GStreamer has no graphics card decoder for HEVC, so WebKit decodes it on
// the processor though "prefer-hardware" was asked and accepted.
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
vi.mock("./linuxGraphics", async (orig) => ({
  ...(await orig<typeof import("./linuxGraphics")>()),
  linuxVideoProbe: () => Promise.resolve(software),
}));
vi.mock("./mediaProbe", () => ({ probeWebgl2: () => ({ ok: true, vendor: "AMD", renderer: "AMD Radeon Graphics (radeonsi)" }) }));

const { RemotePlayStream } = await import("./remotePlayStream");

const flush = () => new Promise((r) => setTimeout(r, 0));
afterEach(() => vi.unstubAllGlobals());

function stream() {
  // No DOM here (vitest runs in node): just what the constructor touches.
  vi.stubGlobal("document", {
    createElement: () => ({ dataset: {}, style: { setProperty() {} }, addEventListener() {}, getContext: () => null }),
  });
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout });
  const s = new RemotePlayStream({
    host: "192.168.1.100",
    registKey: "00",
    rpKey: "00",
    width: 1920,
    height: 1080,
    fps: 60,
    onPhase: () => {},
    onStats: () => {},
    onError: () => {},
    readPad: () => ({ buttons: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0 }),
  });
  const sets: Record<string, unknown>[] = [];
  const inner = s as unknown as {
    diag: unknown;
    lastVideoCfg: VideoDecoderConfig | null;
    decoded: number;
    frameH: number;
    decodeFacts: Record<string, unknown> | null;
    noteVideoPath(cfg: VideoDecoderConfig): void;
    noteFrameFormat(f: string): void;
    watchSoftwareDecode(d: { p50: number; p95: number } | null): string | null;
    drawOnTick: boolean;
    newest: { put(f: { close(): void }): boolean };
    drawNewest(): void;
    drawFrame(f: { close(): void }): void;
  };
  inner.diag = { set: (f: Record<string, unknown>) => sets.push(f), event: () => true, fallback() {}, end() {} };
  const path = () => sets.filter((f) => "video_path" in f).slice(-1)[0]?.video_path;
  return { inner, path };
}

const cfg = (): VideoDecoderConfig => ({ codec: "hvc1.1.6.L153.B0", hardwareAcceleration: "prefer-hardware" });

describe("the report's video_path follows the decoder that really runs (#996)", () => {
  it("says webcodecs-sw after a decoder is rebuilt with frames of the same format", async () => {
    const { inner, path } = stream();
    const first = cfg();
    inner.lastVideoCfg = first;
    inner.noteVideoPath(first);
    // At once it says what was asked; once the probe answers, what runs.
    expect(path()).toBe("webcodecs-hw");
    inner.noteFrameFormat("I420");
    await flush();
    expect(path()).toBe("webcodecs-sw");
    // Rebuilt (a decoder restart): configured again, frames in the same format, so no frame-format
    // line. It used to stay at the asked "webcodecs-hw".
    const again = cfg();
    inner.lastVideoCfg = again;
    inner.noteVideoPath(again);
    inner.noteFrameFormat("I420");
    await flush();
    expect(path()).toBe("webcodecs-sw");
    // The session's decoder facts, once.
    expect(inner.decodeFacts).toMatchObject({
      gpu: "AMD Radeon Graphics (radeonsi)",
      va_usable: false,
      gst_h264: "avdec_h264",
      gst_h265: "avdec_h265",
      frame_budget_ms: 16.7,
    });
  });

  it("raises the processor note once at 1080p, and keeps decode times for the report", async () => {
    const { inner } = stream();
    const c = cfg();
    inner.lastVideoCfg = c;
    inner.noteVideoPath(c);
    await flush();
    inner.decoded = 100;
    inner.frameH = 1080;
    expect(inner.watchSoftwareDecode({ p50: 9, p95: 12.34 })).toBe("software");
    expect(inner.decodeFacts).toMatchObject({ decode_p50: 9, decode_p95: 12.3, software_note: "software" });
    // Kept, not raised again.
    expect(inner.watchSoftwareDecode({ p50: 9, p95: 12 })).toBe("software");
  });

  it("draws only the newest frame and keeps the draw time for the report (#996)", async () => {
    const { inner } = stream();
    const c = cfg();
    inner.lastVideoCfg = c;
    inner.noteVideoPath(c);
    await flush();
    inner.drawOnTick = true;
    const drawn: number[] = [];
    const closed: number[] = [];
    inner.drawFrame = (f) => {
      drawn.push((f as unknown as { id: number }).id);
      f.close();
    };
    const frame = (id: number) => ({ id, close: () => closed.push(id) });
    // Three frames in one go (a held-up page): one draw, of the last.
    inner.newest.put(frame(1));
    inner.newest.put(frame(2));
    inner.newest.put(frame(3));
    inner.drawNewest();
    inner.drawNewest();
    expect(drawn).toEqual([3]);
    expect(closed).toEqual([1, 2, 3]);
    inner.decoded = 100;
    inner.frameH = 720;
    inner.watchSoftwareDecode({ p50: 5, p95: 8 });
    expect(inner.decodeFacts).toMatchObject({ frames_superseded: 2 });
    expect(typeof inner.decodeFacts?.draw_p50).toBe("number");
  });

  it("says nothing where the probe has no answer (outside the Linux app)", () => {
    const { inner } = stream();
    inner.decoded = 100;
    inner.frameH = 1080;
    for (let i = 0; i < 5; i++) expect(inner.watchSoftwareDecode({ p50: 30, p95: 40 })).toBeNull();
  });
});
