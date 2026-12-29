import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { canShareCaptures, canSharePicture, captureUrl, pictureName, shareClip, viewsThroughEngine } from "./captureView";

const ANDROID = "Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36";
const LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 Safari/605.1.15";

function device(userAgent: string, app: boolean) {
  vi.stubGlobal("navigator", { userAgent });
  vi.stubGlobal("window", app ? { isTauri: true } : {});
  vi.stubGlobal("document", { visibilityState: "visible" });
}

beforeEach(() => invoke.mockReset());
afterEach(() => vi.unstubAllGlobals());

describe("captures on a phone", () => {
  it("only the desktop app shows a downloaded copy, and only the phone apps have the share sheet", () => {
    device(LINUX, true);
    expect([viewsThroughEngine(), canShareCaptures()]).toEqual([false, false]);
    device(ANDROID, true);
    expect([viewsThroughEngine(), canShareCaptures()]).toEqual([true, true]);
    for (const ua of [ANDROID, LINUX]) {
      device(ua, false);
      expect([viewsThroughEngine(), canShareCaptures()]).toEqual([true, false]);
      // A browser without navigator.share (any page over plain http) gets no Share button.
      expect(canSharePicture(new File(["x"], "a.jpg", { type: "image/jpeg" }))).toBe(false);
    }
  });

  it("asks for the capture under its own media type", () => {
    device(ANDROID, true);
    const url = new URL(captureUrl("192.0.2.5", "/user/av_contents/video/a b.webm"));
    expect(url.pathname).toBe("/api/ps5/fs/get");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      addr: "192.0.2.5",
      path: "/user/av_contents/video/a b.webm",
      inline: "1",
    });
  });

  it("names a decoded screenshot as the JPEG it is", () => {
    expect(pictureName("20261028_005931.jxr")).toBe("20261028_005931.jpg");
    expect(pictureName("20261028_005931.jxr.jxr")).toBe("20261028_005931.jpg");
    expect(pictureName("20261028_005931.jpg")).toBe("20261028_005931.jpg");
    expect(pictureName("20261028_005931.png")).toBe("20261028_005931.png");
  });
});

describe("sharing a clip", () => {
  const at = { x: 10, y: 20 };
  beforeEach(() => {
    device(ANDROID, true);
    invoke.mockImplementation(async (cmd: string) => (cmd === "share_sheet_dir" ? "/cache/share/1" : undefined));
  });
  const calls = () => invoke.mock.calls.map((c) => c[0] as string);

  it("downloads it into a folder of its own and opens the sheet", async () => {
    await shareClip(at, async (dir) => `${dir}/a.webm`);
    expect(calls()).toEqual(["share_sheet_dir", "share_sheet_open"]);
    expect(invoke).toHaveBeenLastCalledWith("share_sheet_open", { path: "/cache/share/1/a.webm", x: 10, y: 20 });
  });

  it("removes the copy of one that was stopped, failed or could not be shared", async () => {
    await shareClip(at, async () => null);
    expect(calls()).toEqual(["share_sheet_dir", "share_sheet_discard"]);

    invoke.mockClear();
    await expect(shareClip(at, () => Promise.reject(new Error("gone")))).rejects.toThrow("gone");
    expect(calls()).toEqual(["share_sheet_dir", "share_sheet_discard"]);

    invoke.mockClear();
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "share_sheet_open") throw new Error("no sheet");
      return "/cache/share/1";
    });
    await expect(shareClip(at, async (dir) => `${dir}/a.webm`)).rejects.toThrow("no sheet");
    expect(calls()).toEqual(["share_sheet_dir", "share_sheet_open", "share_sheet_discard"]);
  });
});
