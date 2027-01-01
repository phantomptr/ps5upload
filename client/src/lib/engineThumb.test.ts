import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadEngineThumb } from "./engineThumb";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
const shot = (n: number) => ({ path: `/user/av_contents/photo/${n}.jpg`, size: 1000 + n, mtime: 1_798_000_000 });
const live = () => new AbortController().signal;

/** Each request the page sent, answered by hand. */
let asked: { url: URL; answer: (r: Response) => void }[] = [];

beforeEach(() => {
  asked = [];
  vi.stubGlobal("window", {});
  vi.stubGlobal("fetch", (url: string, o: { signal: AbortSignal }) =>
    new Promise<Response>((answer, fail) => {
      asked.push({ url: new URL(url), answer });
      o.signal.addEventListener("abort", () => fail(o.signal.reason));
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const phone = (on: boolean) =>
  vi.stubGlobal("navigator", { userAgent: on ? "Mozilla/5.0 (Linux; Android 16; Pixel 10) Mobile" : "Mozilla/5.0 (X11; Linux x86_64)" });
const settle = () => new Promise((r) => setTimeout(r, 0));
const picture = () => new Response(JPEG, { headers: { "content-type": "image/jpeg" } });

describe("previews from the engine", () => {
  it("asks for the capture as its list names it", async () => {
    phone(true);
    const got = loadEngineThumb("192.0.2.5", shot(1), live());
    expect(asked[0].url.pathname).toBe("/api/ps5/captures/thumb");
    expect(Object.fromEntries(asked[0].url.searchParams)).toEqual({
      addr: "192.0.2.5",
      path: "/user/av_contents/photo/1.jpg",
      size: "1001",
      mtime: "1798000000",
    });
    asked[0].answer(picture());
    expect(await got).toBeInstanceOf(Blob);
  });

  it.each([
    [true, 1],
    [false, 2],
  ])("loads a few at a time (phone: %s)", async (isPhone, most) => {
    phone(isPhone);
    const all = [1, 2, 3, 4].map((n) => loadEngineThumb("192.0.2.5", shot(n), live()));
    for (let done = 0; done < 4; done++) {
      await settle();
      expect(asked.length).toBe(Math.min(4, done + most));
      asked[done].answer(picture());
    }
    expect((await Promise.all(all)).every((b) => b instanceof Blob)).toBe(true);
  });

  it("drops what was scrolled away, waiting or running, and goes on with the rest", async () => {
    phone(true);
    const [running, waits] = [new AbortController(), new AbortController()];
    const a = loadEngineThumb("192.0.2.5", shot(1), running.signal).catch(() => "stopped");
    const b = loadEngineThumb("192.0.2.5", shot(2), waits.signal).catch(() => "stopped");
    const c = loadEngineThumb("192.0.2.5", shot(3), live());
    waits.abort();
    running.abort();
    expect([await a, await b]).toEqual(["stopped", "stopped"]);
    await settle();
    expect(asked.map((r) => r.url.searchParams.get("size"))).toEqual(["1001", "1003"]);
    asked[1].answer(picture());
    expect(await c).toBeInstanceOf(Blob);
  });

  it("tells no picture from a PS5 to ask again later", async () => {
    phone(true);
    const one = async (r: Response) => {
      const got = loadEngineThumb("192.0.2.5", shot(1), live());
      await settle();
      asked[asked.length - 1].answer(r);
      return got;
    };
    expect(await one(new Response(null, { status: 204 }))).toBe("none");
    expect(await one(new Response("{}", { status: 404 }))).toBe("none");
    expect(await one(new Response("{}", { status: 503 }))).toBe("later");
    // A JPEG XR that can't be decoded.
    expect(await one(new Response(new Uint8Array([0x49, 0x49, 0xbc, 1, 0, 0, 0, 0])))).toBe("none");
  });
});
