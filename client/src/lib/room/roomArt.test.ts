import { describe, expect, it } from "vitest";

import { fetchArt, readArt, type RoomsSource } from "./hubRooms";
import { artBook, artImage, decodeArt } from "./roomArt";
import { readCard } from "./rooms";

// Codes made by the engine's encoder (engine room_art.rs pins the same ones): a flat picture of
// (200, 30, 40), and two 512 x 512 gradients with a bright spot, top left to bottom right:
// (220, 40, 30) → (20, 30, 160) and (30, 160, 90) → (200, 200, 40).
const FLAT = "AVJo1ACIiIiIiIiIiIiIiIiIiIiIiIiI";
const RED_TO_BLUE = "AUmQpiLXZ4yXd2abdpmZKHKIiH6J6IiJ";
const GREEN_TO_YELLOW = "AZlRaRFXRoOXZ1SsVZmZ6J6IiJKHKIiH";

/** The engine test's picture, in whole numbers as there. */
function cover(w: number, h: number, a: number[], b: number[]): number[][] {
  const out: number[][] = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const num = x + y;
      const den = w + h;
      const dx = Math.floor((x * 100) / w) - 30;
      const dy = Math.floor((y * 100) / h) - 40;
      const blob = Math.max(0, 60 - Math.floor((dx * dx + dy * dy) / 10));
      out.push([0, 1, 2].map((i) => Math.max(0, Math.min(255, Math.floor((a[i] * (den - num) + b[i] * num) / den) + blob))));
    }
  }
  return out;
}
const mean = (px: number[][]): number[] => [0, 1, 2].map((i) => px.reduce((s, p) => s + p[i], 0) / px.length);
const pixels = (rgb: Uint8Array): number[][] => Array.from({ length: rgb.length / 3 }, (_, i) => [rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]]);

