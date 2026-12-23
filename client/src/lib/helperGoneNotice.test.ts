import { describe, expect, it } from "vitest";

import { helperGoneStep, NEVER_UP, NO_LOADER_WAIT_MS, type HelperGoneInput, type HelperGoneRecord } from "./helperGoneNotice";

const base: HelperGoneInput = {
  status: "down",
  power: "awake",
  loader: "up",
  stopped: false,
  sending: false,
  comesBack: false,
  now: 0,
};

/** Plays the poller's answers in order; how often it spoke. */
function play(steps: Partial<HelperGoneInput>[], from: HelperGoneRecord = NEVER_UP): number {
  let r = from;
  let told = 0;
  for (const s of steps) {
    const out = helperGoneStep(r, { ...base, ...s });
    r = out.record;
    if (out.tell) told += 1;
  }
  return told;
}

const UP = { status: "up" as const };
const REST = { power: "rest" as const, loader: null };

describe("a PS5 that wakes without its helper", () => {
  it("says so once, not on every check", () => {
    expect(play([UP, REST, {}, {}, {}, {}])).toBe(1);
    // The next night it is said again.
    expect(play([UP, REST, {}, {}, UP, REST, {}, {}])).toBe(2);
    // Off and on again is the same.
    expect(play([UP, { power: "unreachable", loader: null }, {}, {}])).toBe(1);
  });

  it("never for a helper the person stopped, one being sent, or a PS5 the app brings back", () => {
    expect(play([UP, REST, { stopped: true }, { stopped: true }])).toBe(0);
    expect(play([UP, REST, { comesBack: true }, { comesBack: true }])).toBe(0);
    expect(play([UP, REST, { sending: true }])).toBe(0);
  });

  it("not for a PS5 that never answered this app, nor for one that only dropped", () => {
    expect(play([REST, {}, {}])).toBe(0);
    expect(play([UP, {}, {}])).toBe(0);
  });

  it("waits while it starts, and longer when nothing there could take the helper yet", () => {
    expect(play([UP, REST, { loader: "console_starting" }, { loader: "helper_starting" }])).toBe(0);
    expect(play([UP, REST, { loader: "down", now: 1 }, { loader: "down", now: NO_LOADER_WAIT_MS }])).toBe(0);
    expect(play([UP, REST, { loader: "down", now: 1 }, { loader: "down", now: NO_LOADER_WAIT_MS + 1 }])).toBe(1);
  });
});
