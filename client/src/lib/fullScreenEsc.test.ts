import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ESC_GUESS_MS, ESC_HOLD_MS, FullScreenEsc, escLogLine, quickEscTo, type EscPress } from "./fullScreenEsc";

let quick: EscPress[];
let held: EscPress[];
let esc: FullScreenEsc;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  quick = [];
  held = [];
  esc = new FullScreenEsc({ quick: (p) => quick.push(p), held: (p) => held.push(p) }, () => Date.now());
});
afterEach(() => vi.useRealTimers());

describe("Esc in full screen", () => {
  it("a quick press is one press, with who had the keys when it went down", () => {
    esc.down(true);
    vi.advanceTimersByTime(80);
    esc.up();
    vi.advanceTimersByTime(5000);
    expect(quick).toEqual([{ theirs: true, taken: false }]);
    expect(held).toEqual([]);
  });

  it("holding it leaves, and letting go is no press", () => {
    esc.down(true);
    esc.down(true, true);
    vi.advanceTimersByTime(ESC_HOLD_MS);
    esc.up();
    expect(held).toHaveLength(1);
    expect(quick).toEqual([]);
  });

  it("the web view took the key: the lock's end is the press (#1414)", () => {
    esc.lockTaken();
    expect(quick).toEqual([]);
    vi.advanceTimersByTime(ESC_GUESS_MS);
    expect(quick).toEqual([{ theirs: true, taken: true }]);
    // A key-up that still arrives is not a second one.
    esc.up();
    expect(quick).toHaveLength(1);
  });

  it("the page sees the key as well: one press, whichever comes first", () => {
    esc.down(true);
    esc.lockTaken();
    vi.advanceTimersByTime(60);
    esc.up();
    vi.advanceTimersByTime(1000);
    expect(quick).toEqual([{ theirs: true, taken: false }]);
    esc.lockTaken();
    esc.down(true);
    vi.advanceTimersByTime(60);
    esc.up();
    vi.advanceTimersByTime(1000);
    expect(quick).toHaveLength(2);
  });

  it("the key's first press taken, then held: it still leaves, and never presses twice", () => {
    esc.lockTaken();
    vi.advanceTimersByTime(500);
    esc.down(true, true);
    vi.advanceTimersByTime(100);
    esc.up();
    expect(quick).toHaveLength(1);
    esc.down(true, true);
    vi.advanceTimersByTime(ESC_HOLD_MS);
    expect(held).toHaveLength(1);
  });

  it("a lock that ended for another reason, or full screen left, presses nothing", () => {
    esc.lockTaken();
    esc.forgetGuess();
    esc.lockTaken();
    esc.reset();
    esc.down(true);
    esc.reset();
    vi.advanceTimersByTime(5000);
    expect(quick).toEqual([]);
    expect(held).toEqual([]);
  });
});

describe("where a quick Esc goes", () => {
  const s = { nativeKeys: false, keysToApp: false, running: true, padKey: true };
  it("the PS5's keyboard, or the controller's button", () => {
    expect(quickEscTo({ theirs: true }, { ...s, nativeKeys: true })).toBe("ps5_keyboard");
    expect(quickEscTo({ theirs: false }, s)).toBe("controller");
  });
  it("leaves full screen when the keyboard was this computer's all along, or Esc is no button", () => {
    expect(quickEscTo({ theirs: false }, { ...s, keysToApp: true })).toBe("leave");
    expect(quickEscTo({ theirs: false }, { ...s, padKey: false })).toBe("leave");
    expect(quickEscTo({ theirs: true }, { ...s, keysToApp: true, running: false })).toBe("leave");
  });
  it("never leaves when they were the PS5's as it went down", () => {
    expect(quickEscTo({ theirs: true }, { ...s, keysToApp: true })).toBe("nothing");
  });
});

it("the log says who had the keys, whether the page saw Esc, and what was done", () => {
  expect(escLogLine({ theirs: true, taken: true }, false, "ps5_keyboard")).toBe(
    "Esc in full screen: taken by the web view, not seen by the page; the keyboard and mouse were the PS5's; the mouse is not captured; sent to the PS5's keyboard",
  );
});
