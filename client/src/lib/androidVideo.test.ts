// The page's part in e2e/remote-play-android-video.spec.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AndroidVideoDecoder, androidDecodesAvc, deviceChunk, deviceVideoForGuests, pictureIn, toBase64, type AndroidVideoBridge } from "./androidVideo";

function fakeBridge(answers: string[] = []) {
  const calls: string[] = [];
  const next = () => answers.shift() ?? '{"s":"ok"}';
  const b: AndroidVideoBridge = {
    supported: (w, h) => w <= 1920 && h <= 1080,
    open: (w, h, fps) => void calls.push(`open ${w}x${h}@${fps}`),
    feed: (data, t, key) => {
      calls.push(`feed ${atob(data).length} ${t} ${key}`);
      return next();
    },
    poll: () => next(),
    place: (x, y, w, h) => void calls.push(`place ${x},${y} ${w}x${h}`),
    black: (on) => void calls.push(`black ${on}`),
    close: () => void calls.push("close"),
  };
  return { b, calls };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the Android device's decoder", () => {
  it("is there only with the app's bridge, for sizes it takes", () => {
    expect(androidDecodesAvc(1280, 720)).toBe(false);
    vi.stubGlobal("window", { PS5UploadVideo: fakeBridge().b });
    expect(androidDecodesAvc(1920, 1080)).toBe(true);
    expect(androidDecodesAvc(3840, 2160)).toBe(false);
  });

  it("behaves as a VideoDecoder: fed in order, pictures by their time, its size as it says", () => {
    const { b, calls } = fakeBridge(['{"s":"ok","q":2}', '{"s":"ok","q":1,"t":[10],"w":1920,"h":1080}', '{"s":"ok","t":[20]}']);
    const got: [number, number, number][] = [];
    const d = new AndroidVideoDecoder(
      { output: (f) => got.push([f.timestamp, f.displayWidth, f.displayHeight]), error: () => expect.fail("no error") },
      { width: 1280, height: 720, fps: 60 },
      b,
    );
    d.decode(deviceChunk("key", 10, new Uint8Array(5)));
    expect(calls).toEqual([]);
    d.configure();
    expect(d.state).toBe("configured");
    d.decode(deviceChunk("key", 10, new Uint8Array(70_000).fill(200)));
    expect(d.decodeQueueSize).toBe(2);
    d.decode(deviceChunk("delta", 20, new Uint8Array(3)));
    // The last picture is heard of though nothing more is fed.
    vi.advanceTimersByTime(60);
    expect(got).toEqual([
      [10, 1920, 1080],
      [20, 1920, 1080],
    ]);
    d.close();
    d.close();
    expect(d.state).toBe("closed");
    expect(calls).toEqual(["open 1280x720@60", "feed 70000 10 true", "feed 3 20 false", "close"]);
  });

  it.each([
    ['{"s":"error","e":"codec died"}', "codec died"],
    ['{"s":"restart"}', "surface was made again"],
    ["<html>", "not an answer"],
  ])("ends with an error the stream starts over from: %s", (answer, says) => {
    const { b, calls } = fakeBridge([answer]);
    const errors: string[] = [];
    const d = new AndroidVideoDecoder({ output: () => {}, error: (e) => errors.push(e.message) }, { width: 1280, height: 720, fps: 60 }, b);
    d.configure();
    d.decode(deviceChunk("key", 10, new Uint8Array(5)));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(says);
    expect(d.state).toBe("closed");
    expect(calls[calls.length - 1]).toBe("close");
    vi.advanceTimersByTime(500);
    expect(errors).toHaveLength(1);
  });

  it("draws a friend's game without picture tools, whatever was set before", () => {
    const { b, calls } = fakeBridge();
    b.tools = (plan) => void calls.push(`tools "${plan}"`);
    vi.stubGlobal("window", { PS5UploadVideo: b, addEventListener() {}, removeEventListener() {} });
    const d = deviceVideoForGuests()!;
    const canvas = { isConnected: false } as unknown as HTMLCanvasElement;
    const v = d.open(canvas, { output: () => {}, error: () => {} }, { w: 1280, h: 720 } as never);
    v.configure({ codec: "avc1.640028" });
    expect(calls.filter((c) => /tools|open/.test(c))).toEqual(['tools ""', "open 1280x720@60"]);
    v.close();
    d.stop();
  });

  it("hands bytes over unchanged", () => {
    const all = Uint8Array.from({ length: 100_000 }, (_, i) => i % 256);
    expect(Uint8Array.from(atob(toBase64(all)), (c) => c.charCodeAt(0))).toEqual(all);
  });
});

describe("the picture in the canvas's box", () => {
  const box = { left: 10, top: 20, width: 1280, height: 900 } as DOMRect;
  it.each([
    ["fill", 16 / 9, [10, 20, 1280, 900]],
    ["contain", 16 / 9, [10, 110, 1280, 720]],
    ["contain", 1, [200, 20, 900, 900]],
    ["cover", 16 / 9, [-150, 20, 1600, 900]],
    ["contain", 0, [10, 20, 1280, 900]],
  ])("%s, shape %d", (fit, shape, want) => {
    const r = pictureIn(box, fit, shape);
    expect([r.left, r.top, r.width, r.height].map(Math.round)).toEqual(want);
  });
});
