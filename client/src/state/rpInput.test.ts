import { afterEach, describe, expect, it } from "vitest";
import { isShortcutKey, releaseForCommand, rpInput } from "./rpInput";

// The host's keyboard during Remote Play: this computer's shortcuts are not controller keys, and
// Command lets go of every held key (macOS sends no key-up for a key let go while it is down).

const key = (code: string, mods: Partial<Record<"ctrlKey" | "metaKey" | "altKey", boolean>> = {}) => ({
  code,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  ...mods,
});

afterEach(() => rpInput.held.clear());

describe("isShortcutKey", () => {
  it("a key with Ctrl, Cmd or Alt held is this computer's", () => {
    expect(isShortcutKey(key("KeyC", { metaKey: true }))).toBe(true);
    expect(isShortcutKey(key("KeyS", { ctrlKey: true }))).toBe(true);
    expect(isShortcutKey(key("KeyW", { altKey: true }))).toBe(true);
    expect(isShortcutKey(key("KeyW"))).toBe(false);
  });

  it("the modifier key itself can still be a controller key", () => {
    expect(isShortcutKey(key("ControlLeft", { ctrlKey: true }))).toBe(false);
    expect(isShortcutKey(key("AltRight", { altKey: true }))).toBe(false);
  });
});

describe("releaseForCommand", () => {
  it("Command lets go of everything held", () => {
    rpInput.held.add("KeyW");
    expect(releaseForCommand("MetaLeft")).toBe(true);
    expect(rpInput.held.size).toBe(0);
  });

  it("other keys change nothing", () => {
    rpInput.held.add("KeyW");
    expect(releaseForCommand("KeyA")).toBe(false);
    expect(rpInput.held.has("KeyW")).toBe(true);
  });
});
