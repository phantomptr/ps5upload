import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

// The pipeline is faked: start/buildImage finish at once and leave a done result.
const calls: { kind: "pkg" | "image" | "swap"; args: unknown[] }[] = [];
type FakePipeline = {
  phase: string;
  packagePath?: string;
  message?: string;
  source?: string;
  stage?: string;
  mode?: string;
  checking?: string;
  attached?: boolean;
  unchecked?: { path: string; bytes: number };
};
let pipeline: FakePipeline = { phase: "idle" };
const watchers = new Set<(s: { pipeline: FakePipeline }, prev: { pipeline: FakePipeline }) => void>();
/** The pipeline changes as the real store's does: its watchers hear of it. */
function setPipeline(next: FakePipeline) {
  const prev = pipeline;
  pipeline = next;
  for (const w of Array.from(watchers)) w({ pipeline: next }, { pipeline: prev });
}
vi.mock("../state/fpkgConversion", () => ({
  isArchiveSource: (path: string) => /\.(zip|7z|rar|tar|zst)$/i.test(path.trim()),
  failureText: (p: { message?: string }) => p.message ?? "",
  useFpkgConversion: {
    getState: () => ({
      pipeline,
      start: async (...args: unknown[]) => {
        // As the real one: nothing starts under a run that is going.
        if (pipeline.phase === "running") return;
        calls.push({ kind: "pkg", args });
        pipeline = { phase: "done", packagePath: "/out/Game.pkg" };
      },
      buildImage: async (...args: unknown[]) => {
        calls.push({ kind: "image", args });
        pipeline = { phase: "done", packagePath: "/out/Game.ffpfsc" };
      },
      retryInstall: async (...args: unknown[]) => {
        calls.push({ kind: "swap", args });
        pipeline = { phase: "done", packagePath: pipeline.packagePath };
      },
      cancel: async () => {},
      attachRunning: async () => {},
    }),
    setState: (next: { pipeline: FakePipeline }) => {
      pipeline = next.pipeline;
    },
    subscribe: (w: (s: { pipeline: FakePipeline }, prev: { pipeline: FakePipeline }) => void) => {
      watchers.add(w);
      return () => watchers.delete(w);
    },
  },
}));
const lib = vi.hoisted(() => ({ installStream: vi.fn(), uploadInstall: vi.fn() }));
vi.mock("../state/pkgLibrary", () => ({ pkgLibraryStore: () => ({ getState: () => lib }) }));

import { fpkg } from "../api/fpkg";
import { handOff, installConvertRunner } from "./convertQueueRunner";
import { useConvertQueue, type ConvertItem } from "../state/convertQueue";

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

