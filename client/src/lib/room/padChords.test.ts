import { describe, expect, it } from "vitest";

import { PadButton } from "../remotePlayStream";
import { CHORD_TAP_MS, CHORD_WAIT_MS, ChordBus, PadChords, chordFilter, chordKey, type ChordEvent } from "./padChords";

const { TOUCHPAD: T, L1, R1, TRIANGLE: TRI, CROSS, SHARE } = PadButton;

describe("PadChords", () => {
  it("holds TOUCHPAD back ~100 ms, then the game gets it", () => {
    const c = new PadChords();
    expect(c.update(T, 0).buttons).toBe(0);
    expect(c.update(T, CHORD_WAIT_MS - 1).buttons).toBe(0);
    expect(c.waiting).toBe(true);
    expect(c.update(T, CHORD_WAIT_MS).buttons).toBe(T);
    expect(c.update(T, 500).buttons).toBe(T);
    expect(c.update(0, 510).buttons).toBe(0);
  });

  it("a quick TOUCHPAD tap still reaches the game, briefly", () => {
    const c = new PadChords();
    c.update(T, 0);
    expect(c.update(0, 40).buttons).toBe(T);
    expect(c.update(0, 40 + CHORD_TAP_MS - 1).buttons).toBe(T);
    expect(c.update(0, 40 + CHORD_TAP_MS).buttons).toBe(0);
    expect(c.waiting).toBe(false);
  });

  it("TOUCHPAD + L1 toggles the mic and neither button reaches the game", () => {
    const c = new PadChords();
    c.update(T, 0);
    const o = c.update(T | L1, 30);
    expect(o.events).toEqual<ChordEvent[]>(["mic"]);
    expect(o.buttons).toBe(0);
    // Past the wait: still nothing of the chord.
    expect(c.update(T | L1, 400).buttons).toBe(0);
    // TOUCHPAD let go first: L1 stays back until it is let go too.
    expect(c.update(L1, 450).buttons).toBe(0);
    expect(c.update(0, 460).buttons).toBe(0);
    // A fresh L1 is the game's again.
    expect(c.update(L1, 470).buttons).toBe(L1);
  });

  it("held TOUCHPAD + R1 talks until R1 is let go", () => {
    const c = new PadChords();
    c.update(T, 0);
    expect(c.update(T | R1, 20).events).toEqual(["talk_down"]);
    expect(c.update(T | R1, 1000).events).toEqual([]);
    expect(c.update(R1, 1100).buttons).toBe(0);
    const up = c.update(0, 1200);
    expect(up.events).toEqual(["talk_up"]);
    expect(up.buttons).toBe(0);
  });

  it("TOUCHPAD + △ opens the chat, once per press", () => {
    const c = new PadChords();
    c.update(T, 0);
    expect(c.update(T | TRI, 10).events).toEqual(["chat"]);
    expect(c.update(T | TRI, 20).events).toEqual([]);
    expect(c.update(T, 30).events).toEqual([]);
    expect(c.update(T | TRI, 40).events).toEqual(["chat"]);
  });

  it("a chord after the wait still fires (the game already had TOUCHPAD, then loses it)", () => {
    const c = new PadChords();
    c.update(T, 0);
    expect(c.update(T, 200).buttons).toBe(T);
    const o = c.update(T | L1, 250);
    expect(o.events).toEqual(["mic"]);
    expect(o.buttons).toBe(0);
  });

  it("other buttons pass untouched, and L1 already held is no chord", () => {
    const c = new PadChords();
    expect(c.update(CROSS, 0).buttons).toBe(CROSS);
    expect(c.update(L1, 10).buttons).toBe(L1);
    const o = c.update(L1 | T, 20);
    expect(o.events).toEqual([]);
    expect(o.buttons).toBe(L1);
  });

  it("uses Create as the key on a controller with no touchpad", () => {
    const c = new PadChords();
    expect(c.update(SHARE, 0, SHARE).buttons).toBe(0);
    expect(c.update(SHARE | L1, 10, SHARE).events).toEqual(["mic"]);
  });
});

describe("chordKey", () => {
  const pad = (n: number) => ({ connected: true, buttons: Array.from({ length: n }, () => ({ pressed: false, value: 0 })) }) as unknown as Gamepad;
  it("TOUCHPAD on a DualSense / DS4 (18 buttons) or with no controller", () => {
    expect(chordKey([pad(18)])).toBe(T);
    expect(chordKey([])).toBe(T);
  });
  it("Back / View / Select (Create) on a pad without a touchpad", () => {
    expect(chordKey([pad(17), null])).toBe(SHARE);
  });
});

describe("chordFilter", () => {
  it("passes the pad straight on while no room view listens", () => {
    const bus = new ChordBus();
    const c = new PadChords();
    expect(chordFilter(c, bus, T, 0, T)).toBe(T);
    const seen: ChordEvent[] = [];
    const off = bus.on((e) => seen.push(e));
    expect(chordFilter(c, bus, T, 10, T)).toBe(0);
    chordFilter(c, bus, T | L1, 20, T);
    expect(seen).toEqual(["mic"]);
    off();
    expect(chordFilter(c, bus, T, 30, T)).toBe(T);
  });
});
