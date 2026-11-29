import { afterEach, describe, expect, it } from "vitest";

import { consoleKnownDown, knownDownIn } from "./consoleKnownDown";
import { useConnectionStore } from "../state/connection";

afterEach(() => useConnectionStore.setState({ runtimeByHost: {} }));

describe("a console the status poll found unreachable", () => {
  it("is only one whose status settled on down", () => {
    const rt = {
      "192.168.1.10": { payloadStatus: "down" },
      "192.168.1.11": { payloadStatus: "up" },
      "192.168.1.12": { payloadStatus: "unknown" },
    };
    expect(knownDownIn(rt, "192.168.1.10")).toBe(true);
    expect(knownDownIn(rt, "192.168.1.11")).toBe(false);
    // Still being checked: nothing waits for the first verdict.
    expect(knownDownIn(rt, "192.168.1.12")).toBe(false);
    // Never checked, or no console at all.
    expect(knownDownIn(rt, "192.168.1.13")).toBe(false);
    expect(knownDownIn(rt, "")).toBe(false);
    expect(knownDownIn(rt, null)).toBe(false);
  });

  it("is found whichever port the address carries", () => {
    expect(knownDownIn({ "192.168.1.10": { payloadStatus: "down" } }, "192.168.1.10:9113")).toBe(true);
  });

  it("follows the status poll: quiet while down, asked again once it answers", () => {
    const set = useConnectionStore.getState().setHostStatus;
    set("192.168.1.10", { payloadStatus: "down" });
    expect(consoleKnownDown("192.168.1.10")).toBe(true);
    set("192.168.1.10", { payloadStatus: "up" });
    expect(consoleKnownDown("192.168.1.10")).toBe(false);
  });
});