/** A small generator: the same "random" bytes on every run. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s >>> 24;
  };
}
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function b64url(bytes: number[]): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    s += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    if (i + 1 < bytes.length) s += B64[(n >> 6) & 63];
    if (i + 2 < bytes.length) s += B64[n & 63];
  }
  return s;
}

describe("a cover's blur code", () => {
  it("decodes to the picture's colours", () => {
    const flat = decodeArt(FLAT)!;
    expect(flat.length).toBe(32 * 32 * 3);
    for (const p of pixels(flat)) {
      expect(Math.abs(p[0] - 200)).toBeLessThanOrEqual(3);
      expect(Math.abs(p[1] - 30)).toBeLessThanOrEqual(3);
      expect(Math.abs(p[2] - 40)).toBeLessThanOrEqual(3);
    }
    for (const [code, a, b] of [
      [RED_TO_BLUE, [220, 40, 30], [20, 30, 160]],
      [GREEN_TO_YELLOW, [30, 160, 90], [200, 200, 40]],
    ] as const) {
      const px = pixels(decodeArt(code)!);
      const got = mean(px);
      const want = mean(cover(512, 512, [...a], [...b]));
      for (let i = 0; i < 3; i++) expect(Math.abs(got[i] - want[i])).toBeLessThanOrEqual(6);
      // The shape too: the top left is nearer the first colour than the bottom right is.
      const far = (p: number[], c: readonly number[]) => p.reduce((s, v, i) => s + Math.abs(v - c[i]), 0);
      const [tl, br] = [px[32 + 1], px[32 * 32 - 32 - 2]];
      expect(far(tl, a)).toBeLessThan(far(br, a));
      expect(far(br, b)).toBeLessThan(far(tl, b));
    }
    // The same code, the same picture.
    expect(decodeArt(RED_TO_BLUE)).toEqual(decodeArt(RED_TO_BLUE));
    expect(decodeArt(RED_TO_BLUE)).not.toEqual(decodeArt(GREEN_TO_YELLOW));
  });

  it("takes any bytes: a picture of the fixed size, or none, never an error", () => {
    const next = rng(42);
    for (let len = 0; len <= 36; len++) {
      for (let n = 0; n < 60; n++) {
        const bytes = Array.from({ length: len }, () => next());
        const out = decodeArt(b64url(bytes));
        if (len === 24 && bytes[0] === 1) expect(out?.length).toBe(32 * 32 * 3);
        else expect(out).toBeNull();
        if (len === 24) {
          bytes[0] = 1;
          const rgb = decodeArt(b64url(bytes))!;
          expect(rgb.length).toBe(32 * 32 * 3);
          expect(rgb.every((v) => v >= 0 && v <= 255)).toBe(true);
        }
      }
    }
    // Cut short, one character at a time.
    for (let i = 0; i < RED_TO_BLUE.length; i++) expect(decodeArt(RED_TO_BLUE.slice(0, i))).toBeNull();
    // Every extreme: all ones, all zeros after the format byte.
    expect(decodeArt(b64url([1, ...Array(23).fill(255)]))?.length).toBe(3072);
    expect(decodeArt(b64url([1, ...Array(23).fill(0)]))?.length).toBe(3072);
    expect(decodeArt(b64url(Array(24).fill(255)))).toBeNull();
    // Things that are not codes at all.
    for (const bad of [null, undefined, 7, {}, [], "", "====", "AVJo1ACIiIiIiIiIiIiIiIiIiIiIiII=", "AVJo1ACIiIiIiIiIiIiIiIiIiIiIiI+/", "<img src=x onerror=alert(1)>", "data:image/png;base64,AAAA", "a".repeat(5000), "AVJo1ACIiIiIiIiIiIiIiIiIiIiIiIiI\n", "ＡVJo1ACIiIiIiIiIiIiIiIiIiIiIiIiI"]) {
      expect(() => decodeArt(bad)).not.toThrow();
      expect(decodeArt(bad)).toBeNull();
      expect(artImage(bad)).toBeNull();
    }
  });

  it("is drawn as a picture made here, never from the code's own text", () => {
    const url = artImage(RED_TO_BLUE)!;
    expect(url.startsWith("data:image/bmp;base64,")).toBe(true);
    expect(url).not.toContain(RED_TO_BLUE);
    const bin = atob(url.slice(url.indexOf(",") + 1));
    // A 24-bit 32 x 32 BMP: 54 bytes of header and the pixels, nothing else.
    expect(bin.length).toBe(54 + 32 * 32 * 3);
    expect(bin.slice(0, 2)).toBe("BM");
    const le = (at: number, n: number) => Array.from({ length: n }, (_, i) => bin.charCodeAt(at + i) << (8 * i)).reduce((a, b) => a | b, 0);
    expect([le(2, 4), le(10, 4), le(14, 4), le(18, 4), le(22, 4), le(26, 2), le(28, 2), le(30, 4)]).toEqual([3126, 54, 40, 32, 32, 1, 24, 0]);
    // The last row of the file is the top row of the picture, blue first.
    const rgb = decodeArt(RED_TO_BLUE)!;
    const at = 54 + 31 * 32 * 3;
    expect([bin.charCodeAt(at + 2), bin.charCodeAt(at + 1), bin.charCodeAt(at)]).toEqual([rgb[0], rgb[1], rgb[2]]);
    expect(artImage(RED_TO_BLUE)).toBe(url);
    expect(artImage(FLAT)).not.toBe(url);
  });
});

const res = (status: number, body: unknown) => ({ status, json: async () => body, headers: new Headers() }) as unknown as Response;
const ID_A = "AAAAAAAAAA";
const ID_B = "BBBBBBBB-_";
const ID_C = "CCCCCCCCCC";
const hub: RoomsSource = { base: "https://hub.example", viaEngine: false };

/** A hub that knows some codes, and counts what it is asked. */
function fakeHub(known: Record<string, string>) {
  const asked: string[] = [];
  const fetchImpl = async (u: RequestInfo | URL) => {
    const url = String(u);
    asked.push(url);
    const ids = (new URL(url).searchParams.get("i") ?? "").split(",");
    return res(200, { art: Object.fromEntries(ids.filter((id) => known[id]).map((id) => [id, known[id]])) });
  };
  return { asked, fetchImpl };
}

function memory(start: string | null = null) {
  const box = { text: start, writes: 0 };
  return {
    box,
    deps: {
      read: () => box.text,
      write: (t: string) => {
        box.text = t;
        box.writes++;
      },
    },
  };
}

