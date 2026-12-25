import { describe, expect, it } from "vitest";

import { bottleneckCause, jobLiveFromSnapshot } from "./jobLive";

describe("job live notes", () => {
  it("maps every word the engine uses for a bottleneck", () => {
    expect(bottleneckCause("network")).toBe("network");
    expect(bottleneckCause("source")).toBe("source");
    expect(bottleneckCause("console drive")).toBe("disk");
    expect(bottleneckCause("console workers")).toBe("workers");
    expect(bottleneckCause("console memory")).toBe("memory");
    expect(bottleneckCause("none")).toBeNull();
    expect(bottleneckCause("")).toBeNull();
    expect(bottleneckCause(undefined)).toBeNull();
    expect(bottleneckCause("something new")).toBeNull();
  });

  it("carries nothing for a snapshot without the new fields", () => {
    expect(jobLiveFromSnapshot({})).toBeUndefined();
    expect(jobLiveFromSnapshot(undefined)).toBeUndefined();
    expect(jobLiveFromSnapshot({ phase: "sending", settling: false })).toBeUndefined();
  });

  it("reads the measuring phase of a RAR with entries of unknown size", () => {
    expect(
      jobLiveFromSnapshot({ phase: "measuring", measure_done_bytes: 5000 })?.measuringBytes,
    ).toBe(5000);
    expect(jobLiveFromSnapshot({ settling: true })?.measuringBytes).toBeUndefined();
  });

  it("reads the listing phase of a compressed tar with how much of the archive is read", () => {
    const live = jobLiveFromSnapshot({
      phase: "listing",
      listing_done_bytes: 300,
      listing_total_bytes: 1000,
    });
    expect([live?.listingDoneBytes, live?.listingTotalBytes]).toEqual([300, 1000]);
    expect(jobLiveFromSnapshot({ settling: true })?.listingDoneBytes).toBeUndefined();
  });

  it("reads the skipping phase with its byte counts", () => {
    expect(
      jobLiveFromSnapshot({
        phase: "skipping",
        skip_done_bytes: 5,
        skip_total_bytes: 20,
      }),
    ).toEqual({
      skipping: true,
      skipDoneBytes: 5,
      skipTotalBytes: 20,
      bottleneck: null,
      settling: false,
    });
  });

  it("reads the bottleneck live, or from the finished job's commit ack", () => {
    expect(jobLiveFromSnapshot({ bottleneck: "console drive" })?.bottleneck).toBe("disk");
    expect(
      jobLiveFromSnapshot({ commit_ack: { bottleneck: "source" } })?.bottleneck,
    ).toBe("source");
  });

  it("settling is true only when the engine says so", () => {
    expect(jobLiveFromSnapshot({ settling: true })?.settling).toBe(true);
    expect(jobLiveFromSnapshot({ settling: undefined })).toBeUndefined();
  });

  it("verifying (#783) shows while the console reads files back, never while settling", () => {
    expect(jobLiveFromSnapshot({ verifying: true })?.verifying).toBe(true);
    expect(jobLiveFromSnapshot({ verifying: false })).toBeUndefined();
    const both = jobLiveFromSnapshot({ verifying: true, settling: true });
    expect(both?.settling).toBe(true);
    expect(both?.verifying).toBeUndefined();
  });

  it("carries what the read-back has left only while verifying, within its total (#873)", () => {
    expect(
      jobLiveFromSnapshot({ verifying: true, verify_left_bytes: 30, verify_total_bytes: 100 }),
    ).toMatchObject({ verifying: true, verifyLeft: 30, verifyTotal: 100 });
    expect(
      jobLiveFromSnapshot({ verifying: true, verify_left_bytes: 300, verify_total_bytes: 100 }),
    ).toMatchObject({ verifyLeft: 100, verifyTotal: 100 });
    // an older helper sends no figures
    expect(jobLiveFromSnapshot({ verifying: true })).not.toHaveProperty("verifyTotal");
    // never outside the read-back
    expect(
      jobLiveFromSnapshot({
        settling: true,
        verifying: true,
        verify_left_bytes: 30,
        verify_total_bytes: 100,
      }),
    ).not.toHaveProperty("verifyTotal");
  });

  it("says the console is quiet only from a minute on (#873)", () => {
    expect(jobLiveFromSnapshot({ console_quiet_ms: 5_000 })).toBeUndefined();
    expect(jobLiveFromSnapshot({ verifying: true, console_quiet_ms: 59_999 })).not.toHaveProperty(
      "quietMs",
    );
    expect(jobLiveFromSnapshot({ console_quiet_ms: 60_000 })?.quietMs).toBe(60_000);
    expect(
      jobLiveFromSnapshot({ verifying: true, console_quiet_ms: 600_000 }),
    ).toMatchObject({ verifying: true, quietMs: 600_000 });
    expect(jobLiveFromSnapshot({ console_quiet_ms: null })).toBeUndefined();
  });

  it("carries the settle counts only while settling, never below zero or above the total", () => {
    expect(
      jobLiveFromSnapshot({ settling: true, settle_files_left: 30, settle_files_total: 100 }),
    ).toMatchObject({ settling: true, settleLeft: 30, settleTotal: 100 });
    expect(
      jobLiveFromSnapshot({ settling: true, settle_files_left: 30, settle_files_total: 10 }),
    ).toMatchObject({ settleLeft: 30, settleTotal: 30 });
    expect(jobLiveFromSnapshot({ settling: true })).not.toHaveProperty("settleLeft");
    expect(jobLiveFromSnapshot({ settle_files_left: 3 })).toBeUndefined();
  });

  it("carries the console's settle warning from a finished job's commit_ack, and only then", () => {
    const warned = jobLiveFromSnapshot({
      commit_ack: { warning: "files are still being made durable on the console" },
    });
    expect(warned?.unsettled).toBe(true);
    expect(jobLiveFromSnapshot({ commit_ack: { bottleneck: "network" } })?.unsettled).toBeFalsy();
    expect(jobLiveFromSnapshot({ commit_ack: { warning: "" } })).toBeUndefined();
    expect(jobLiveFromSnapshot({ commit_ack: { warning: null } })).toBeUndefined();
  });
});

