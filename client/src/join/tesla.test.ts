import { describe, expect, it } from "vitest";

import { TESLA_RESUME_MS, barGone, isTesla, readTeslaReturn, teslaFullscreenUrl, teslaResume, teslaTripWanted, troubleLine } from "./tesla";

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
  it("the website's link names an address with nothing to encode; the fragment waits on the device", () => {
    const s = memStore();
    const link = teslaFullscreenUrl(PAGE + SECRET, s, 1000);
    expect(link).toBe("https://www.youtube.com/redirect?q=https://ps5upload.phantomptr.com/car/full/");
    // The secret is nowhere in the link.
    expect(link).not.toMatch(/s3cr3t|lobby|#|%/);
    expect(s.m.size).toBe(1);
  });

  it("the same from the car's home, My PS5 and a page with a language", () => {
    for (const p of ["https://a.example/car/", "https://a.example/me/", "https://a.example/join/?go=car&lang=de#step=me"])
      expect(teslaFullscreenUrl(p, memStore(), 0)).toBe("https://www.youtube.com/redirect?q=https://a.example/car/full/");
  });

  it("coming back puts the page and its fragment back, once", () => {
    const s = memStore();
    teslaFullscreenUrl(PAGE + SECRET, s, 1000);
    // (/car/full/ opens the join page so.)
    const back = `${PAGE}?go=car&resume=tesla`;
    expect(readTeslaReturn(back, s, 6000)).toEqual({ href: PAGE + SECRET, kept: true });
    expect(s.m.size).toBe(0);
    // Again, or in a view with storage of its own: nothing was kept, and it says so.
    expect(readTeslaReturn(back, s, 7000)).toEqual({ href: `${PAGE}?go=car`, kept: false });
    teslaFullscreenUrl("https://a.example/join/?go=me", s, 1000);
    expect(readTeslaReturn("https://a.example/join/?go=car&resume=tesla", s, 2000)).toEqual({ href: "https://a.example/join/?go=me", kept: true });
  });

  it("an older page's return (?resume=tesla, its fragment kept without a page) still works", () => {
    const s = memStore();
    s.setItem("ps5upload.join.tesla_resume", JSON.stringify({ frag: "#step=me", at: 0 }));
    expect(teslaResume("https://a.example/join/?go=car&resume=tesla", s, 10)).toBe("https://a.example/join/?go=car#step=me");
  });

  it("a kept fragment too old is not used, and is cleared", () => {
    const s = memStore();
    teslaFullscreenUrl(PAGE + SECRET, s, 1000);
    expect(teslaResume(`${PAGE}?resume=tesla`, s, 1000 + TESLA_RESUME_MS)).toBe(PAGE);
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
    const back = `${PAGE}?resume=tesla`;
    expect(teslaResume(back, null, 0)).toBe(PAGE);
    const s = memStore();
    s.setItem("ps5upload.join.tesla_resume", "not json");
    expect(teslaResume(back, s, 0)).toBe(PAGE);
    s.setItem("ps5upload.join.tesla_resume", JSON.stringify({ frag: "javascript:x", at: 0 }));
    expect(teslaResume(back, s, 0)).toBe(PAGE);
  });
});

describe("is the address bar gone?", () => {
  const at = (w: number, h: number, sw = 1920, sh = 1200) => ({ w, h, sw, sh });
  it("from the page's height against the screen's", () => {
    expect(barGone(at(1920, 1200))).toBe(true);
    expect(barGone(at(1920, 1180))).toBe(true);
    expect(barGone(at(1920, 1120))).toBe(false);
    expect(barGone(at(1180, 919))).toBe(false);
  });
  it("or from how much it grew, where the car keeps a bar of its own", () => {
    expect(barGone(at(1920, 1110), at(1920, 1040))).toBe(true);
    expect(barGone(at(1920, 1120), at(1920, 1120))).toBe(false);
    expect(barGone(at(1920, 1125), at(1920, 1120))).toBe(false);
  });
  it("says so when the sizes tell nothing", () => {
    expect(barGone(at(1920, 1120, 0, 0))).toBeNull();
    expect(barGone(at(2400, 1400))).toBeNull();
    expect(barGone(at(0, 0))).toBeNull();
  });
  it("the YouTube way is offered only in a Tesla whose bar is there", () => {
    const tesla = "Mozilla/5.0 Chrome/136.0 Safari/537.36 Tesla/2026.26";
    expect(teslaTripWanted(tesla, at(1920, 1120))).toBe(true);
    expect(teslaTripWanted(tesla, at(1920, 1200))).toBe(false);
    expect(teslaTripWanted("Mozilla/5.0 Chrome/136.0", at(1920, 1120))).toBe(false);
  });
  it("the line for a photo has sizes and what happened, nothing of the person", () => {
    expect(troubleLine(at(1920, 1120), { kept: false }, "13.1.36")).toBe("full:- · back:yes · kept:no · page:1920x1120 · screen:1920x1200 · bar:there · v13.1.36");
  });
});
