import { beforeEach, describe, expect, it, vi } from "vitest";

// Base, update and DLC dropped together and the game fails: its update and DLC wait instead of
// being copied in full and then refused. Everything else goes on.
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../api/ps5", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/ps5")>()),
  uploadQueueLoad: vi.fn(async () => ({ items: [] })),
  uploadQueueSave: vi.fn(async () => {}),
}));

import {
  failedBaseFor,
  heldByBase,
  nextPendingForHost,
  unreachableStreamIds,
  useUploadQueueStore,
  type QueueItem,
} from "./uploadQueue";

const HOST = "192.168.1.10";
const row = (id: string, category: string, over: Partial<QueueItem> = {}) =>
  ({
    id,
    sourceKind: "install",
    category,
    contentId: "UP0000-PPSA01234_00-GAME000000000000",
    displayName: id,
    resolvedDest: "",
    addr: HOST,
    status: "pending",
    addedAt: 10,
    completedAt: null,
    install: { via: "stream", source: `/pc/${id}.pkg` },
    ...over,
  }) as QueueItem;
const failedGame = (over: Partial<QueueItem> = {}) =>
  row("game", "gd", { status: "failed", error: "refused", completedAt: 20, ...over });
const update = row("update", "gp");

describe("failedBaseFor", () => {
  it("holds the update and DLC of a game that failed after they were added", () => {
    const items = [failedGame(), update, row("dlc", "ac")];
    expect(failedBaseFor(items, items[1])?.id).toBe("game");
    expect(heldByBase(items, "game")).toEqual(["update", "dlc"]);
    expect(nextPendingForHost(items, HOST)).toBeNull();
  });

  it("holds nothing else: another game, another console, DLC under another title ID, an upload", () => {
    const other = row("other", "gp", { contentId: "UP0000-PPSA09999_00-OTHER00000000000" });
    const items = [failedGame(), other];
    expect(failedBaseFor(items, other)).toBeNull();
    expect(nextPendingForHost(items, HOST)?.id).toBe("other");
    const elsewhere = row("update2", "gp", { addr: "192.168.1.20" });
    expect(failedBaseFor([failedGame(), elsewhere], elsewhere)).toBeNull();
    const file = row("file", "", { sourceKind: "file", category: null, contentId: null });
    expect(failedBaseFor([failedGame(), file], file)).toBeNull();
  });

  it("lets go when the game is retried or in, is on the console already, or the person says so", () => {
    expect(failedBaseFor([failedGame({ status: "pending" }), update], update)).toBeNull();
    expect(failedBaseFor([failedGame(), row("again", "gd", { status: "done", completedAt: 30 }), update], update)).toBeNull();
    expect(failedBaseFor([failedGame({ alreadyInstalled: true }), update], update)).toBeNull();
    const anyway = { ...update, withoutBase: true };
    expect(failedBaseFor([failedGame(), anyway], anyway)).toBeNull();
    // Added after the failure was there to see.
    const later = { ...update, addedAt: 50 };
    expect(failedBaseFor([failedGame(), later], later)).toBeNull();
  });
});

describe("the held row's buttons", () => {
  const startHost = vi.fn(async () => {});
  const s = () => useUploadQueueStore.getState();
  beforeEach(() => {
    startHost.mockClear();
    useUploadQueueStore.setState({
      items: [failedGame(), update, row("dlc", "ac")],
      runningHosts: {},
      running: false,
      startHost,
    });
  });

  it("Retry the game runs it and then what was held for it", () => {
    s().retryBaseOf("dlc");
    expect(s().items.map((i) => i.status)).toEqual(["pending", "pending", "pending"]);
    expect(startHost).toHaveBeenCalledWith(HOST, { onlyIds: ["game", "update", "dlc"] });
    expect(nextPendingForHost(s().items, HOST)?.id).toBe("game");
  });

  it("Install anyway runs that row only", () => {
    s().installWithoutBase("update");
    expect(startHost).toHaveBeenCalledWith(HOST, { onlyIds: ["update"] });
    expect(nextPendingForHost(s().items, HOST)?.id).toBe("update");
    expect(heldByBase(s().items, "game")).toEqual(["dlc"]);
  });
});

describe("Send all by upload instead", () => {
  it("takes every install the PS5 couldn't fetch, and what was held for one of them", async () => {
    const via = vi.fn(async (_id: string) => ({ ok: true }));
    useUploadQueueStore.setState({
      items: [
        failedGame({ streamUnreachable: true }),
        update,
        failedGame({ id: "other", contentId: "UP0000-PPSA07777_00-X", streamUnreachable: true }),
        // Failed for another reason, on a saved server, or on another console: left alone.
        failedGame({ id: "refused", contentId: "UP0000-PPSA08888_00-X" }),
        failedGame({ id: "nas", streamUnreachable: true, install: { via: "stream", source: "remote://nas/a.pkg" } }),
        failedGame({ id: "ps5", streamUnreachable: true, install: { via: "stream", source: "ps5://10.0.0.7/data/a.pkg" } }),
        failedGame({ id: "fat", addr: "192.168.1.20", streamUnreachable: true }),
      ],
      retryInstallViaUpload: via,
    });
    expect(unreachableStreamIds(useUploadQueueStore.getState().items, HOST)).toEqual(["game", "other"]);
    await expect(useUploadQueueStore.getState().sendUnreachableByUpload(HOST)).resolves.toEqual({ ok: true, message: undefined });
    expect(via.mock.calls.map((c) => c[0])).toEqual(["game", "other", "update"]);
  });

  it("one that is not taken goes back as it was, and says why", async () => {
    useUploadQueueStore.setState({
      items: [failedGame({ streamUnreachable: true }), update],
      retryInstallViaUpload: async (id) => (id === "update" ? { ok: false, message: "no header" } : { ok: true }),
    });
    await expect(useUploadQueueStore.getState().sendUnreachableByUpload(HOST)).resolves.toEqual({ ok: false, message: "no header" });
    expect(useUploadQueueStore.getState().items.find((i) => i.id === "update")).toMatchObject({ status: "pending", completedAt: null });
  });
});