describe("a console-to-console copy's route (#433)", () => {
  it("is direct while running and after, with no reason", () => {
    expect(jobLiveFromSnapshot({ route: "direct" })).toMatchObject({ route: "direct" });
    expect(jobLiveFromSnapshot({ commit_ack: { route: "direct", route_reason: null } })?.routeReason).toBeUndefined();
  });

  it("through this computer carries why", () => {
    const live = jobLiveFromSnapshot({
      commit_ack: { route: "relay", route_reason: "the consoles could not connect to each other" },
    });
    expect(live?.route).toBe("relay");
    expect(live?.routeReason).toBe("the consoles could not connect to each other");
  });

  it("ignores a route word it does not know", () => {
    expect(jobLiveFromSnapshot({ route: "carrier pigeon" })).toBeUndefined();
  });
});

describe("job live notes › USB Ethernet adapter link", () => {
  it("reads which network a transfer takes, and the adapter's speed", () => {
    expect(jobLiveFromSnapshot({ link: "usb", link_mbps: 2500 })).toMatchObject({ link: "usb", linkMbps: 2500 });
    expect(jobLiveFromSnapshot({ link: "usb" })).toMatchObject({ link: "usb" });
    expect(jobLiveFromSnapshot({ link: "usb", link_mbps: 0 })?.linkMbps).toBeUndefined();
    const viaConsole = jobLiveFromSnapshot({ link: "console", link_mbps: 2500 });
    expect(viaConsole?.link).toBe("console");
    expect(viaConsole?.linkMbps).toBeUndefined();
  });

  it("carries nothing for a console without an adapter, or a word it does not know", () => {
    expect(jobLiveFromSnapshot({ link: null, link_mbps: null })).toBeUndefined();
    expect(jobLiveFromSnapshot({ link: "wifi" })).toBeUndefined();
    expect(jobLiveFromSnapshot({ bottleneck: "network" })?.link).toBeUndefined();
  });

  it("keeps the console-to-console route apart from the link", () => {
    const live = jobLiveFromSnapshot({ route: "direct", link: "usb", link_mbps: 10000 });
    expect([live?.route, live?.link, live?.linkMbps]).toEqual(["direct", "usb", 10000]);
  });
});

describe("damaged data and changed files", () => {
  it("reads them from a running job and from a finished one", () => {
    expect(jobLiveFromSnapshot({ damaged_blocks: 2 })).toMatchObject({ damagedBlocks: 2 });
    expect(
      jobLiveFromSnapshot({
        commit_ack: { damaged_blocks: 4, files_restarted: 1, changed_count: 30, changed_files: ["a", 5, "b"] },
      }),
    ).toMatchObject({ damagedBlocks: 4, filesRestarted: 1, changedCount: 30, changedFiles: ["a", "b"] });
  });
  it("says nothing for a job that went well", () => {
    expect(jobLiveFromSnapshot({ commit_ack: { damaged_blocks: 0, files_restarted: 0 } })).toBeUndefined();
  });
});
