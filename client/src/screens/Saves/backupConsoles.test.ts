import { describe, expect, it } from "vitest";
import { madeOn } from "./backupConsoles";

const LIVING = "A0B1C2D3E4F5";
const BEDROOM = "F5E4D3C2B1A0";
const profiles = [
  { host: "10.0.0.1", name: "Living room" },
  { host: "10.0.0.2:9120", name: "Bedroom" },
];
const consoles = [
  { addr: "10.0.0.1", id: LIVING },
  { addr: "10.0.0.2", id: BEDROOM },
];

describe("which PS5 a backup is from", () => {
  it("names another PS5, also one that is off, and not this one", () => {
    const known = { here: BEDROOM, consoles };
    expect(madeOn(LIVING, "10.0.0.2", known, profiles)).toEqual({ elsewhere: true, name: "Living room" });
    expect(madeOn(BEDROOM, "10.0.0.2", known, profiles)).toEqual({ elsewhere: false, name: "Bedroom" });
    // Another PS5 the app has no name for.
    expect(madeOn("001122334455", "10.0.0.2", known, profiles)).toEqual({ elsewhere: true, name: null });
  });

  it("says nothing of a backup that does not name its PS5, or when this PS5 can't be told", () => {
    expect(madeOn(undefined, "10.0.0.2", { here: BEDROOM, consoles }, profiles).elsewhere).toBe(false);
    const quiet = { here: null, consoles: consoles.slice(0, 1) };
    // Known to be at another address: another PS5. Unknown id: it may well be this one.
    expect(madeOn(LIVING, "10.0.0.2", quiet, profiles).elsewhere).toBe(true);
    expect(madeOn(BEDROOM, "10.0.0.2", quiet, profiles).elsewhere).toBe(false);
  });
});
