import { afterEach, describe, expect, it, vi } from "vitest";

const toPng = vi.fn();
vi.mock("html-to-image", () => ({ toPng: (...a: unknown[]) => toPng(...a) }));
vi.mock("./invokeLogged", () => ({ invoke: vi.fn() }));

import { CAPTURE_OPTIONS, captureAppScreenshot, captureErrorText } from "./captureScreenshot";
import { useLogsStore } from "../state/logs";

afterEach(() => {
  vi.unstubAllGlobals();
  toPng.mockReset();
});

describe("captureErrorText", () => {
  it("never prints an object's default text", () => {
    // What a picture that fails to load rejects the capture with (#1008).
    const event = { type: "error", target: { tagName: "IMG", src: "http://192.168.1.5:9114/icon0.png" } };
    expect(String(event)).toBe("[object Object]");
    expect(captureErrorText(event)).toBe(
      "a picture on the screen could not be loaded (http://192.168.1.5:9114/icon0.png)",
    );
    expect(captureErrorText({ type: "error", target: null })).toBe(
      'the page reported "error" while it was drawn',
    );
    expect(captureErrorText({})).toBe("unknown error");
    expect(captureErrorText(null)).toBe("unknown error");
  });

  it("keeps a picture's bytes out of the log", () => {
    const text = captureErrorText({
      type: "error",
      target: { tagName: "img", src: `data:image/svg+xml;charset=utf-8,${"x".repeat(5000)}` },
    });
    expect(text).toBe("a picture on the screen could not be loaded (data:image/svg+xml…)");
  });

  it("keeps an Error's or a string's own words", () => {
    expect(captureErrorText(new Error("canvas too large"))).toBe("canvas too large");
    expect(captureErrorText("denied")).toBe("denied");
    expect(captureErrorText({ message: "from a command" })).toBe("from a command");
  });
});

describe("CAPTURE_OPTIONS", () => {
  it("draws a picture that cannot be read again as blank instead of failing", () => {
    expect(CAPTURE_OPTIONS.imagePlaceholder).toMatch(/^data:image\/png;base64,/);
    expect(typeof CAPTURE_OPTIONS.onImageErrorHandler).toBe("function");
    // "?<time>" on a blob: address makes it unreadable.
    expect(CAPTURE_OPTIONS.cacheBust).toBeFalsy();
    expect(CAPTURE_OPTIONS.fetchRequestInit).toEqual({ cache: "reload" });
  });
});

describe("captureAppScreenshot", () => {
  it("throws and logs a readable error when the drawing rejects with an Event", async () => {
    vi.stubGlobal("document", {
      getElementById: () => ({ querySelectorAll: () => [] }),
      body: {},
      documentElement: {},
    });
    vi.stubGlobal("getComputedStyle", () => ({ backgroundColor: "rgb(9, 9, 11)" }));
    toPng.mockRejectedValue({ type: "error", target: { tagName: "IMG", src: "blob:app/1?17" } });
    await expect(captureAppScreenshot()).rejects.toThrow(
      "a picture on the screen could not be loaded (blob:app/1?17)",
    );
    expect(toPng.mock.calls[0][1]).toEqual({ ...CAPTURE_OPTIONS, backgroundColor: "rgb(9, 9, 11)" });
    const last = useLogsStore.getState().entries.slice(-1)[0];
    expect(last?.message).toBe(
      "capture failed: a picture on the screen could not be loaded (blob:app/1?17)",
    );
    expect(last?.message).not.toContain("[object");
  });
});
