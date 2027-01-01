// The picture tools and screenshots for a picture the Android device draws itself (#1435).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AndroidVideoBridge } from "./androidVideo";
import { DeviceVideoMeter, deviceEnhance, devicePlan, deviceShot, deviceVideoLine, sendPlan, type DevicePlan } from "./androidVideoTools";
import { RemotePlayStream } from "./remotePlayStream";
import { DEFAULT_PICTURE, DEVICE_SHADERS, rcasStops, type PictureTools } from "./rpPicture";

const tools = (p: Partial<PictureTools>): PictureTools => ({ ...DEFAULT_PICTURE, ...p });

describe("what the app draws", () => {
  it("is nothing with the tools off: its decoder draws by itself", () => {
    expect(devicePlan(DEFAULT_PICTURE)).toBeNull();
    // Smart only enlarges, which is not done here.
    expect(devicePlan(tools({ enhance: "smart", auto: true }))).toBeNull();
  });

  it.each<[string, Partial<PictureTools>, Partial<DevicePlan>]>([
    ["the colours as the page's colour pass takes them", { brightness: 20, contrast: -30, saturation: 50 }, { tone: [0.2, 0.7, 2], sharp: null }],
    ["sharpen", { enhance: "sharpen", sharpen: 0 }, { sharp: 0.25, tone: [0, 1, 1] }],
    ["sharpen, all of it", { enhance: "sharpen", sharpen: 100 }, { sharp: 1 }],
    ["an upscaler sharpens at the picture's own size", { enhance: "fsr", sharpen: 40 }, { sharp: Math.pow(2, -rcasStops(40)) }],
    ["Smart sharpens when asked to", { enhance: "smart", sharpen: 40 }, { sharp: Math.pow(2, -rcasStops(40)) }],
    ["debanding", { deband: true }, { deband: true, sharp: null }],
    ["21:9", { crop219: true }, { crop: true }],
    ["sharp pixels keep the pixels as they are", { pixelated: true, enhance: "sharpen", deband: true }, { nearest: true, sharp: null, deband: false }],
  ])("%s", (_, p, want) => {
    expect(devicePlan(tools(p))).toMatchObject(want);
  });

  it("draws for Compare alone too", () => {
    expect(devicePlan(DEFAULT_PICTURE, 0.5)?.compare).toBe(0.5);
  });

  it("names what a choice of sharpening comes to here", () => {
    expect((["off", "sharpen", "fsr", "smart"] as const).map((enhance) => deviceEnhance(tools({ enhance })))).toEqual(["off", "sharpen", "sharpen", "off"]);
    expect(deviceEnhance(tools({ enhance: "smart", sharpen: 1 }))).toBe("sharpen");
  });

  it("goes with the page's own shaders, each in the form OpenGL ES 3 wants", () => {
    const said: string[][] = [];
    const b = { tools: (...a: string[]) => void said.push(a) } as unknown as AndroidVideoBridge;
    sendPlan(devicePlan(tools({ deband: true })), b);
    sendPlan(null, b);
    expect(JSON.parse(said[0][0])).toMatchObject({ deband: true });
    expect(JSON.parse(said[0][1])).toEqual(DEVICE_SHADERS);
    expect(said[1]).toEqual(["", ""]);
    for (const s of Object.values(DEVICE_SHADERS)) expect(s.startsWith("#version 300 es\n")).toBe(true);
    // An extension has to be named before anything else of the shader.
    expect(DEVICE_SHADERS.fs_colour.split("\n")[1]).toMatch(/^#extension GL_OES_EGL_image_external_essl3/);
  });
});

describe("whether the device keeps up", () => {
  it("gives up after a while over the limit, not for a few slow pictures", () => {
    const m = new DeviceVideoMeter(60);
    expect(m.budget).toBe(12.5);
    expect(new DeviceVideoMeter(30).budget).toBe(25);
    m.start("shaders");
    for (let i = 0; i < 11; i++) expect(m.add([i * 10, 0, 20])).toBe(false);
    expect(m.add([110, 0, 3])).toBe(false);
    for (let i = 0; i < 11; i++) expect(m.add([120 + i * 10, 2, 20])).toBe(false);
    expect(m.add([240, 2, 20])).toBe(true);
  });

  it("counts over every start, and says it in one line", () => {
    const m = new DeviceVideoMeter(60);
    m.start("direct");
    m.start("direct");
    m.start("shaders");
    m.add([100, 3, 4]);
    m.add([200, 5, 6]);
    m.start("shaders");
    m.add([50, 1, 5]);
    m.start("direct");
    m.off = "too slow";
    expect(m.facts()).toEqual({
      path: "direct",
      switches: 2,
      drawn: 250,
      skipped: 6,
      ms: { timed: 3, median: 5, longest: 6, budget: 12.5 },
      off: "too slow",
      shots: { taken: 0, failed: 0 },
    });
    expect(deviceVideoLine(m.facts())).toBe(
      "straight from the decoder; changed 2 times; with the tools 250 pictures drawn and 6 skipped, 5 ms each (longest 6, 3 timed, limit 12.5); tools turned off: too slow; screenshots 0, failed 0",
    );
    expect(deviceVideoLine(new DeviceVideoMeter(60).facts())).toContain("none timed");
  });
});

describe("a screenshot", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const bridge = (answers: string[]) => ({ shoot: vi.fn(), shotTaken: () => answers.shift() ?? "" }) as unknown as AndroidVideoBridge;

  it("is a PNG once the app has it", async () => {
    const b = bridge(["", "", btoa("\x89PNG")]);
    const p = deviceShot(b);
    await vi.advanceTimersByTimeAsync(200);
    const blob = await p;
    expect(blob?.type).toBe("image/png");
    expect([...new Uint8Array(await blob!.arrayBuffer())]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(b.shoot).toHaveBeenCalledTimes(1);
  });

  it("is none when it failed, never came, or the app is an older one", async () => {
    const failed = deviceShot(bridge(["", "-"]));
    const never = deviceShot(bridge([]));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await failed).toBeNull();
    expect(await never).toBeNull();
    expect(await deviceShot({} as AndroidVideoBridge)).toBeNull();
  });
});

