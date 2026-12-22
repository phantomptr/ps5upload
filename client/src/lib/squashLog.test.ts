import { describe, expect, it } from "vitest";

import { squashRepeats } from "./squashLog";

const miss = "[ava1] rpc method 33 -> status 12, 27 byte cause: fs_list_dir_opendir_errno_2";

describe("squashRepeats", () => {
  it("keeps the first of a run and how many followed", () => {
    expect(squashRepeats([miss, miss, miss, "[power] resting", miss].join("\n"))).toBe(
      [miss, "  [the same 2 more times]", "[power] resting", miss].join("\n"),
    );
  });

  it("does not merge different answers", () => {
    const read = "[ava1] rpc method 35 -> status 12, 19 byte cause: fs_read_stat_failed";
    expect(squashRepeats([miss, read, miss].join("\n"))).toBe([miss, read, miss].join("\n"));
  });

  it("never drops other lines, however alike", () => {
    const t = ["temp 61", "temp 62", "temp 62", "", "", "[ava1] job 1a2b: done"].join("\n");
    expect(squashRepeats(t)).toBe(t);
  });
});
