import { beforeEach, describe, expect, it } from "vitest";

import {
  IDLE_ARCHIVE_OPS,
  archiveOpsForHost,
  fsArchiveOpHandle,
  useFsArchiveOpStore,
} from "./fsArchiveOp";

const A = "192.168.0.5";
const B = "192.168.0.6";

describe("fsArchiveOp", () => {
  beforeEach(() => useFsArchiveOpStore.setState({ byHost: {} }));

  it("keeps a run outside the screen, per console", () => {
    const a = fsArchiveOpHandle(A);
    const opId = a.begin("extract", "game.rar");
    expect(opId).not.toBeNull();
    a.setProgress("extract", opId!, 10, 100);
    // A screen mounted later (or again) reads the same run.
    expect(archiveOpsForHost(useFsArchiveOpStore.getState(), `${A}:9113`).extract).toEqual({
      name: "game.rar",
      opId,
      done: 10,
      total: 100,
      stopping: false,
    });
    expect(archiveOpsForHost(useFsArchiveOpStore.getState(), B)).toBe(IDLE_ARCHIVE_OPS);
    expect(a.current("unpack")).toBeNull();
  });

  it("refuses a second run of the same kind on one console, not on another", () => {
    const a = fsArchiveOpHandle(A);
    expect(a.begin("extract", "one.zip")).not.toBeNull();
    expect(a.begin("extract", "two.zip")).toBeNull();
    expect(a.current("extract")?.name).toBe("one.zip");
    expect(a.begin("unpack", "g.ffpfsc")).not.toBeNull();
    expect(fsArchiveOpHandle(B).begin("extract", "two.zip")).not.toBeNull();
  });

  it("ignores progress and the end of a run that is not the current one", () => {
    const a = fsArchiveOpHandle(A);
    const opId = a.begin("unpack", "g.ffpfsc")!;
    a.setProgress("unpack", opId + 1, 5, 10);
    a.end("unpack", opId + 1);
    expect(a.current("unpack")).toMatchObject({ opId, done: 0, total: 0 });
    a.setStopping("unpack");
    expect(a.current("unpack")?.stopping).toBe(true);
    a.end("unpack", opId);
    expect(a.current("unpack")).toBeNull();
  });

  it("counts changes per console and keeps them when a run ends", () => {
    const a = fsArchiveOpHandle(A);
    const opId = a.begin("extract", "one.zip")!;
    a.touch();
    a.end("extract", opId);
    expect(archiveOpsForHost(useFsArchiveOpStore.getState(), A).changed).toBe(1);
    expect(archiveOpsForHost(useFsArchiveOpStore.getState(), B).changed).toBe(0);
  });
});