describe("the covers a device knows", () => {
  it("reads the list's art id and the hub's answer, and only those shapes", () => {
    const card = { room: "A".repeat(22), name: "Couch", slots: [1, 4] };
    expect(readCard({ ...card, art: ID_A })?.art).toBe(ID_A);
    // An older hub sends none; anything else is not an id.
    expect(readCard(card)?.art).toBeNull();
    for (const bad of ["short", "A".repeat(11), "AAAA AAAAA", "AAAAAAAAA/", 7, null, { id: ID_A }, RED_TO_BLUE]) expect(readCard({ ...card, art: bad })?.art).toBeNull();
    expect(readArt({ art: { [ID_A]: RED_TO_BLUE, [ID_B]: FLAT } })).toEqual({ [ID_A]: RED_TO_BLUE, [ID_B]: FLAT });
    expect(readArt({ art: { [ID_A]: "<b>", bad: FLAT, [ID_B]: 7, [ID_C]: "A".repeat(49), __proto__: FLAT } })).toEqual({});
    for (const bad of [null, 7, "x", [], {}, { art: null }, { art: [RED_TO_BLUE] }, { art: "x" }]) expect(readArt(bad)).toEqual({});
    const many = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`A${String(i).padStart(9, "0")}`, FLAT]));
    expect(Object.keys(readArt({ art: many })).length).toBe(64);
  });

  it("asks the hub once for the ids it lacks, and never for ids it keeps", async () => {
    const h = fakeHub({ [ID_A]: RED_TO_BLUE, [ID_B]: FLAT });
    const m = memory();
    const book = artBook(m.deps);
    expect(book.code(ID_A)).toBeNull();
    // A list with three covers (one twice) and cards without: one ask, for the three ids.
    expect(await book.load(hub, [ID_A, null, ID_B, ID_A, undefined, ID_C, "not an id"], h)).toEqual({ [ID_A]: RED_TO_BLUE, [ID_B]: FLAT });
    expect(h.asked).toEqual([`https://hub.example/rooms/art?i=${ID_A},${ID_B},${ID_C}`]);
    expect(book.code(ID_A)).toBe(RED_TO_BLUE);
    // The same list again (a refresh): no ask at all. The id the hub didn't have is not asked
    // about again so soon.
    expect(await book.load(hub, [ID_A, ID_B, ID_C], h)).toEqual({ [ID_A]: RED_TO_BLUE, [ID_B]: FLAT });
    expect(h.asked.length).toBe(1);
    // No covers in the list: no ask.
    expect(await book.load(hub, [null, undefined], h)).toEqual({});
    expect(await book.load(hub, [], h)).toEqual({});
    expect(h.asked.length).toBe(1);
    // Kept across visits: a new page with the same storage asks nothing.
    const again = artBook(m.deps);
    expect(again.code(ID_B)).toBe(FLAT);
    expect(await again.load(hub, [ID_A, ID_B], h)).toEqual({ [ID_A]: RED_TO_BLUE, [ID_B]: FLAT });
    expect(h.asked.length).toBe(1);
    expect(m.box.writes).toBe(1);
  });

  it("asks again later for an id the hub didn't have", async () => {
    const known: Record<string, string> = {};
    const h = fakeHub(known);
    let t = 1_000_000;
    const book = artBook({ ...memory().deps, now: () => t });
    expect(await book.load(hub, [ID_A], h)).toEqual({});
    known[ID_A] = FLAT;
    t += 60_000;
    expect(await book.load(hub, [ID_A], h)).toEqual({});
    expect(h.asked.length).toBe(1);
    t += 10 * 60_000;
    expect(await book.load(hub, [ID_A], h)).toEqual({ [ID_A]: FLAT });
    expect(h.asked.length).toBe(2);
  });

  it("falls back to the letter quietly on a hub without the lookup, and stops asking", async () => {
    const asked: string[] = [];
    const old = async (u: RequestInfo | URL) => {
      asked.push(String(u));
      return res(404, null);
    };
    const book = artBook(memory().deps);
    expect(await fetchArt(hub, [ID_A], { fetchImpl: old })).toBe("old_hub");
    expect(await book.load(hub, [ID_A], { fetchImpl: old })).toEqual({});
    expect(await book.load(hub, [ID_B], { fetchImpl: old })).toEqual({});
    expect(await book.load(hub, [ID_A, ID_B, ID_C], { fetchImpl: old })).toEqual({});
    expect(asked.length).toBe(2);
    // No answer, a refusal, a hub error, an answer that is not one: no picture, no error, one ask.
    for (const f of [async () => Promise.reject(new Error("down")), async () => res(429, { why: "slow_down" }), async () => res(403, null), async () => res(500, null), async () => res(200, "<html>"), async () => res(200, { art: { [ID_A]: "<svg onload=x>" } })]) {
      let n = 0;
      const b = artBook(memory().deps);
      const fetchImpl = async () => {
        n++;
        return f();
      };
      expect(await b.load(hub, [ID_A], { fetchImpl, wait: async () => {} })).toEqual({});
      expect(n).toBe(1);
      expect(b.code(ID_A)).toBeNull();
    }
  });

  it("goes through the engine in the apps, and to the hub itself when the engine can't", async () => {
    const asked: string[] = [];
    const engine: RoomsSource = { base: "http://127.0.0.1:19113", viaEngine: true, fallback: hub };
    const via = (engineAnswer: () => Response | Promise<Response>) => async (u: RequestInfo | URL) => {
      asked.push(String(u));
      return String(u).startsWith("https://hub.example") ? res(200, { art: { [ID_A]: FLAT } }) : engineAnswer();
    };
    expect(await fetchArt(engine, [ID_A, "bad id", ID_A], { fetchImpl: via(() => res(200, { art: { [ID_A]: RED_TO_BLUE } })) })).toEqual({ [ID_A]: RED_TO_BLUE });
    expect(asked).toEqual([`http://127.0.0.1:19113/api/join/rooms/art?i=${ID_A}`]);
    // The engine can't reach the hub, isn't there, or is from before the lookup: the hub itself.
    for (const answer of [() => res(502, { error: "hub" }), () => Promise.reject(new Error("no engine")), () => res(404, null)]) {
      asked.length = 0;
      expect(await fetchArt(engine, [ID_A], { fetchImpl: via(answer) })).toEqual({ [ID_A]: FLAT });
      expect(asked).toEqual([`http://127.0.0.1:19113/api/join/rooms/art?i=${ID_A}`, `https://hub.example/rooms/art?i=${ID_A}`]);
    }
    // A custom hub (no fallback) without the lookup: the letter.
    expect(await fetchArt({ base: "http://127.0.0.1:19113", viaEngine: true }, [ID_A], { fetchImpl: async () => res(404, null) })).toBe("old_hub");
    // Nothing to ask: no request.
    asked.length = 0;
    expect(await fetchArt(engine, ["nope"], { fetchImpl: via(() => res(200, {})) })).toEqual({});
    expect(asked).toEqual([]);
    // At most 64 ids in one ask.
    const many = Array.from({ length: 100 }, (_, i) => `A${String(i).padStart(9, "0")}`);
    await fetchArt(hub, many, { fetchImpl: via(() => res(200, {})) });
    expect(new URL(asked[0]).searchParams.get("i")!.split(",").length).toBe(64);
  });

  it("keeps a few hundred codes at most and survives storage that is broken or full", async () => {
    const m = memory();
    const book = artBook(m.deps);
    const ids = Array.from({ length: 340 }, (_, i) => `B${String(i).padStart(9, "0")}`);
    for (let i = 0; i < ids.length; i += 34) {
      const part = ids.slice(i, i + 34);
      await book.load(hub, part, fakeHub(Object.fromEntries(part.map((id) => [id, FLAT]))));
    }
    const kept = JSON.parse(m.box.text!) as [string, string][];
    expect(kept.length).toBe(300);
    // The oldest went first.
    expect(kept[0][0]).toBe(ids[40]);
    expect(book.code(ids[0])).toBeNull();
    expect(book.code(ids[339])).toBe(FLAT);
    // What was kept is checked when it is read back: only ids and codes survive.
    const dirty = JSON.stringify([[ID_A, FLAT], ["bad", FLAT], [ID_B, "<script>"], [ID_C], "x", null, [ID_C, 7]]);
    const back = artBook(memory(dirty).deps);
    expect(back.code(ID_A)).toBe(FLAT);
    expect(back.code(ID_B)).toBeNull();
    expect(back.code(ID_C)).toBeNull();
    for (const text of ["{not json", '{"a":1}', "null", "7", ""]) expect(artBook(memory(text).deps).code(ID_A)).toBeNull();
    // Storage that throws: the codes still show for this visit.
    const h = fakeHub({ [ID_A]: FLAT });
    const broken = artBook({
      read: () => {
        throw new Error("no storage");
      },
      write: () => {
        throw new Error("full");
      },
    });
    expect(await broken.load(hub, [ID_A], h)).toEqual({ [ID_A]: FLAT });
    expect(broken.code(ID_A)).toBe(FLAT);
  });
});
