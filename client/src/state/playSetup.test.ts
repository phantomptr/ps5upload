import { beforeEach, describe, expect, it } from "vitest";

import { pairingFingerprint, pairingStale, usePlaySetupMarks } from "./playSetup";

const OLD = "00112233445566778899aabbccddeeff";
const NEW = "ffeeddccbbaa99887766554433221100";

describe("a pairing the PS5 no longer recognises (#1009)", () => {
  beforeEach(() => {
    usePlaySetupMarks.setState({ stale: {} });
  });

  it("marks the console's current pairing stale, keyed by a fingerprint and not the key", () => {
    usePlaySetupMarks.getState().markPairingStale("192.0.2.10", OLD);
    const stale = usePlaySetupMarks.getState().stale;
    expect(pairingStale(stale, "192.0.2.10", OLD)).toBe(true);
    expect(JSON.stringify(stale)).not.toContain(OLD);
    expect(stale["192.0.2.10"]).toBe(pairingFingerprint(OLD));
  });

  it("is not stale once a new pairing replaces the keys", () => {
    usePlaySetupMarks.getState().markPairingStale("192.0.2.10", OLD);
    expect(pairingStale(usePlaySetupMarks.getState().stale, "192.0.2.10", NEW)).toBe(false);
  });

  it("is only the console it was marked for, and nothing without keys", () => {
    usePlaySetupMarks.getState().markPairingStale("192.0.2.10", OLD);
    const stale = usePlaySetupMarks.getState().stale;
    expect(pairingStale(stale, "192.0.2.11", OLD)).toBe(false);
    expect(pairingStale(stale, "192.0.2.10", null)).toBe(false);
    expect(pairingStale(stale, "", OLD)).toBe(false);
  });
});
