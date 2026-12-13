import { describe, expect, it } from "vitest";

import { TESLA_RESUME_MS, isTesla, teslaFullscreenUrl, teslaResume } from "./tesla";

function memStore() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

const PAGE = "https://ps5upload.phantomptr.com/join/";
const SECRET = "#lobby=AbCdEf012345&hub=hub.example.com&k=s3cr3t-k3y&n=Tesla%20Room";

describe("the Tesla browser", () => {
  it("is told by its user agent", () => {
    expect(isTesla("Mozilla/5.0 (X11; GNU/Linux) AppleWebKit/537.36 (KHTML, like Gecko) Chromium/108.0 Chrome/108.0 Safari/537.36 Tesla/2026.26")).toBe(true);
    expect(isTesla("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36")).toBe(false);
    expect(isTesla("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1")).toBe(false);
    expect(isTesla("")).toBe(false);
  });
});

describe("Full screen in a Tesla: out through YouTube and back", () => {
  it("the YouTube link carries the page without its fragment; the fragment waits on the device", () => {
    const s = memStore();
    const link = teslaFullscreenUrl(PAGE + SECRET, s, 1000);
    expect(link.startsWith("https://www.youtube.com/redirect?q=")).toBe(true);
    // The secret is nowhere in the link, raw or encoded.
    expect(link).not.toContain("s3cr3t");
    expect(link).not.toContain("lobby");
    expect(link).not.toContain("%23");
    expect(decodeURIComponent(link)).not.toContain("#");
    const back = new URL(link).searchParams.get("q")!;
    expect(back).toBe(`${PAGE}?resume=tesla`);
    expect(s.m.size).toBe(1);
  });

  it("coming back puts the fragment back, once", () => {
    const s = memStore();
    const back = new URL(teslaFullscreenUrl(PAGE + SECRET, s, 1000)).searchParams.get("q")!;
    expect(teslaResume(back, s, 1000 + 5000)).toBe(PAGE + SECRET);
    // Cleared after use: a second visit to the same address gets nothing.
    expect(s.m.size).toBe(0);
    expect(teslaResume(back, s, 1000 + 6000)).toBe(PAGE);
  });

  it("a kept fragment too old is not used, and is cleared", () => {
    const s = memStore();
    const back = new URL(teslaFullscreenUrl(PAGE + SECRET, s, 1000)).searchParams.get("q")!;
    expect(teslaResume(back, s, 1000 + TESLA_RESUME_MS)).toBe(PAGE);
    expect(s.m.size).toBe(0);
  });

  it("keeps the page's own query, and a page not coming back is left alone", () => {
    const s = memStore();
    const link = teslaFullscreenUrl("http://192.168.1.20:19113/join?x=1#i=abc&fp=def", s, 0);
    const back = new URL(link).searchParams.get("q")!;
    expect(back).toBe("http://192.168.1.20:19113/join?x=1&resume=tesla");
    expect(teslaResume(back, s, 10)).toBe("http://192.168.1.20:19113/join?x=1#i=abc&fp=def");
    expect(teslaResume(PAGE + SECRET, memStore(), 0)).toBeNull();
  });

  it("no storage, or something odd in it: the page goes on without a fragment", () => {
    const link = teslaFullscreenUrl(PAGE + SECRET, null, 0);
    expect(link).not.toContain("s3cr3t");
    const back = new URL(link).searchParams.get("q")!;
    expect(teslaResume(back, null, 0)).toBe(PAGE);
    const s = memStore();
    s.setItem("ps5upload.join.tesla_resume", "not json");
    expect(teslaResume(back, s, 0)).toBe(PAGE);
    s.setItem("ps5upload.join.tesla_resume", JSON.stringify({ frag: "javascript:x", at: 0 }));
    expect(teslaResume(back, s, 0)).toBe(PAGE);
  });
});
