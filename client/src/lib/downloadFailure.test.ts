import { describe, expect, it } from "vitest";

import { downloadFailure } from "./downloadFailure";

const GIB = 1024 ** 3;
const stalled = {
  error: "no durable progress for 600s; giving up",
  error_reason: "ava1_no_progress",
};

describe("downloadFailure", () => {
  it("says in plain words why the connection ended it, how far it got, and that it goes on", () => {
    const text = downloadFailure(stalled, { got: 3 * GIB, total: 8 * GIB }, true);
    expect(text).toContain("No data got through");
    expect(text).toContain("3.00 GiB of 8.00 GiB had arrived.");
    expect(text).toContain("goes on from there");
    expect(text).not.toContain("durable");
  });

  it("promises nothing where it starts over, or when nothing had arrived", () => {
    expect(downloadFailure(stalled, { got: 3 * GIB, total: 8 * GIB })).not.toContain("goes on");
    expect(downloadFailure(stalled, { got: 0, total: 0 }, true)).not.toContain("goes on");
  });

  it("does not promise that a download goes on by itself once the PS5 is awake", () => {
    const rest = { error: "the PS5 is in rest mode", error_reason: "console_rest_mode" };
    const text = downloadFailure(rest, { got: 3 * GIB, total: 8 * GIB });
    expect(text).toContain("Wake it before you start the download again.");
    expect(text).not.toContain("carries on");
  });

  it("leaves every other failure as the engine words it", () => {
    const full = { error: "writing the download failed: no space", error_reason: "ava1_local_io" };
    expect(downloadFailure(full, { got: 5, total: 9 }, true)).toBe(full.error);
    expect(downloadFailure({ error: undefined }, { got: 0, total: 0 })).toBe("download failed");
  });
});
