import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/invokeLogged", () => ({ invoke: vi.fn(async () => ({ ok: true })) }));
import { invoke } from "../lib/invokeLogged";
import { fpkg } from "./fpkg";

describe("fpkg.deletePackage", () => {
  it("asks the engine to delete exactly that package", async () => {
    await fpkg.deletePackage("/out/PPSA01234.pkg");
    expect(invoke).toHaveBeenCalledWith("fpkg_delete", { path: "/out/PPSA01234.pkg" });
  });
});

describe("fpkg.estimate", () => {
  it("asks for the estimates on their own, apart from the check", async () => {
    await fpkg.estimate("/games/a");
    expect(invoke).toHaveBeenCalledWith("fpkg_estimate", { source: "/games/a" });
  });
});

describe("fpkg.rebuildImageAmprIndex", () => {
  // A second Rebuild of the same image found `<name>-edited` taken and failed (409).
  it("numbers the edited copy when an earlier rebuild already made one", async () => {
    await fpkg.rebuildImageAmprIndex("/games/G.exfat");
    expect(invoke).toHaveBeenCalledWith("exfat_build", {
      source: "/games/G.exfat",
      edits: [],
      rebuildAmprIndex: true,
      keepBoth: true,
    });
  });
});

describe("fpkg.buildImage", () => {
  // A queued game is built with the AMPR emulator choice it was added with, not whatever is set
  // when its turn comes; with none of its own, the current setting.
  it("sends the build's own AMPR emulator choice over the setting", async () => {
    const { useConvertPrefs } = await import("../state/convertPrefs");
    useConvertPrefs.setState({ addAmprEmu: true, amprEmuBuild: "ampr_emu" });
    await fpkg.buildImage("/games/G", "/out", "exfat", false, undefined, undefined, false, undefined, undefined, false, {
      add: false,
      build: "ampr-emu-ng",
    });
    expect(invoke).toHaveBeenLastCalledWith(
      "exfat_build",
      expect.objectContaining({ addAmprEmu: false, amprEmuBuild: "ampr-emu-ng" }),
    );
    await fpkg.buildImage("/games/G", "/out");
    expect(invoke).toHaveBeenLastCalledWith(
      "exfat_build",
      expect.objectContaining({ addAmprEmu: true, amprEmuBuild: "ampr_emu" }),
    );
  });
});

describe("fpkg.build", () => {
  // #933: a package of a game in asset packs can hold its plain files and leave the emulator out.
  it("sends unpacking and leaving out the AMPR emulator, with the emulator choice", async () => {
    const { useConvertPrefs } = await import("../state/convertPrefs");
    useConvertPrefs.setState({ addAmprEmu: true, amprEmuBuild: "ampr_emu" });
    await fpkg.build({ source: "/games/P", unpackPacks: true, leaveOutAmprEmu: true });
    expect(invoke).toHaveBeenLastCalledWith(
      "fpkg_build",
      expect.objectContaining({
        source: "/games/P",
        unpackPacks: true,
        leaveOutAmprEmu: true,
        addAmprEmu: true,
        amprEmuBuild: "ampr_emu",
      }),
    );
    // A queued game's own emulator choice wins over the setting.
    await fpkg.build({ source: "/games/P", unpackPacks: true, amprEmu: { add: false, build: "ampr-emu-ng" } });
    const own = vi.mocked(invoke).mock.lastCall?.[1] as Record<string, unknown>;
    expect(own).toMatchObject({ unpackPacks: true, addAmprEmu: false, amprEmuBuild: "ampr-emu-ng" });
    expect(own).not.toHaveProperty("leaveOutAmprEmu");
  });

  it("leaves a plain package's call as it was", async () => {
    await fpkg.build({ source: "/games/G" });
    const args = vi.mocked(invoke).mock.lastCall?.[1] as Record<string, unknown>;
    for (const key of ["unpackPacks", "leaveOutAmprEmu", "addAmprEmu", "amprEmuBuild"]) {
      expect(args).not.toHaveProperty(key);
    }
  });

  it("sends a plain game's emulator left out alone, with no unpack or emulator choice", async () => {
    await fpkg.build({ source: "/games/G", leaveOutAmprEmu: true });
    const args = vi.mocked(invoke).mock.lastCall?.[1] as Record<string, unknown>;
    expect(args).toMatchObject({ source: "/games/G", leaveOutAmprEmu: true });
    for (const key of ["unpackPacks", "addAmprEmu", "amprEmuBuild"]) {
      expect(args).not.toHaveProperty(key);
    }
  });
});

describe("leaving out languages (#1221)", () => {
  // Nothing picked: every build call is what it was, with no languages key at all.
  it("sends no languages when none are picked, and the picked ones when some are", async () => {
    const calls = vi.mocked(invoke);
    await fpkg.build({ source: "/g", outputDir: "/out" });
    await fpkg.build({ source: "/g", outputDir: "/out", leaveOutLanguages: [] });
    await fpkg.buildImage("/g", "/out");
    await fpkg.buildImage("/g", "/out", "exfat", false, undefined, undefined, false, undefined, undefined, false, undefined, undefined, undefined, { leaveOutLanguages: [] });
    await fpkg.buildFolder("/g.exfat", "/out");
    for (const call of calls.mock.calls.slice(-5)) {
      expect(call[1]).not.toHaveProperty("leaveOutLanguages");
    }
    await fpkg.build({ source: "/g", outputDir: "/out", leaveOutLanguages: ["fr", "de"] });
    expect(invoke).toHaveBeenLastCalledWith("fpkg_build", expect.objectContaining({ leaveOutLanguages: ["fr", "de"] }));
    await fpkg.buildImage("/g", "/out", "exfat", false, undefined, undefined, false, undefined, undefined, false, undefined, undefined, undefined, { leaveOutLanguages: ["fr"] });
    expect(invoke).toHaveBeenLastCalledWith("exfat_build", expect.objectContaining({ leaveOutLanguages: ["fr"] }));
    await fpkg.buildFolder("/g.exfat", "/out", undefined, false, undefined, false, undefined, undefined, undefined, { leaveOutLanguages: ["fr"] });
    expect(invoke).toHaveBeenLastCalledWith("folder_build", expect.objectContaining({ leaveOutLanguages: ["fr"] }));
  });

  it("lists a game's languages only when asked", async () => {
    await fpkg.languages("/g");
    expect(invoke).toHaveBeenLastCalledWith("fpkg_languages", { source: "/g" });
    await fpkg.languages("/g.rar", "pw");
    expect(invoke).toHaveBeenLastCalledWith("fpkg_languages", { source: "/g.rar", archivePassword: "pw" });
  });
});
