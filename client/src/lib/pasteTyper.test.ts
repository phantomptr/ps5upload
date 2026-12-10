import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PASTE_EVERY_MS, PASTE_MAX, PasteTyper, readPaste } from "./pasteTyper";

describe("readPaste", () => {
  it("keeps what can be typed, and says what can't", () => {
    expect(readPaste("café 日本!")).toEqual({ typed: "caf !", skipped: "é日本" });
    expect(readPaste("a\r\nb\n\n")).toEqual({ typed: "a\nb", skipped: "" });
    expect(readPaste("x".repeat(PASTE_MAX + 50)).typed).toHaveLength(PASTE_MAX);
  });
});

describe("PasteTyper", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("types in order with nothing held between two characters, and stops when told", () => {
    const held = new Set<string>();
    let out = "";
    const to = {
      key: (code: string, down: boolean) => {
        if (down) held.add(code);
        else held.delete(code);
        if (down && code.startsWith("Key")) out += held.has("ShiftLeft") ? code[3] : code[3].toLowerCase();
      },
    };
    const t = new PasteTyper();
    t.type(to, "aBc");
    t.type(to, "def");
    for (let i = 0; i < 3; i++) {
      expect(held.size).toBe(0);
      vi.advanceTimersByTime(PASTE_EVERY_MS);
    }
    expect(out).toBe("aBcd");
    t.stop();
    vi.advanceTimersByTime(1000);
    expect(out).toBe("aBcd");
    expect(t.busy).toBe(false);
    t.type(to, "x");
    expect(out).toBe("aBcdx");
    expect(vi.getTimerCount()).toBe(0);
  });
});
