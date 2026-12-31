import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PICTURE } from "./rpPicture";

vi.mock("./mediaProbe", () => ({ probeWebgl2: () => ({ ok: true, vendor: "", renderer: "" }) }));
const { RemotePlayStream } = await import("./remotePlayStream");
const store = new Map<string, string>();
const localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
afterEach(() => {
  store.clear();
  vi.unstubAllGlobals();
});

/** A stream that draws with a stand-in for the graphics pass: the test says when the chip is done. */
function stream(enhance: "smart" | "fsr" | "off", extra: { auto?: boolean } = {}) {
  vi.stubGlobal("document", {
    createElement: () => ({
      dataset: {},
      style: { setProperty() {} },
      addEventListener() {},
      getContext: () => null,
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
      ownerDocument: { visibilityState: "visible", defaultView: { devicePixelRatio: 2, screen: { width: 1920, height: 1080 } } },
    }),
  });
  vi.stubGlobal("window", { localStorage, addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout });
  const said: string[] = [];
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
    onPictureOff: (why) => said.push(why),
    readPad: () => ({ buttons: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0 }),
  });
  s.setPicture({ ...DEFAULT_PICTURE, enhance, ...extra });
  const drawn: Array<{ n: number; enhance: string }> = [];
  let done: ((ms: number | null) => void) | null = null;
  const pass = {
    chip: "Test GPU",
    begin() {},
    lost: false,
    netState: "ready",
    netError: "",
    drewNet: true,
    setNetwork() {},
    release() {},
    get busy() {
      return done !== null;
    },
    watch(_from: number, then: (ms: number | null) => void) {
      done = then;
    },
    render(f: { n: number }, w: number, h: number, p: { enhance: string }, to: { w: number; h: number } | null) {
      drawn.push({ n: f.n, enhance: p.enhance });
      pass.drewNet = p.enhance === "smart";
      return to ?? { w, h };
    },
  };
  const inner = s as unknown as { drawer: unknown; boxCss: unknown; pace: { work: number }; warmed: boolean; triedAt: number; tryNext(pace: unknown, work: number, ms: number | null): void; drawFrame(f: unknown): void };
  inner.drawer = { kind: "gl", pass };
  inner.boxCss = { w: 1920, h: 1080 };
  const closed: number[] = [];
  const frame = (n: number) => inner.drawFrame({ n, displayWidth: 1920, displayHeight: 1080, format: "BGRA", close: () => closed.push(n) });
  const finish = (ms: number) => {
    const d = done;
    done = null;
    d?.(ms);
  };
  return { frame, finish, drawn, closed, said, inner };
}

describe("upscaling never lets pictures queue up", () => {
  it("draws the newest picture when the chip is free again, and drops the ones before it", () => {
    const { frame, finish, drawn, closed } = stream("smart");
    frame(1);
    frame(2);
    frame(3); // 2 is late now: a newer one is here
    expect(drawn.map((d) => d.n)).toEqual([1]);
    expect(closed).toEqual([1, 2]);
    finish(5);
    expect(drawn.map((d) => d.n)).toEqual([1, 3]);
    finish(5);
    frame(4);
    expect(drawn.map((d) => d.n)).toEqual([1, 3, 4]);
    expect(closed).toEqual([1, 2, 3, 4]);
  });

  it("a picture without upscaling never waits", () => {
    const { frame, drawn } = stream("off");
    for (let n = 1; n <= 4; n++) frame(n);
    expect(drawn.map((d) => d.n)).toEqual([1, 2, 3, 4]);
  });

  it("goes to FSR 1 and says so once when the network takes too long", () => {
    const { frame, finish, drawn, said } = stream("smart");
    for (let n = 1; n <= 260; n++) {
      frame(n);
      finish(13);
    }
    expect(drawn[0].enhance).toBe("smart");
    expect(drawn[drawn.length - 1].enhance).toBe("fsr");
    expect(said).toEqual(["lighter"]);
  });

  it("starts with what this device had time for the last time, and keeps what it finds", () => {
    const slow = stream("smart");
    for (let n = 1; n <= 260; n++) {
      slow.frame(n);
      slow.finish(13);
    }
    const next = stream("smart");
    next.frame(1);
    expect(next.drawn[0].enhance).toBe("fsr");
    expect(next.said).toEqual([]);
  });

  it("a trial in which nothing could be timed ends without a result", () => {
    const { inner } = stream("smart");
    inner.triedAt = performance.now() - 700; // the page was held up all that time
    inner.tryNext(inner.pace, 3, null);
    expect(inner.warmed).toBe(false); // a little longer
    inner.triedAt = performance.now() - 5000;
    inner.tryNext(inner.pace, 3, null);
    expect(inner.warmed).toBe(true);
    expect(inner.pace.work).toBe(3); // found while playing
    expect(store.size).toBe(0);
  });

  it("what nobody chose does not upscale before the chip was timed", () => {
    const { frame, drawn } = stream("smart", { auto: true });
    frame(1);
    frame(2);
    expect(drawn.map((d) => d.enhance)).toEqual(["off", "off"]);
  });
});
