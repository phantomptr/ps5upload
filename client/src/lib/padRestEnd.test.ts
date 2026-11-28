import { beforeEach, describe, expect, it } from "vitest";
import {
  AXIS_END_REST_MS,
  AXIS_MIDDLE_MS,
  axesAtRestEnd,
  guessProfile,
  isGuessedProfile,
  padFromGamepads,
  resetAxisRests,
  STANDARD_PROFILE,
  type PadProfile,
} from "./remotePlayStream";
import { describePads, padReport } from "./padFrom";

/** A controller with these axes; the browser gave it no layout unless `mapping` says so. */
function pad(axes: number[], mapping = "", id = "Controller (Vendor: 1234 Product: abcd)", index = 0): Gamepad {
  return {
    id,
    index,
    connected: true,
    mapping: mapping as GamepadMappingType,
    axes,
    buttons: new Array(11).fill(0).map(() => ({ pressed: false, touched: false, value: 0 })),
    timestamp: 0,
  } as unknown as Gamepad;
}

/** Play `axes` every 100 ms from `from` for `ms`, and give the last pad sent. */
function hold(axes: number[], from: number, ms: number, profileOf: (g: Gamepad) => PadProfile = guessProfile, mapping = "") {
  let out = padFromGamepads([pad(axes, mapping)], profileOf, () => null, from);
  for (let t = from + 100; t <= from + ms; t += 100) out = padFromGamepads([pad(axes, mapping)], profileOf, () => null, t);
  return out;
}

// The layout the report is about: left stick on axes 0/1, the left trigger on axis 2 resting at
// -1, the right stick on 3/4, the right trigger on 5. Read in the standard order, the right
// stick's x is the left trigger: all the way left for as long as the trigger is let go.
const TRIGGERS_AT_REST = [0, 0, -1, 0, 0, -1];