describe("the Convert queue's runner (bug: a queued image came out as a .pkg)", () => {
  beforeEach(() => {
    calls.length = 0;
    pipeline = { phase: "idle" };
    installConvertRunner();
    useConvertQueue.setState({ items: [], running: false });
  });

  it("builds a queued compressed image as that image, never a package", async () => {
    useConvertQueue.getState().add({
      source: "/games/Game-app",
      compression: "smallest",
      build: { kind: "image", format: "ffpfs", compress: true },
      then: "keep",
      host: null,
    });
    await useConvertQueue.getState().start();
    await flush();
    expect(calls).toHaveLength(1);
    expect(calls[0].kind).toBe("image");
    // source, outputDir, compress, format, no upload, no LZ4 packs, no password, no keep-both,
    // and no choices of its own: the current settings apply
    expect(calls[0].args).toEqual([
      "/games/Game-app",
      undefined,
      true,
      "ffpfs",
      undefined,
      undefined,
      undefined,
      undefined,
      { fullVerify: undefined, imageLevel: undefined },
    ]);
    const item = useConvertQueue.getState().items[0];
    expect(item.status).toBe("done");
    expect(item.packagePath).toBe("/out/Game.ffpfsc");
  });

  it("keeps the LZ4 asset-pack choice of a queued .exfat", async () => {
    useConvertQueue.getState().add({
      source: "/games/Ampr-app",
      compression: "balanced",
      build: { kind: "image", format: "exfat", compress: false, lz4: { profileToml: "[x]" } },
      then: "keep",
      host: null,
    });
    await useConvertQueue.getState().start();
    await flush();
    expect(calls[0].args[5]).toEqual({ profileToml: "[x]" });
  });

  it("leaves the backport out of a queued game only when it was added that way", async () => {
    const add = (source: string, removeBackport?: boolean) =>
      useConvertQueue.getState().add({
        source,
        compression: "balanced",
        build: { kind: "image", format: "ffpkg", compress: false },
        then: "keep",
        host: null,
        removeBackport,
      });
    add("/games/Ported-app", true);
    add("/games/Plain-app");
    await useConvertQueue.getState().start();
    await flush();
    expect(calls).toHaveLength(2);
    expect(calls[0].args[8]).toMatchObject({ removeBackport: true });
    expect(calls[1].args[8]).not.toHaveProperty("removeBackport");
  });

  it("keeps a queued game's choice to unpack its asset packs", async () => {
    useConvertQueue.getState().add({
      source: "/games/Packed-app",
      compression: "balanced",
      build: { kind: "image", format: "exfat", compress: false, unpackPacks: true },
      then: "keep",
      host: null,
    });
    await useConvertQueue.getState().start();
    await flush();
    expect(calls[0].args[8]).toMatchObject({ unpackPacks: true });
  });

  it("sends a queued image on to the PS5 when asked", async () => {
    useConvertQueue.getState().add({
      source: "/games/Game-app",
      compression: "balanced",
      build: { kind: "image", format: "exfat", compress: false },
      imageDest: { volume: "/mnt/ext0", subpath: "homebrew" },
      then: "upload",
      host: "10.0.0.2",
      deleteAfterInstall: true,
    });
    await useConvertQueue.getState().start();
    await flush();
    expect(calls[0].args[4]).toEqual({ host: "10.0.0.2", volume: "/mnt/ext0", subpath: "homebrew", deleteAfter: true });
  });

  it("keeps a queued package's choice to unpack its asset packs and leave out the emulator (#933)", async () => {
    useConvertQueue.getState().add({
      source: "/games/Packed-app",
      compression: "balanced",
      build: { kind: "pkg", unpackPacks: true, leaveOutAmprEmu: true },
      then: "keep",
      host: null,
      addAmprEmu: false,
      amprEmuBuild: "ampr-emu-ng",
    });
    useConvertQueue.getState().add({
      source: "/games/Plain-app",
      compression: "balanced",
      build: { kind: "pkg" },
      then: "keep",
      host: null,
    });
    await useConvertQueue.getState().start();
    await flush();
    expect(calls.map((c) => c.kind)).toEqual(["pkg", "pkg"]);
    expect(calls[0].args[0]).toMatchObject({
      source: "/games/Packed-app",
      unpackPacks: true,
      leaveOutAmprEmu: true,
      amprEmu: { add: false, build: "ampr-emu-ng" },
    });
    const plain = calls[1].args[0] as Record<string, unknown>;
    expect(plain).not.toHaveProperty("unpackPacks");
    expect(plain).not.toHaveProperty("leaveOutAmprEmu");
  });

  it("keeps a queued plain game's choice to leave out its AMPR emulator, with nothing unpacked", async () => {
    useConvertQueue.getState().add({
      source: "/games/PlainEmu-app",
      compression: "balanced",
      build: { kind: "pkg", leaveOutAmprEmu: true },
      packs: "none",
      plainAmprEmu: true,
      then: "keep",
      host: null,
      addAmprEmu: true,
      amprEmuBuild: "ampr_emu",
    });
    await useConvertQueue.getState().start();
    await flush();
    const req = calls[0].args[0] as Record<string, unknown>;
    expect(req).toMatchObject({ source: "/games/PlainEmu-app", leaveOutAmprEmu: true });
    expect(req).not.toHaveProperty("unpackPacks");
    expect(req).not.toHaveProperty("amprEmu");
  });

  // A game added without being checked under ① (several picked at once, a folder of games)
  // has had no choice made for its asset packs. ① unpacks them unless unticked, so the queue
  // looks at the game when its turn comes and does the same.
  it("unpacks the asset packs of a queued package nobody decided for, as ① would", async () => {
    const inspect = vi.spyOn(fpkg, "inspect").mockImplementation(
      async (source: string) =>
        ({ packs: source.includes("Packed") ? "zstd" : undefined, ps4_game: source.includes("PS4") }) as never,
    );
    const add = (source: string, over: Partial<ConvertItem> = {}) =>
      useConvertQueue.getState().add({ source, compression: "balanced", then: "keep", host: null, ...over });
    add("/games/Packed-unchecked", { build: { kind: "pkg" } });
    add("/games/Plain-unchecked", { build: { kind: "pkg" } });
    // No build at all: an item queued before images could be.
    add("/games/Packed-older");
    // A PS4 game in a folder that happens to hold packs is not a PS5 package's business.
    add("/games/Packed-PS4", { build: { kind: "pkg" } });
    // Checked under ① and unticked there: the packs stay, and nothing is looked at again.
    add("/games/Packed-kept", { build: { kind: "pkg" }, packs: "zstd" });
    // Unticked in the queue's own options.
    add("/games/Packed-unticked", { build: { kind: "pkg", unpackPacks: false } });
    // Checked and in no packs.
    add("/games/Packed-in-name-only", { build: { kind: "pkg" }, packs: "none" });
    // An archive is not looked inside until its build unpacks it.
    add("/dl/Packed.zip", { build: { kind: "pkg" } });
    await useConvertQueue.getState().start();
    await flush();
    await flush();
    const built = Object.fromEntries(
      calls.map((c) => {
        const req = c.args[0] as { source: string; unpackPacks?: boolean };
        return [req.source, !!req.unpackPacks];
      }),
    );
    expect(built).toEqual({
      "/games/Packed-unchecked": true,
      "/games/Plain-unchecked": false,
      "/games/Packed-older": true,
      "/games/Packed-PS4": false,
      "/games/Packed-kept": false,
      "/games/Packed-unticked": false,
      "/games/Packed-in-name-only": false,
      "/dl/Packed.zip": false,
    });
    expect(inspect.mock.calls.map((c) => c[0])).toEqual([
      "/games/Packed-unchecked",
      "/games/Plain-unchecked",
      "/games/Packed-older",
      "/games/Packed-PS4",
    ]);
    inspect.mockRestore();
  });

  it("builds a queued package as it is when the game can't be looked at first", async () => {
    const inspect = vi.spyOn(fpkg, "inspect").mockRejectedValue(new Error("engine down"));
    useConvertQueue.getState().add({ source: "/games/Packed-app", compression: "balanced", build: { kind: "pkg" }, then: "keep", host: null });
    await useConvertQueue.getState().start();
    await flush();
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0]).not.toHaveProperty("unpackPacks");
    inspect.mockRestore();
  });

  it("still builds a package for an item queued as one (and for older items with no choice)", async () => {
    useConvertQueue.getState().add({ source: "/games/Old-app", compression: "balanced", then: "keep", host: null });
    await useConvertQueue.getState().start();
    await flush();
    expect(calls[0].kind).toBe("pkg");
  });

  it("leaves the next game Waiting while a build started by hand runs", async () => {
    pipeline = { phase: "running" };
    useConvertQueue.getState().add({ source: "/games/Next-app", compression: "balanced", then: "keep", host: null });
    void useConvertQueue.getState().start();
    await flush();
    expect(calls).toHaveLength(0);
    expect(useConvertQueue.getState().items[0].status).toBe("pending");
    useConvertQueue.getState().stop();
  });

  it("#669: a queued game is built with its own choices, not whatever is set now", async () => {
    useConvertQueue.getState().add({
      source: "/games/Own-app",
      outputDir: "  /mine/out  ",
      keepBoth: true,
      compression: "stored",
      build: { kind: "image", format: "ffpkg", compress: true },
      fullVerify: true,
      imageLevel: "smallest",
      then: "keep",
      host: null,
    });
    await useConvertQueue.getState().start();
    await flush();
    expect(calls[0].args).toEqual([
      "/games/Own-app",
      "/mine/out",
      true,
      "ffpkg",
      undefined,
      undefined,
      undefined,
      true,
      { fullVerify: true, imageLevel: "smallest" },
    ]);
  });

  it("a queued image keeps the AMPR emulator choice it was added with", async () => {
    useConvertQueue.getState().add({
      source: "/games/Emu-app",
      compression: "balanced",
      build: { kind: "image", format: "exfat", compress: false },
      addAmprEmu: false,
      amprEmuBuild: "ampr-emu-ng",
      then: "keep",
      host: null,
    });
    await useConvertQueue.getState().start();
    await flush();
    expect(calls[0].args[8]).toEqual({
      fullVerify: undefined,
      imageLevel: undefined,
      addAmprEmu: false,
      amprEmuBuild: "ampr-emu-ng",
    });
  });

  it("#669: a game changed to an image while it waited still uploads, to the destination set now", async () => {
    useConvertQueue.getState().add({
      source: "/games/Changed-app",
      compression: "balanced",
      build: { kind: "image", format: "exfat", compress: false },
      then: "upload",
      host: "10.0.0.2",
    });
    await useConvertQueue.getState().start();
    await flush();
    const plan = calls[0].args[4] as { host: string; subpath: string } | undefined;
    expect(plan?.host).toBe("10.0.0.2");
    expect(plan?.subpath).toBeTruthy();
  });
});

