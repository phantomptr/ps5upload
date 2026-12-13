import { afterEach, describe, expect, it, vi } from "vitest";

import { handCode, readAnyCode, takeHandedCode, typedAnyCode } from "./anyCode";

describe("any code box", () => {
  it("tells a room code, a code from home and a link apart", () => {
    expect(readAnyCode(" k7p-2q9 ")).toEqual({ kind: "room", code: "K7P2Q9" });
    expect(readAnyCode("k7qxm 2pa9f")).toEqual({ kind: "self", code: "K7QXM2PA9F" });
    expect(readAnyCode("https://ps5upload.phantomptr.com/join/#i=00112233445566778899aabbccddeeff").kind).toBe("link");
    for (const junk of ["", "hello", "javascript:alert(1)", "K7P2Q", "K7QXM2PA9FF"]) expect(readAnyCode(junk)).toEqual({ kind: "none" });
  });
  it("groups what is typed as the kind it is getting to be, and leaves a link alone", () => {
    expect(typedAnyCode("k7")).toBe("K7");
    expect(typedAnyCode("k7p2q9")).toBe("K7P-2Q9");
    expect(typedAnyCode("k7p-2q9x")).toBe("K7P2Q-9X");
    expect(typedAnyCode("k7qxm2pa9f")).toBe("K7QXM-2PA9F");
    expect(typedAnyCode("https://a.example/join#i=x")).toBe("https://a.example/join#i=x");
  });
});

describe("a code handed to the page that takes it", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("once, and only for a moment", () => {
    const m = new Map<string, string>();
    vi.stubGlobal("sessionStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
    handCode("K7QXM2PA9F");
    expect(takeHandedCode()).toBe("K7QXM2PA9F");
    expect(takeHandedCode()).toBeNull();
    handCode("K7QXM2PA9F");
    expect(takeHandedCode(Date.now() + 61_000)).toBeNull();
    expect(m.size).toBe(0);
  });
});
