import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PayloadLocalEntry } from "../api/ps5";
import { installWindowStub } from "../test-utils/storage";
import { chainFileFor, createRunTokens, pickedFilesFor, rememberPickedFile, settleBusyRows, stopBusyRows } from "./firstRunPayloads";

const entry = (payload_id: string, version: string) =>
  ({ payload_id, version, path: `/c/${payload_id}.elf`, size: 1, mtime: 1 }) as PayloadLocalEntry;

describe("the wizard's payload files", () => {
  it("sends the file the user picked over the library's copy", () => {
    expect(chainFileFor(" /me/kstuff.elf ", [entry("kstuff", "v2")], "kstuff")).toEqual({
      path: "/me/kstuff.elf",
      from: "picked",
    });
  });

  it("falls back to the copy already in the library", () => {
    expect(chainFileFor(null, [entry("kstuff", "v1")], "kstuff")).toEqual({
      path: "/c/kstuff.elf",
      from: "library",
      version: "v1",
    });
  });

  it("has nothing to send when neither is there", () => {
    expect(chainFileFor("", [entry("smp", "v2")], "kstuff")).toBeNull();
  });
});

describe("one run of the chain at a time", () => {
  it("Cancel then Run again ends the first run for good", () => {
    const runs = createRunTokens();
    const first = runs.start();
    expect(first()).toBe(true);
    runs.cancel();
    const second = runs.start();
    expect(first()).toBe(false);
    expect(second()).toBe(true);
  });

  it("a new run ends the one before without a Cancel", () => {
    const runs = createRunTokens();
    const first = runs.start();
    runs.start();
    expect(first()).toBe(false);
  });

  it("Cancel leaves no spinner", () => {
    const rows = [{ state: "ok" as const }, { state: "busy" as const }, { state: "idle" as const }];
    expect(settleBusyRows(rows, "idle").map((r) => r.state)).toEqual(["ok", "idle", "idle"]);
  });
});

describe("the picked files are kept per console", () => {
  beforeEach(() => void installWindowStub());
  afterEach(() => vi.unstubAllGlobals());

  it("so leaving the wizard and coming back does not ask again", () => {
    rememberPickedFile("living", "kstuff", "/me/kstuff.elf");
    rememberPickedFile("living", "smp", "/me/smp.elf");
    rememberPickedFile("office", "kstuff", "/me/other.elf");
    expect(pickedFilesFor("living")).toEqual({ kstuff: "/me/kstuff.elf", smp: "/me/smp.elf" });
    // A download takes its place: the app's own copy is used from then on.
    expect(rememberPickedFile("living", "kstuff", null)).toEqual({ smp: "/me/smp.elf" });
    expect(pickedFilesFor("office")).toEqual({ kstuff: "/me/other.elf" });
  });

  it("a broken record is no files, not an error", () => {
    window.localStorage.setItem("ps5upload.first_run_files.v1", '{"living":{"kstuff":5},"x":');
    expect(pickedFilesFor("living")).toEqual({});
    window.localStorage.setItem("ps5upload.first_run_files.v1", '{"living":{"kstuff":5}}');
    expect(pickedFilesFor("living")).toEqual({});
  });
});

describe("a run ended because its page was left", () => {
  it("leaves no spinner and no \"sending\", and keeps what was done", () => {
    expect(
      stopBusyRows([
        { state: "ok", note: "sent v2" },
        { state: "busy", note: "sending to 192.168.0.5:9021…" },
        { state: "idle" },
      ]),
    ).toEqual([{ state: "ok", note: "sent v2" }, { state: "idle", note: undefined }, { state: "idle" }]);
  });
});