describe("handing a built package to the console (delete after install)", () => {
  const item = { host: "10.0.0.2", then: "install", deleteAfterInstall: true } as unknown as ConvertItem;
  const del = vi.spyOn(fpkg, "deletePackage");
  const deletes = () => del.mock.calls;
  beforeEach(() => {
    del.mockReset();
    del.mockResolvedValue({ ok: true });
    lib.installStream.mockReset();
    lib.uploadInstall.mockReset();
  });

  it("deletes the package once its install is confirmed", async () => {
    lib.installStream.mockResolvedValue({ ok: true });
    expect(await handOff(item, "/out/G.pkg")).toEqual({ ok: true, message: undefined });
    expect(deletes()).toEqual([["/out/G.pkg"]]);
  });

  it("keeps the package when the PS5 took the install but it could not be confirmed", async () => {
    lib.installStream.mockResolvedValue({ ok: true, unverified: true, message: "Check the PS5. The package was kept." });
    expect(await handOff(item, "/out/G.pkg")).toEqual({
      ok: true,
      unverified: true,
      message: "Check the PS5. The package was kept.",
    });
    expect(deletes()).toEqual([]);
    // The upload route reports the same way.
    lib.uploadInstall.mockResolvedValue({ ok: true, unverified: true, message: "kept" });
    await handOff({ ...item, then: "upload" } as ConvertItem, "/out/G.pkg");
    expect(deletes()).toEqual([]);
  });

  it("keeps the package when the install failed", async () => {
    lib.installStream.mockResolvedValue({ ok: false, message: "refused" });
    expect(await handOff(item, "/out/G.pkg")).toEqual({ ok: false, message: "refused" });
    expect(deletes()).toEqual([]);
  });
});

