import { describe, expect, it } from "vitest";
import { declineDetails } from "./installDecline";

const metrics = { total_bytes: 10, served_bytes: 0, throughput_mbps: 0, phase_ms: {}, retries: 0, sony_rc: 0 };

describe("what is said under a declined install", () => {
  it("names an official package first, and only one that is known to be (#1325)", () => {
    const lines = declineDetails({ code: 0x80b21103, metrics, official: true }).split("\n");
    expect(lines[0]).toContain("official Sony package");
    expect(lines[1]).toBe("Error 0x80B21103.");
    expect(declineDetails({ code: 0x80b21103, metrics })).not.toContain("official");
  });
});
