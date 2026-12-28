import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { keepKeyboardShut, OPENING_MS } from "./keepKeyboardShut";

// Vitest runs in node: the few DOM members it uses are faked.
class FakeElement extends EventTarget {
  blur = vi.fn();
  constructor(private tag: string) {
    super();
  }
  matches() {
    return this.tag === "textarea";
  }
}

function open(coarse: boolean, active: FakeElement | null = null) {
  const win = Object.assign(new EventTarget(), { matchMedia: () => ({ matches: coarse }) });
  vi.stubGlobal("window", win);
  vi.stubGlobal("HTMLElement", FakeElement);
  vi.stubGlobal("document", { activeElement: active });
  const page = Object.assign(new EventTarget(), { contains: () => true });
  const undo = keepKeyboardShut(page as unknown as HTMLElement);
  /** The device puts the cursor in `el`. Whether the page gave it back. */
  const focus = (el: FakeElement) => {
    el.blur.mockClear();
    page.dispatchEvent(Object.defineProperty(new Event("focusin"), "target", { value: el }));
    return el.blur.mock.calls.length > 0;
  };
  return { win, focus, undo };
}

describe("Bug Report opening on a touch screen (#1358)", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("gives back the cursor a text field took by itself, before or after it opened", () => {
    const early = new FakeElement("textarea");
    const { focus } = open(true, early);
    expect(early.blur).toHaveBeenCalledOnce();
    expect(focus(new FakeElement("textarea"))).toBe(true);
    expect(focus(new FakeElement("button"))).toBe(false);
  });

  it("leaves a field alone once the screen is touched or a key pressed", () => {
    for (const type of ["pointerdown", "keydown"]) {
      const { win, focus } = open(true);
      win.dispatchEvent(new Event(type));
      expect(focus(new FakeElement("textarea"))).toBe(false);
    }
  });

  it("is over when the page has opened, or is left", () => {
    const a = open(true);
    vi.advanceTimersByTime(OPENING_MS);
    expect(a.focus(new FakeElement("textarea"))).toBe(false);
    const b = open(true);
    b.undo();
    expect(b.focus(new FakeElement("textarea"))).toBe(false);
  });

  it("does nothing on a computer with a mouse", () => {
    const active = new FakeElement("textarea");
    const { focus } = open(false, active);
    expect(active.blur).not.toHaveBeenCalled();
    expect(focus(new FakeElement("textarea"))).toBe(false);
  });
});
