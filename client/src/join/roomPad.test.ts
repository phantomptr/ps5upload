import { describe, expect, it } from "vitest";

import { roomPad } from "./roomPad";

describe("where the room's chat and mic go with the on-screen controller", () => {
  const box = { top: 48 };
  it("held sideways, under the touchpad strip", () => {
    expect(roomPad({ top: 6, bottom: 62 }, { top: 0, height: 412 }, box)).toEqual({ at: "under", top: 22 });
  });
  it("held upright, above the controller", () => {
    expect(roomPad({ top: 330, bottom: 390 }, { top: 0, height: 915 }, box)).toEqual({ at: "above" });
  });
  it("without the controller, as ever", () => {
    expect(roomPad(null, { top: 0, height: 412 }, box)).toBeNull();
    expect(roomPad({ top: 6, bottom: 62 }, null, box)).toBeNull();
  });
});
