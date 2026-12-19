import { describe, expect, it } from "vitest";

import { screenTouchPoint } from "./ScreenTouchpad";

describe("the screen as the touchpad (#1267)", () => {
  it("whole screen: the point is where the finger is", () => {
    expect(screenTouchPoint("whole", 0, 0, 800, 400)).toEqual([0, 0]);
    expect(screenTouchPoint("whole", 200, 100, 800, 400)).toEqual([0.25, 0.25]);
    expect(screenTouchPoint("whole", 800, 400, 800, 400)).toEqual([1, 1]);
  });
  it("each half: either side is the whole touchpad", () => {
    expect(screenTouchPoint("halves", 0, 200, 800, 400)).toEqual([0, 0.5]);
    expect(screenTouchPoint("halves", 200, 200, 800, 400)).toEqual([0.5, 0.5]);
    expect(screenTouchPoint("halves", 400, 200, 800, 400)).toEqual([0, 0.5]);
    expect(screenTouchPoint("halves", 600, 200, 800, 400)).toEqual([0.5, 0.5]);
  });
  it("an unmeasured screen gives the corner, never NaN", () => {
    expect(screenTouchPoint("whole", 10, 10, 0, 0)).toEqual([0, 0]);
  });
});
