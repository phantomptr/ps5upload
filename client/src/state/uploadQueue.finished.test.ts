import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Where a finished row leads: Play for a game that is in, Add to home screen for a folder or a
// mounted image that is not there yet (never done by itself for an image).
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../lib/ensurePayloadCurrent", () => ({ ensurePayloadCurrent: vi.fn(async () => {}) }));
vi.mock("../api/engineQueue", () => ({
  holdConsoleFromEngineQueue: async () => () => {},
  keepEngineQueueHold: () => {},
  retakeEngineQueueHold: async () => {},
}));
vi.mock("./mesh", () => ({ takeMeshLock: async () => ({ ok: true, release: async () => {} }) }));
vi.mock("../api/ps5", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/ps5")>()),
  uploadQueueLoad: vi.fn(async () => ({ items: [] })),
  uploadQueueSave: vi.fn(async () => {}),
  startTransferFile: vi.fn(async () => "job"),
  jobStatus: vi.fn(async () => ({ status: "done", bytes_sent: 5 })),
  resumeTxidForget: vi.fn(async () => {}),
  smpStatus: vi.fn(async () => ({ running: false })),
  smpManualInstall: vi.fn(async () => ({ added: true })),
  fsMount: vi.fn(),
  appRegister: vi.fn(),
}));

import { appRegister, fsMount, smpStatus } from "../api/ps5";
import { finishedGame, useUploadQueueStore, type QueueItem } from "./uploadQueue";

const HOST = "192.168.1.10";
const MOUNT = "/data/homebrew/Game";
const s = () => useUploadQueueStore.getState();
const row = () => s().items[0];

beforeEach(() => {
  vi.mocked(appRegister).mockReset().mockResolvedValue({ title_id: "PPSA01234", title_name: "Game" } as never);
  vi.mocked(fsMount).mockReset().mockResolvedValue({ mount_point: MOUNT, layout_valid: true } as never);
  vi.mocked(smpStatus).mockResolvedValue({ running: false } as never);
  useUploadQueueStore.setState({ items: [], runningHosts: {}, running: false, loaded: false });
});
afterEach(() => s().stop());

const sendImage = async () => {
  s().add({
    sourceKind: "image", sourcePath: "/pc/Game.exfat", displayName: "Game.exfat", resolvedDest: `${MOUNT}.exfat`,
    addr: HOST, strategy: "overwrite", reconcileMode: "fast", excludes: [], mountAfterUpload: true,
    mountReadOnly: true, registerAfterUpload: false,
  });
  await s().startHost(HOST);
  expect(row().status).toBe("done");
};

describe("an image mounted after its upload", () => {
  it("offers the home screen, adds it when asked, and is then a game to play", async () => {
    await sendImage();
    expect(appRegister).not.toHaveBeenCalled();
    expect(row().homeScreenPath).toBe(MOUNT);
    expect(finishedGame(row())).toBeNull();

    await s().addToHomeScreen(row().id);
    // Plain only: the retry that rewrites the game's files is not for an image.
    expect(vi.mocked(appRegister).mock.calls).toEqual([[HOST, MOUNT]]);
    expect(row()).toMatchObject({ homeScreenPath: null, registeredAs: "Game", registeredId: "PPSA01234" });
    expect(finishedGame(row())).toMatchObject({ titleId: "PPSA01234", name: "Game", play: true });
  });

  it("offers nothing for a layout that can't start, or when ShadowMount+ took it", async () => {
    vi.mocked(fsMount).mockResolvedValue({ mount_point: MOUNT, layout_valid: false } as never);
    await sendImage();
    expect(row().homeScreenPath).toBeNull();

    useUploadQueueStore.setState({ items: [] });
    vi.mocked(smpStatus).mockResolvedValue({ running: true } as never);
    await sendImage();
    expect(row().homeScreenPath).toBeNull();
  });

  it("a refusal stays on the row's button, which can be pressed again", async () => {
    await sendImage();
    vi.mocked(appRegister).mockRejectedValueOnce(new Error("register_failed"));
    await expect(s().addToHomeScreen(row().id)).rejects.toThrow("register_failed");
    expect(row().homeScreenPath).toBe(MOUNT);
  });
});

describe("finishedGame", () => {
  const done = (over: Partial<QueueItem>) =>
    ({ id: "x", sourceKind: "install", status: "done", displayName: "Game", addr: HOST, resolvedDest: "", mountedAt: null,
      contentId: "UP0000-CUSA01234_00-GAME000000000000", category: "gd", installPhase: "done", ...over }) as QueueItem;
  it("Play for a confirmed game; its page only for an update, DLC or one that may not start", () => {
    expect(finishedGame(done({}))).toMatchObject({ titleId: "CUSA01234", play: true });
    expect(finishedGame(done({ category: "gp" }))).toMatchObject({ play: false });
    expect(finishedGame(done({ installPhase: "warn" }))).toMatchObject({ play: false });
  });
  it("nothing for an unconfirmed or failed install, or a plain file", () => {
    expect(finishedGame(done({ installPhase: "unverified" }))).toBeNull();
    expect(finishedGame(done({ status: "failed", installPhase: "error" }))).toBeNull();
    expect(finishedGame(done({ sourceKind: "file", installPhase: null, contentId: null }))).toBeNull();
  });
});