// 13.0.6: Check and finish (#1002) pressed while the Convert queue has games.
describe("a written package's Check and finish beside the Convert queue", () => {
  beforeEach(() => {
    calls.length = 0;
    pipeline = { phase: "idle" };
    lib.installStream.mockReset();
    installConvertRunner();
    useConvertQueue.setState({ items: [], running: false, armed: false });
  });

  it("is not taken for the next game's build when pressed while that game is looked at", async () => {
    // The queue's next game is being looked at (asset packs?): the engine has not answered yet.
    let looked: (v: null) => void = () => {};
    const inspect = vi.spyOn(fpkg, "inspect").mockImplementation(
      () => new Promise((resolve) => (looked = resolve as unknown as (v: null) => void)) as ReturnType<typeof fpkg.inspect>,
    );
    useConvertQueue.getState().add({ source: "/games/Next-app", compression: "balanced", then: "keep", host: null });
    void useConvertQueue.getState().start();
    await flush();
    expect(inspect).toHaveBeenCalledTimes(1);
    // Check and finish is pressed now: its run has the pipeline.
    setPipeline({ phase: "running", source: "/out/Old.pkg.partial", stage: "verify", mode: "convert", checking: "/out/Old.pkg.partial" });
    looked(null);
    await flush();
    // The queued game has not started under it, and is still being made.
    expect(calls).toHaveLength(0);
    expect(useConvertQueue.getState().items[0].status).toBe("running");
    // The check ends: its package is its own, and the queued game is built after it.
    setPipeline({ phase: "done", packagePath: "/out/Old.pkg", source: "/out/Old.pkg.partial", mode: "convert" });
    await flush();
    expect(calls).toHaveLength(1);
    const item = useConvertQueue.getState().items[0];
    expect(item.status).toBe("done");
    expect(item.packagePath).toBe("/out/Game.pkg");
    expect(useConvertQueue.getState().running).toBe(false);
    inspect.mockRestore();
  });

  it("lets the queued game whose build left the package go on once it is checked", async () => {
    lib.installStream.mockResolvedValue({ ok: true });
    useConvertQueue.setState({
      items: [
        {
          id: "c1",
          source: "/games/Big-app",
          compression: "balanced",
          then: "stream",
          host: "10.0.0.2",
          status: "failed",
          error: "The engine stopped during this step",
          unchecked: "/out/Big.pkg.partial",
        },
        { id: "c2", source: "/games/Other-app", compression: "balanced", then: "keep", host: null, status: "failed", error: "x" },
      ],
    });
    // Found in the output folder later, and finished from there.
    setPipeline({ phase: "running", source: "/out/Big.pkg.partial", stage: "verify", mode: "convert", checking: "/out/Big.pkg.partial" });
    setPipeline({ phase: "done", packagePath: "/out/Big.pkg", source: "/out/Big.pkg.partial", mode: "convert" });
    await flush();
    expect(lib.installStream).toHaveBeenCalledWith("/out/Big.pkg", "10.0.0.2");
    const [big, other] = useConvertQueue.getState().items;
    expect(big).toMatchObject({ status: "done", packagePath: "/out/Big.pkg" });
    expect(big.error).toBeUndefined();
    expect(big.unchecked).toBeUndefined();
    expect(other.status).toBe("failed");
    // Once only.
    setPipeline({ phase: "running", source: "/out/Big.pkg.partial", stage: "verify", mode: "convert", checking: "/out/Big.pkg.partial" });
    setPipeline({ phase: "done", packagePath: "/out/Big.pkg", source: "/out/Big.pkg.partial", mode: "convert" });
    await flush();
    expect(lib.installStream).toHaveBeenCalledTimes(1);
  });

  it("does not install a console dump's package beside the dump", async () => {
    useConvertQueue.setState({
      items: [
        {
          id: "c1",
          source: "ps5://10.0.0.2/data/homebrew/Dump-app",
          compression: "balanced",
          then: "stream",
          host: "10.0.0.2",
          status: "failed",
          error: "x",
          unchecked: "/out/Dump.pkg.partial",
        },
      ],
    });
    setPipeline({ phase: "running", source: "/out/Dump.pkg.partial", stage: "verify", mode: "convert", checking: "/out/Dump.pkg.partial" });
    setPipeline({ phase: "done", packagePath: "/out/Dump.pkg", source: "/out/Dump.pkg.partial", mode: "convert" });
    await flush();
    expect(lib.installStream).not.toHaveBeenCalled();
    expect(useConvertQueue.getState().items[0].status).toBe("failed");
  });

  // 13.0.6: a console dump's build followed after a reload ended at its package, and the queue
  // then installed the package beside the dump (which the console registers over the install).
  it("swaps a console dump for the package of a build followed after a reload, never beside it", async () => {
    const dump = "ps5://10.0.0.2/data/homebrew/Dump-app";
    pipeline = { phase: "done", packagePath: "/out/Dump.pkg", source: dump, attached: true };
    useConvertQueue.getState().add({ source: dump, compression: "balanced", then: "stream", host: "10.0.0.2" });
    await useConvertQueue.getState().start();
    await flush();
    expect(calls).toEqual([{ kind: "swap", args: ["10.0.0.2", "stream"] }]);
    expect(lib.installStream).not.toHaveBeenCalled();
    expect(useConvertQueue.getState().items[0]).toMatchObject({ status: "done", packagePath: "/out/Dump.pkg" });
  });

  it("records the unchecked package on the game whose build left it", async () => {
    const start = vi.fn(async () => {
      pipeline = { phase: "failed", message: "The engine stopped", unchecked: { path: "/out/Game.pkg.partial", bytes: 5 } };
    });
    const real = (await import("../state/fpkgConversion")).useFpkgConversion.getState;
    const spy = vi
      .spyOn((await import("../state/fpkgConversion")).useFpkgConversion, "getState")
      .mockImplementation(() => ({ ...real(), start }) as ReturnType<typeof real>);
    useConvertQueue.getState().add({
      source: "/games/Game-app",
      compression: "balanced",
      build: { kind: "pkg", unpackPacks: false },
      then: "keep",
      host: null,
    });
    await useConvertQueue.getState().start();
    await flush();
    spy.mockRestore();
    expect(useConvertQueue.getState().items[0]).toMatchObject({ status: "failed", unchecked: "/out/Game.pkg.partial" });
  });

  // The queue was to start after a hand-started build; that build failed in its last step and
  // is finished by its check: the queue starts once that result is put away, as it would have.
  it("starts the waiting queue after the failed build is finished by its check", async () => {
    const { useUploadSettingsStore } = await import("../state/uploadSettings");
    const { startAfterBuild } = await import("../state/convertQueue");
    useUploadSettingsStore.setState({ queueAutoStart: true });
    pipeline = { phase: "running", source: "/games/Hand-app", stage: "write", mode: "convert" };
    useConvertQueue.getState().add({
      source: "/games/Queued-app",
      compression: "balanced",
      build: { kind: "pkg", unpackPacks: false },
      then: "keep",
      host: null,
    });
    startAfterBuild(true);
    expect(useConvertQueue.getState().armed).toBe(true);
    setPipeline({ phase: "failed", source: "/games/Hand-app", mode: "convert", unchecked: { path: "/out/Hand.pkg.partial", bytes: 5 } });
    expect(useConvertQueue.getState().armed).toBe(false);
    setPipeline({ phase: "running", source: "/games/Hand-app", stage: "verify", mode: "convert", checking: "/out/Hand.pkg.partial" });
    expect(useConvertQueue.getState().armed).toBe(true);
    setPipeline({ phase: "done", packagePath: "/out/Hand.pkg", source: "/games/Hand-app", mode: "convert" });
    await flush();
    expect(calls).toHaveLength(0);
    setPipeline({ phase: "idle" });
    await flush();
    expect(calls).toHaveLength(1);
    expect(useConvertQueue.getState().items[0].status).toBe("done");
  });

  it("leaves the queue waiting for Start when the failed build is put away unchecked", async () => {
    const { useUploadSettingsStore } = await import("../state/uploadSettings");
    const { startAfterBuild } = await import("../state/convertQueue");
    useUploadSettingsStore.setState({ queueAutoStart: true });
    pipeline = { phase: "running", source: "/games/Hand-app", stage: "write", mode: "convert" };
    useConvertQueue.getState().add({ source: "/games/Queued-app", compression: "balanced", build: { kind: "pkg", unpackPacks: false }, then: "keep", host: null });
    startAfterBuild(true);
    setPipeline({ phase: "failed", source: "/games/Hand-app", mode: "convert", unchecked: { path: "/out/Hand.pkg.partial", bytes: 5 } });
    setPipeline({ phase: "idle" });
    // Another package's check, later: not that build's.
    setPipeline({ phase: "running", source: "/out/Else.pkg.partial", stage: "verify", mode: "convert", checking: "/out/Else.pkg.partial" });
    setPipeline({ phase: "done", packagePath: "/out/Else.pkg", source: "/out/Else.pkg.partial", mode: "convert" });
    setPipeline({ phase: "idle" });
    await flush();
    expect(calls).toHaveLength(0);
    expect(useConvertQueue.getState().armed).toBe(false);
  });
});
