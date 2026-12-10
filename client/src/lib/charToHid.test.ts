import { describe, expect, it } from "vitest";

import { EXTRA_KEYS, charToKey, namedKey, pressKey, textDiff, typeText, withModifiers } from "./charToHid";
import { KbmSender, MODIFIER_BITS } from "./kbmInput";
import { HID_USAGE } from "./kbmInput";

describe("charToKey (US layout)", () => {
  it("maps every printable ASCII character to a key with an HID usage", () => {
    for (let c = 0x20; c < 0x7f; c++) {
      const k = charToKey(String.fromCharCode(c));
      expect(k, String.fromCharCode(c)).not.toBeNull();
      expect(HID_USAGE[k!.code], k!.code).toBeGreaterThan(0);
    }
  });

  it("knows which need Shift", () => {
    expect(charToKey("a")).toEqual({ code: "KeyA", shift: false });
    expect(charToKey("A")).toEqual({ code: "KeyA", shift: true });
    expect(charToKey("1")).toEqual({ code: "Digit1", shift: false });
    expect(charToKey("!")).toEqual({ code: "Digit1", shift: true });
    expect(charToKey("?")).toEqual({ code: "Slash", shift: true });
    expect(charToKey(" ")).toEqual({ code: "Space", shift: false });
    expect(charToKey("\n")).toEqual({ code: "Enter", shift: false });
  });

  it("has no key for other letters", () => {
    expect(charToKey("é")).toBeNull();
    expect(charToKey("日")).toBeNull();
    expect(charToKey("ab")).toBeNull();
  });

  it("named keys: Backspace, Enter, arrows", () => {
    expect(namedKey("Backspace")).toBe("Backspace");
    expect(namedKey("ArrowLeft")).toBe("ArrowLeft");
    expect(namedKey("Unidentified")).toBeNull();
  });
});

describe("typeText", () => {
  it("presses each key, with Shift around capitals, and returns what it could not type", () => {
    const log: string[] = [];
    const skipped = typeText({ key: (c, d) => (log.push(`${c}${d ? "↓" : "↑"}`), true) }, "Hi é!");
    expect(log).toEqual([
      "ShiftLeft↓",
      "KeyH↓",
      "KeyH↑",
      "ShiftLeft↑",
      "KeyI↓",
      "KeyI↑",
      "Space↓",
      "Space↑",
      "ShiftLeft↓",
      "Digit1↓",
      "Digit1↑",
      "ShiftLeft↑",
    ]);
    expect(skipped).toBe("é");
  });

  it("leaves a Shift the sender already holds alone", () => {
    const log: string[] = [];
    let shift = true;
    const sender = {
      key: (c: string, d: boolean) => {
        if (c === "ShiftLeft") shift = d;
        log.push(`${c}${d ? "↓" : "↑"}`);
      },
      shiftHeld: () => shift,
    };
    typeText(sender, "A!");
    expect(log).toEqual(["KeyA↓", "KeyA↑", "Digit1↓", "Digit1↑"]);
    expect(shift).toBe(true);
  });

  it("works with KbmSender: the person's Shift stays down", () => {
    const sender = new KbmSender({ send: () => true, setTimer: () => 0, clearTimer: () => {} });
    sender.key("ShiftRight", true);
    typeText(sender, "Q");
    expect(sender.shiftHeld()).toBe(true);
    expect(sender.state.mods).toBe(MODIFIER_BITS.ShiftRight);
    sender.key("ShiftRight", false);
    typeText(sender, "Q");
    expect(sender.state.mods).toBe(0);
  });
});

describe("textDiff", () => {
  it("finds deletions at the end and what was added", () => {
    expect(textDiff("  ", "  a")).toEqual({ deleted: 0, inserted: "a" });
    expect(textDiff("  hel", "  hello")).toEqual({ deleted: 0, inserted: "lo" });
    expect(textDiff("  teh", "  the")).toEqual({ deleted: 2, inserted: "he" }); // autocorrect
    expect(textDiff("  ", " ")).toEqual({ deleted: 1, inserted: "" });
  });
});

describe("the extra keys", () => {
  const record = (held = false) => {
    const log: string[] = [];
    return { log, sender: { key: (c: string, d: boolean) => void log.push(`${d ? "+" : "-"}${c}`), shiftHeld: () => held } };
  };

  it("hold their modifiers around the next key", () => {
    const { log, sender } = record();
    withModifiers(sender, ["ControlLeft", "AltLeft"], (s) => pressKey(s, "F1"));
    expect(log).toEqual(["+ControlLeft", "+AltLeft", "+F1", "-F1", "-AltLeft", "-ControlLeft"]);
  });

  it("press Shift once, not again for a capital", () => {
    const { log, sender } = record();
    withModifiers(sender, ["ShiftLeft"], (s) => void typeText(s, "A"));
    expect(log).toEqual(["+ShiftLeft", "+KeyA", "-KeyA", "-ShiftLeft"]);
  });

  it("are all keys the PS5's keyboard has", () => {
    for (const k of EXTRA_KEYS) expect(HID_USAGE[k.code] ?? MODIFIER_BITS[k.code], k.code).toBeDefined();
  });

  it("are held for the first key alone, and wait for one that is typed", () => {
    const { log, sender } = record();
    expect(withModifiers(sender, ["ControlLeft"], (s) => void typeText(s, "aB"))).toBe(true);
    expect(log).toEqual(["+ControlLeft", "+KeyA", "-KeyA", "-ControlLeft", "+ShiftLeft", "+KeyB", "-KeyB", "-ShiftLeft"]);
    log.length = 0;
    expect(withModifiers(sender, ["ControlLeft"], (s) => void typeText(s, "é"))).toBe(false);
    expect(log).toEqual([]);
  });
});