describe("a guessed layout whose right stick is a trigger axis", () => {
  beforeEach(() => resetAxisRests());

  it("marks a guess as one, and nothing else", () => {
    expect(isGuessedProfile(guessProfile(pad(TRIGGERS_AT_REST)))).toBe(true);
    expect(isGuessedProfile(guessProfile(pad([0, 0, 0, 0], "standard")))).toBe(false);
    expect(isGuessedProfile(STANDARD_PROFILE)).toBe(false);
    // A mapping saved from a guess is the player's own.
    expect(isGuessedProfile({ ...guessProfile(pad(TRIGGERS_AT_REST)) })).toBe(false);
  });

  it("stops the turn once the axis has shown it rests at its end", () => {
    // At first it cannot be told from a stick held over.
    expect(hold(TRIGGERS_AT_REST, 0, 500).rx).toBe(-32767);
    // Still there, never having been in the middle: it rests there.
    const p = hold(TRIGGERS_AT_REST, 600, AXIS_END_REST_MS);
    expect(p.rx).toBe(0);
    expect(p.ry).toBe(0);
    expect(axesAtRestEnd(pad(TRIGGERS_AT_REST))).toEqual([2]);
  });

  it("stays stopped when the trigger is pulled and let go", () => {
    hold(TRIGGERS_AT_REST, 0, AXIS_END_REST_MS);
    // Pulled all the way (+1), passing the middle on the way, then let go.
    hold([0, 0, 0.1, 0, 0, -1], 3000, 100);
    expect(hold([0, 0, 1, 0, 0, -1], 3200, 1000).rx).toBe(0);
    hold([0, 0, 0.1, 0, 0, -1], 4300, 100);
    expect(hold(TRIGGERS_AT_REST, 4500, 5000).rx).toBe(0);
  });

  it("is the same for an axis resting at +1", () => {
    expect(hold([0, 0, 0, 1], 0, AXIS_END_REST_MS).ry).toBe(0);
  });

  it("does not let a device parked at an end hold the stick over a real controller", () => {
    const real = pad([0, 0, 0, 0], "standard", "Xbox One Controller (STANDARD GAMEPAD)", 0);
    const odd = pad([0, 0, -1, 0, 0, -1], "", "Some Device (Vendor: 1111 Product: 2222)", 1);
    let p = padFromGamepads([real, odd], guessProfile, () => null, 0);
    expect(p.rx).toBe(-32767);
    for (let t = 100; t <= AXIS_END_REST_MS; t += 100) p = padFromGamepads([real, odd], guessProfile, () => null, t);
    expect(p.rx).toBe(0);
    // And the real controller's stick plays.
    const pushed = pad([0, 0, 0.5, 0], "standard", "Xbox One Controller (STANDARD GAMEPAD)", 0);
    expect(padFromGamepads([pushed, odd], guessProfile, () => null, AXIS_END_REST_MS + 100).rx).toBe(Math.round(0.5 * 32767));
  });

  it("keeps a real right stick that has been let go once, however long it is held over", () => {
    // Pushed, let go (back in the middle and staying): a stick.
    hold([0, 0, 0.9, 0], 0, 200);
    hold([0, 0, 0.02, 0], 300, AXIS_MIDDLE_MS + 100);
    expect(hold([0, 0, -1, 0], 1000, 60_000).rx).toBe(-32767);
    expect(axesAtRestEnd(pad([0, 0, -1, 0]))).toEqual([]);
  });

  it("gives a stick held over from its first move back as soon as it is let go", () => {
    // The first thing done with it: held all the way for longer than the wait.
    expect(hold([0, 0, 1, 0], 0, AXIS_END_REST_MS).rx).toBe(0);
    // Let go: in the middle and staying, so it gets another look, and plays.
    hold([0, 0, 0, 0], 2100, AXIS_MIDDLE_MS + 100);
    expect(hold([0, 0, 1, 0], 2600, 500).rx).toBe(32767);
    expect(hold([0, 0, 0.5, 0], 3200, 100).rx).toBe(Math.round(0.5 * 32767));
  });

  it("does not count the time the stream was not on show", () => {
    hold(TRIGGERS_AT_REST, 0, 1000);
    // Not read for a minute (another screen), then held over again: the wait starts again.
    expect(hold(TRIGGERS_AT_REST, 61_000, 1000).rx).toBe(-32767);
    expect(hold(TRIGGERS_AT_REST, 62_100, AXIS_END_REST_MS).rx).toBe(0);
  });

  it("leaves the left stick, and every layout that is not a guess, alone", () => {
    // Running forward for a minute on a guessed pad.
    expect(hold([0, -1, 0, 0], 0, 60_000).ly).toBe(-32767);
    resetAxisRests();
    // The browser's standard layout: the right stick held over stays held over.
    expect(hold([0, 0, -1, 0], 0, 60_000, guessProfile, "standard").rx).toBe(-32767);
    // A saved or known mapping (any profile that is not the guess).
    const own = { ...STANDARD_PROFILE };
    expect(hold([0, 0, -1, 0], 0, 60_000, () => own).rx).toBe(-32767);
    expect(axesAtRestEnd(pad([0, 0, -1, 0]))).toEqual([]);
  });
});

describe("a controller as a report shows it", () => {
  beforeEach(() => resetAxisRests());

  it("tells the engine how many axes and buttons, and which axes rest at an end", () => {
    const g = pad(TRIGGERS_AT_REST);
    expect(describePads([g], () => "guess")).toEqual([
      { id: g.id, mapping: "none", profile: "guess", reader: "browser", axes: 6, buttons: 11 },
    ]);
    hold(TRIGGERS_AT_REST, 0, AXIS_END_REST_MS);
    expect(describePads([g], () => "guess")[0].rest_end).toBe("2");
  });

  it("shows the layout, the counts and the raw axes", () => {
    const g = pad([0, 0.004, -1, 0.25, 0, -1, 9 / 7]);
    expect(padReport(g, "guess")).toEqual({
      layout: "none (guess)",
      buttons: 11,
      axes: 7,
      values: "0.00 0.00 -1.00 0.25 0.00 -1.00 1.29",
      restEnd: "",
    });
    expect(padReport(pad([0, 0, 0, 0], "standard"), "standard").layout).toBe("standard");
    expect(padReport(pad([0, 0, 0, 0], "standard"), "saved").layout).toBe("standard (saved)");
    hold([0, 0.004, -1, 0.25, 0, -1, 9 / 7], 0, AXIS_END_REST_MS);
    // Counted from 1, as a person reading the list of axes would.
    expect(padReport(g, "guess").restEnd).toBe("3");
  });
});