describe("a stream the Android device shows", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** A stream in the middle of its session, its bridge, and what was asked of both. */
  async function running(picture: PictureTools, answers: string[] = []) {
    const calls: string[] = [];
    const bridge = {
      supported: () => true,
      open: () => void calls.push("open"),
      close: () => void calls.push("close"),
      feed: () => '{"s":"ok"}',
      poll: () => answers.shift() ?? '{"s":"ok"}',
      place() {},
      black() {},
      tools: (p: string) => void calls.push(p ? `tools ${(JSON.parse(p) as DevicePlan).tone[0]}` : "no tools"),
    };
    vi.stubGlobal("document", {
      visibilityState: "visible",
      createElement: () => ({ dataset: {}, style: { setProperty() {} }, addEventListener() {}, getContext: () => null, isConnected: true }),
    });
    vi.stubGlobal("window", { PS5UploadVideo: bridge, addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout, clearInterval });
    const off: string[] = [];
    const s = new RemotePlayStream({
      host: "192.168.1.100",
      registKey: "00",
      rpKey: "00",
      width: 1920,
      height: 1080,
      fps: 60,
      picture,
      onPhase: () => {},
      onStats: () => {},
      onError: () => {},
      onPictureOff: (why) => void off.push(why),
      readPad: () => ({ buttons: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0 }),
    });
    const inner = s as unknown as { device: unknown; deviceVideo: DeviceVideoMeter; annexB: boolean; header: Uint8Array; codecChoice: string; openVideo(): void };
    inner.device = { stop() {} };
    inner.deviceVideo = new DeviceVideoMeter(60);
    inner.annexB = true;
    inner.codecChoice = "h264";
    inner.header = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0, 0x2a, 0, 0, 0, 1, 0x68, 1]);
    inner.openVideo();
    await vi.advanceTimersByTimeAsync(10);
    return { s, calls, off, meter: inner.deviceVideo };
  }

  it("goes straight from the decoder until a tool is on, and back a moment after the last is off", async () => {
    const { s, calls, meter } = await running(DEFAULT_PICTURE);
    expect(calls.splice(0)).toEqual(["no tools", "open"]);
    s.setPicture(tools({ brightness: 10 }));
    await vi.advanceTimersByTimeAsync(10);
    expect(calls.splice(0)).toEqual(["close", "tools 0.1", "open"]);
    expect(meter.path).toBe("shaders");
    // Another value, and a slider on its way past the middle: no new start.
    s.setPicture(tools({ brightness: 5 }));
    s.setPicture(DEFAULT_PICTURE);
    await vi.advanceTimersByTimeAsync(300);
    s.setPicture(tools({ brightness: -5 }));
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls.splice(0)).toEqual(["tools 0.05", "tools 0", "tools -0.05"]);
    s.setPicture(DEFAULT_PICTURE);
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls.splice(0)).toEqual(["tools 0", "close", "no tools", "open"]);
    expect(meter.facts()).toMatchObject({ path: "direct", switches: 2, off: null });
    s.stop();
  });

  it.each([
    ["an error with the tools on", ['{"s":"error","e":"no OpenGL ES 3","f":true}'], "device", "no OpenGL ES 3"],
    ["a device too slow for them", Array.from({ length: 12 }, (_, i) => `{"s":"ok","g":[${i * 10},0,30]}`), "slow", "30 ms a picture, more than the 12.5 ms there are"],
  ])("goes on without the tools after %s, and says so once", async (_, answers, why, reason) => {
    const { s, calls, off, meter } = await running(tools({ contrast: 10 }), answers);
    expect(calls.splice(0)).toEqual(["tools 0", "open"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.splice(0)).toEqual(["close", "no tools", "open"]);
    expect(off).toEqual([why]);
    expect(meter.off).toBe(reason);
    // For this session they stay off.
    s.setPicture(tools({ contrast: 20 }));
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toEqual([]);
    expect(off).toHaveLength(1);
    s.stop();
  });
});
