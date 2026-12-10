import { describe, expect, it } from "vitest";

import { keyboardMouseStage } from "./keyboardMouseStage";

const caps = { host: "h", supported: true, mouse: true, keyboard: true, reason: null, companion: "running" };
const on = { on: true, mouse: true, keyboard: true, err: null, reason: null };
const base = { host: "h", here: true, caps, status: on, taken: false, blocked: "unavailable" as const };

describe("what the Keyboard & mouse page shows", () => {
  it.each([
    [{}, "ready"],
    [{ here: false }, "app_only"],
    [{ host: "" }, "no_ps5"],
    [{ caps: null }, "connecting"],
    [{ status: null }, "connecting"],
    [{ status: { ...on, on: false, mouse: false, err: "rp_session_owns_input" } }, "streaming"],
    [{ taken: true }, "taken"],
    [{ status: { ...on, mouse: false, err: "vinput_no_user" } }, "no_user"],
    [{ caps: { ...caps, companion: "starting" } }, "starting"],
  ])("%j", (over, stage) => {
    expect(keyboardMouseStage({ ...base, ...over })).toBe(stage);
  });

  it("says why when the mouse went away under it, instead of Connecting for ever", () => {
    const status = { ...on, mouse: false, keyboard: false, err: "unreachable" };
    expect(keyboardMouseStage({ ...base, status })).toEqual({ blocked: "unreachable" });
  });

  it("says why when this PS5 has no mouse", () => {
    expect(keyboardMouseStage({ ...base, caps: { ...caps, mouse: false } })).toEqual({ blocked: "unavailable" });
  });
});
