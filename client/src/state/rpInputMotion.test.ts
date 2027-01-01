import { afterEach, expect, it } from "vitest";

import { chosenMotion, rpInput } from "./rpInput";

afterEach(() => {
  rpInput.motion = null;
  rpInput.motionTurns = true;
});

it("a phone without a gyroscope leaves the motion to the controller's (#1435)", () => {
  const phone = { gyro: [0, 0, 0], accel: [0, 1000, 0], t: 1 } as never;
  const pad = { gyro: [5, 0, 0], accel: [0, 1000, 0], t: 2 } as never;
  expect(chosenMotion(pad)).toBe(pad);
  rpInput.motion = phone;
  expect(chosenMotion(pad)).toBe(phone);
  rpInput.motionTurns = false;
  expect(chosenMotion(pad)).toBe(pad);
  expect(chosenMotion(null)).toBe(phone);
});
