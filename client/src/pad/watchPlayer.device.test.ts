// #1358: a friend's game in the Android app on a PlayStation Portal, whose WebView has no H.264. The
// device decodes it (lib/androidVideo). In the page: e2e/join-room-portal.spec.ts.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { deviceVideoForGuests, FORCE_KEY } from "../lib/androidVideo";
import { makeWatchPlayer, MsePlayer, setDeviceVideo, WatchPlayer, WEBCODECS_FAILS_BEFORE_MSE, type DeviceVideo } from "./watchPlayer";

const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((b) => parseInt(b, 16)));
/** A real H.264 codec header (Annex B SPS + PPS, 1920x1080). */
const AVC = new Uint8Array([
  ...[0, 0, 0, 1, ...hex("6764002aacb200f0044fcb8088000003000800000303c078c19240")],
  ...[0, 0, 0, 1, ...hex("68ebc3cb22c0")],
]);
const KEY = new Uint8Array([0, 0, 0, 1, 0x65, 1, 2, 3]);
const msg = (kind: number, payload: Uint8Array) => new Uint8Array([kind, ...payload]).buffer;
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function fakeDevice() {
  const seen = { opened: [] as string[], fed: [] as Uint8Array[], stopped: 0, drawn: 0, fail: [] as (() => void)[] };
  const device: DeviceVideo = {
    open: (_canvas, init, { w, h }) => {
      seen.opened.push(`${w}x${h}`);
      seen.fail.push(() => init.error(new DOMException("no")));
      return {
        state: "configured",
        decodeQueueSize: 0,
        configure() {},
        close() {},
        decode: (c: unknown) => {
          seen.fed.push((c as { data: Uint8Array }).data);
          init.output({ displayWidth: w, displayHeight: h, close() {} } as unknown as VideoFrame);
        },
      } as unknown as VideoDecoder;
    },
    chunk: (type, timestamp, data) => ({ type, timestamp, data }) as unknown as EncodedVideoChunk,
    stop: () => void seen.stopped++,
  };
  return { device, seen };
}

let drawn = 0;
beforeEach(() => {
  drawn = 0;
  vi.stubGlobal("document", {
    createElement: () => ({ dataset: {}, style: {}, append() {}, addEventListener() {}, getContext: () => ({ drawImage: () => void drawn++ }) }),
  });
});
afterEach(() => {
  setDeviceVideo(() => null);
  vi.unstubAllGlobals();
});

it("the device gets the stream as it came, and its pictures are not drawn again", async () => {
  const { device, seen } = fakeDevice();
  setDeviceVideo(() => device);
  const p = makeWatchPlayer(() => {}, "player") as WatchPlayer;
  expect(p).toBeInstanceOf(WatchPlayer);
  p.onMessage(msg(0, AVC));
  await settle();
  expect(seen.opened).toEqual(["1920x1080"]);
  p.onMessage(msg(1, KEY));
  expect(seen.fed).toEqual([new Uint8Array([...AVC, ...KEY])]);
  expect(drawn).toBe(0);
  expect(p.stats.snapshot()).toMatchObject({ frames: 1, decoder: "native" });
  p.stop();
  expect(seen.stopped).toBe(1);
});

it("an H.265 stream is not the device's: said where the web view has none", async () => {
  const { device, seen } = fakeDevice();
  setDeviceVideo(() => device);
  const problems: unknown[] = [];
  const p = makeWatchPlayer((x) => problems.push(x), "player");
  p.setHevc(true);
  p.onMessage(msg(0, AVC));
  await settle();
  expect(seen.opened).toEqual([]);
  expect(problems).toEqual(["no_hevc"]);
});

it("a device decoder that never works is tried a few times, not for ever; a new stream tries again", async () => {
  const { device, seen } = fakeDevice();
  setDeviceVideo(() => device);
  const problems: unknown[] = [];
  const p = makeWatchPlayer((x) => problems.push(x), "player") as WatchPlayer;
  p.onMessage(msg(0, AVC));
  await settle();
  for (let i = 0; i < 10; i++) {
    seen.fail[seen.fail.length - 1]();
    await settle();
    p.onMessage(msg(1, new Uint8Array([0, 0, 0, 1, 0x41, 1])));
  }
  expect(seen.opened).toHaveLength(WEBCODECS_FAILS_BEFORE_MSE);
  expect(p.onMse).toBe(false);
  expect(problems[problems.length - 1]).toBe("decode");
  p.onMessage(msg(0, AVC));
  await settle();
  expect(seen.opened).toHaveLength(WEBCODECS_FAILS_BEFORE_MSE + 1);
});

it("only an app whose web view has no H.264 uses the device's", () => {
  expect(deviceVideoForGuests()).toBeNull();
  const store = new Map<string, string>();
  const localStorage = { getItem: (k: string) => store.get(k) ?? null };
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("window", { PS5UploadVideo: { supported: () => true, feed() {} }, localStorage });
  expect(deviceVideoForGuests()).not.toBeNull();
  let h264 = false;
  vi.stubGlobal("MediaSource", { isTypeSupported: () => h264 });
  expect(deviceVideoForGuests()).not.toBeNull();
  h264 = true;
  expect(deviceVideoForGuests()).toBeNull();
  store.set(FORCE_KEY, "1");
  expect(deviceVideoForGuests()).not.toBeNull();
});

it("without one, a page with no WebCodecs plays through the media player as before", () => {
  vi.stubGlobal("window", {});
  expect(makeWatchPlayer(() => {}, "player")).toBeInstanceOf(MsePlayer);
});
