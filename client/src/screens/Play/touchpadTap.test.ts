import { describe, expect, it } from "vitest";
import { TOUCHPAD_HOLD_MS, tapEnded, tapMove, tapPressed, tapStart } from "./touchpadTap";

describe("on-screen touchpad press", () => {
  it("does not press when the finger lands", () => {
    expect(tapPressed(tapStart(10, 10, 0))).toBe(false);
  });
  it("a swipe never presses, even when it lifts", () => {
    let f = tapStart(10, 100, 0);
    f = tapMove(f, 10, 90, 30);
    f = tapMove(f, 10, 40, 60);
    expect(f.mode).toBe("swipe");
    expect(tapPressed(f)).toBe(false);
    f = tapMove(f, 10, 40, TOUCHPAD_HOLD_MS + 100);
    expect(tapPressed(f)).toBe(false);
    expect(tapEnded(f)).toBe(false);
  });
  it("a quick tap is a press when it lifts", () => {
    let f = tapStart(10, 10, 0);
    f = tapMove(f, 12, 11, 60);
    expect(tapPressed(f)).toBe(false);
    expect(tapEnded(f)).toBe(true);
  });
  it("a finger held still presses and keeps pressing while it slides", () => {
    let f = tapStart(10, 10, 0);
    f = tapMove(f, 10, 10, TOUCHPAD_HOLD_MS);
    expect(tapPressed(f)).toBe(true);
    f = tapMove(f, 80, 10, TOUCHPAD_HOLD_MS + 50);
    expect(tapPressed(f)).toBe(true);
    expect(tapEnded(f)).toBe(false);
  });
});
