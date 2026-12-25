import { beforeEach, describe, expect, it, vi } from "vitest";

// A game folder picked on console A whose inspection finishes after the user switched to B
// belongs to A's draft: back on A, the game info is there; B's draft is untouched.
let finishInspect: (v: unknown) => void = () => {};
let failInspect: (e: Error) => void = () => {};
vi.mock("../api/ps5", async (orig) => ({
  ...(await orig<typeof import("../api/ps5")>()),
  inspectFolder: vi.fn(() => new Promise((r, j) => ((finishInspect = r), (failInspect = j)))),
  rarInspect: vi.fn(() => new Promise((r, j) => ((finishInspect = r), (failInspect = j)))),
}));
vi.mock("../lib/tauriEnv", () => ({ isTauriEnv: () => true }));

import { useConnectionStore } from "./connection";
import { clearUploadPick, uploadSourceFor, useUploadStore, type PickedSource } from "./upload";

const A = "192.168.0.5";
const B = "192.168.0.6";
const game = { meta_source: "param.json", title: "Test Game", title_id: "PPSA01234", total_size: 1, file_count: 1 };

const switchTo = (host: string) => {
  useUploadStore.getState().switchToHost(host); // runs before setHost, as the roster does
  useConnectionStore.getState().setHost(host);
};

describe("an Upload folder pick across a console switch", () => {
  beforeEach(() => {
    useConnectionStore.getState().setHost(A);
    useUploadStore.setState({ source: null, detecting: false, detectError: null });
  });

  it("lands in the draft of the console it was picked on", async () => {
    const pick = useUploadStore.getState().pickFolder("/games/Test");
    switchTo(B);
    finishInspect({ result: game, wrapped_hint: null });
    await pick;
    expect(useUploadStore.getState().source).toBeNull();

    switchTo(A);
    const s = useUploadStore.getState().source;
    expect(s?.kind).toBe("game-folder");
    expect(s?.meta).toMatchObject({ title_id: "PPSA01234" });
  });

  it("is dropped if A's draft moved on to another source meanwhile", async () => {
    const pick = useUploadStore.getState().pickFolder("/games/Test");
    switchTo(B);
    switchTo(A);
    useUploadStore.setState({ source: { kind: "folder", path: "/games/Other", meta: null, wrappedHint: null, zipInfo: null } });
    finishInspect({ result: game, wrapped_hint: null });
    await pick;
    expect(useUploadStore.getState().source?.path).toBe("/games/Other");
  });

  it("a failed inspection lands as that console's error, not nowhere", async () => {
    const pick = useUploadStore.getState().pickFolder("/games/Test");
    switchTo(B);
    failInspect(new Error("permission denied"));
    await pick;
    expect(useUploadStore.getState().detectError).toBeNull();
    switchTo(A);
    expect(useUploadStore.getState().detectError).toContain("permission denied");
  });
});

describe("an Upload archive pick across a console switch", () => {
  beforeEach(() => {
    useConnectionStore.getState().setHost(A);
    useUploadStore.setState({ source: null, detecting: false, detectError: null });
  });

  it("comes back inspected on the console it was picked on", async () => {
    const pick = useUploadStore.getState().pickFile("/dl/Game.rar");
    switchTo(B);
    finishInspect({ entries: 3, total_size: 42 });
    await pick;
    expect(useUploadStore.getState().source).toBeNull();

    switchTo(A);
    const s = useUploadStore.getState().source;
    expect(s?.kind).toBe("archive");
    expect(s?.zipInfo).toMatchObject({ total_size: 42 });
  });

  it("keeps a failed inspection (a password is needed) for that console", async () => {
    const pick = useUploadStore.getState().pickFile("/dl/Locked.rar");
    switchTo(B);
    failInspect(new Error("rar_password_required"));
    await pick;
    expect(useUploadStore.getState().detectError).toBeNull();
    switchTo(A);
    expect(useUploadStore.getState().detectError).toBe("rar_password_required");
  });
});

describe("an upload that is queued after another console came to the front", () => {
  const pick = (path: string): PickedSource => ({ kind: "file", path, meta: null, wrappedHint: null, zipInfo: null });

  it("reads and empties its own console's form, never the one on show", () => {
    useConnectionStore.getState().setHost(A);
    useUploadStore.setState({ source: pick("/pc/a.txt"), destinationVolume: "/data" });
    switchTo(B);
    useUploadStore.setState({ source: pick("/pc/b.txt") });
    expect(uploadSourceFor(A)?.path).toBe("/pc/a.txt");
    expect(uploadSourceFor(B)?.path).toBe("/pc/b.txt");

    clearUploadPick(A);
    expect(uploadSourceFor(A)).toBeNull();
    expect(useUploadStore.getState().source?.path).toBe("/pc/b.txt");
    clearUploadPick(B);
    expect(useUploadStore.getState().source).toBeNull();
    switchTo(A);
    expect(useUploadStore.getState().source).toBeNull();
    expect(useUploadStore.getState().destinationVolume).toBe("/data");
  });
});
