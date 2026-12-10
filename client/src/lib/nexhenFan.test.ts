import { describe, expect, it } from "vitest";
import { nexhenFanTarget } from "./nexhenFan";

describe("nexhenFanTarget", () => {
  const ini = (general: string) =>
    `[toolbox]\nfan          = false\n\n[general]\n${general}\nmounts.external   = false\n\n[general.debug]\nfan.target = 70\n`;

  it("reads fan.target from [general] only", () => {
    expect(nexhenFanTarget(ini("fan.target        = 65\nfan.stock         = 91"))).toBe(65);
  });

  it("treats 0, a missing key or a non-number as no target", () => {
    expect(nexhenFanTarget(ini("fan.target        = 0"))).toBeNull();
    expect(nexhenFanTarget(ini("fan.stock = 91"))).toBeNull();
    expect(nexhenFanTarget(ini("fan.target = off"))).toBeNull();
    expect(nexhenFanTarget("")).toBeNull();
  });

  it("copes with Windows line ends and comments", () => {
    expect(nexhenFanTarget("[general]\r\n; set by the toolbox\r\nfan.target = 72 ; °C\r\n")).toBe(72);
  });
});
