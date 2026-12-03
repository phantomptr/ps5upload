import { describe, expect, it } from "vitest";

import type { Lease } from "../../lib/consoleLeases";
import { holdersByJob, inUseNames, leasesMoved } from "./leases";

const lease = (over: Partial<Lease>): Lease => ({
  id: 1,
  key: "path:/data/x",
  mode: "write",
  surface: "app",
  device: "aa".repeat(32),
  device_name: "Phone",
  client: "",
  job: "",
  label: "",
  implicit: true,
  until: 0,
  file: false,
  ...over,
});

describe("Minion's lease badges", () => {
  it("badges the entries another device's lease is on or inside, never the console's own", () => {
    const leases = [
      lease({ key: "path:/data/games/A/sub" }),
      lease({ key: "path:/data/games/B", device: "console", device_name: "This PS5" }),
      lease({ key: "path:/data" }),
    ];
    const m = inUseNames("/data/games", ["A", "B", "C"], leases);
    expect([...m.keys()]).toEqual(["A"]);
    expect(m.get("A")).toBe("In use by Phone");
  });

  it("finds a USB entry whatever the case the lease was taken in", () => {
    const m = inUseNames("/mnt/usb0", ["Games"], [lease({ key: "path:/mnt/usb0/games/x" })]);
    expect(m.has("Games")).toBe(true);
  });

  it("names the device of another device's job", () => {
    const m = holdersByJob([lease({ job: "ABCDEF" }), lease({ job: "123", device: "console" })]);
    expect([...m.entries()]).toEqual([["abcdef", "Phone"]]);
  });

  it("re-reads leases when a lease moved, on a resync, or when the feed comes back", () => {
    expect(leasesMoved({ events: [{ seq: 1, at: 0, kind: "lease.released", data: {} }] })).toBe(true);
    expect(leasesMoved({ events: [{ seq: 1, at: 0, kind: "task.progress", data: {} }] })).toBe(false);
    expect(leasesMoved({ resync: true })).toBe(true);
    expect(leasesMoved({ mode: "live" })).toBe(true);
    expect(leasesMoved({ mode: "poll" })).toBe(false);
  });
});
