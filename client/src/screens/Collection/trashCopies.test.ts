import { beforeEach, describe, expect, it, vi } from "vitest";

const { trashPreview, trashApply, pushNotification, copyInUse } = vi.hoisted(() => ({
  copyInUse: vi.fn(() => false),
  trashPreview: vi.fn(),
  trashApply: vi.fn(),
  pushNotification: vi.fn(),
}));

vi.mock("../../api/collection", async (original) => ({
  ...(await original<typeof import("../../api/collection")>()),
  collection: { trashPreview, trashApply },
}));
vi.mock("../../state/collection", () => ({ loadCollection: vi.fn() }));
vi.mock("../../state/copyActivity", () => ({ copyInUse }));
vi.mock("../../state/notifications", () => ({ pushNotification }));

import { CollectionApiError } from "../../api/collection";
import { trashCopies } from "./trashCopies";

const tr = (_k: string, vars: Record<string, unknown> | undefined, fallback?: string) =>
  Object.entries(vars ?? {}).reduce((t, [k, v]) => t.replace(`{${k}}`, String(v)), fallback ?? "");

const item = { path: "/g/G_0.pkg", name: "G_0.pkg", game_id: "CUSA00001", title: "G", size_bytes: 150 };

describe("trashCopies", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    trashApply.mockResolvedValue({ moved: [item.path], failed: [] });
  });

  it("says every file of a split copy goes with it", async () => {
    trashPreview.mockResolvedValue({
      token: "t",
      items: [{ ...item, parts: ["/g/G_1.pkg"] }],
      total_bytes: 150,
      available: true,
      mode: "trash",
    });
    const confirm = vi.fn().mockResolvedValue(true);
    await trashCopies([item.path], confirm, tr as never);
    expect(confirm.mock.calls[0][0].message).toContain("Every file of a split copy goes with it.");
    expect(trashApply).toHaveBeenCalledWith("t");
  });

  it("does not mention parts for a copy that is one file", async () => {
    trashPreview.mockResolvedValue({
      token: "t",
      items: [item],
      total_bytes: 150,
      available: true,
      mode: "trash",
    });
    const confirm = vi.fn().mockResolvedValue(false);
    await trashCopies([item.path], confirm, tr as never);
    expect(confirm.mock.calls[0][0].message).not.toContain("split");
    expect(trashApply).not.toHaveBeenCalled();
  });

  it("words a copy that changed since the scan in the user's language", async () => {
    trashPreview.mockRejectedValue(new CollectionApiError("x.pkg changed; scan again", "changed"));
    const confirm = vi.fn();
    await trashCopies([item.path], confirm, tr as never);
    expect(confirm).not.toHaveBeenCalled();
    expect(pushNotification).toHaveBeenCalledWith(
      "error",
      "A copy changed since the last scan. Scan again, then try again.",
      undefined,
    );
  });

  const onNas = {
    path: "remote://nas-1/games/PS5/Astro.pkg",
    name: "Astro.pkg",
    game_id: "PPSA00001",
    title: "Astro",
    size_bytes: 2048,
    mode: "delete",
    server: "My NAS",
  };
  const forGood = { token: "s", items: [onNas], total_bytes: 2048, available: true, mode: "delete" };

  it("asks before deleting from a server: what, how big, which server, and that it is for good", async () => {
    trashPreview.mockResolvedValue(forGood);
    trashApply.mockResolvedValue({ moved: [onNas.path], failed: [], problems: [] });
    const confirm = vi.fn().mockResolvedValue(true);
    const onStart = vi.fn();
    await trashCopies([onNas.path], confirm, tr as never, onStart);
    const q = confirm.mock.calls[0][0];
    expect(q.title).toBe("Delete “Astro.pkg” for good?");
    expect(q.message).toContain("on My NAS. A server has no Trash");
    expect(q.message).toContain("can't be brought back");
    expect(q.message).toMatch(/2(\.0+)? KiB|2(\.0+)? KB/);
    expect(q).toMatchObject({ confirmLabel: "Delete for good", destructive: true });
    expect(onStart).toHaveBeenCalled();
    expect(pushNotification).toHaveBeenCalledWith("info", "Deleted 1 for good");
  });

  it("deletes nothing on a server without the yes", async () => {
    trashPreview.mockResolvedValue(forGood);
    await trashCopies([onNas.path], vi.fn().mockResolvedValue(false), tr as never);
    expect(trashApply).not.toHaveBeenCalled();
  });

  it("tells what goes for good from what goes to the Trash, and names each copy", async () => {
    trashPreview.mockResolvedValue({
      ...forGood,
      items: [{ ...onNas, folder: true }, { ...item, mode: "trash" }],
    });
    const confirm = vi.fn().mockResolvedValue(false);
    await trashCopies([onNas.path, item.path], confirm, tr as never);
    const q = confirm.mock.calls[0][0];
    expect(q.message).toContain("What is on My NAS is deleted for good");
    expect(q.message).toContain("The rest goes to the Trash.");
    expect(q.message).toContain("The whole game folder goes");
    expect(q.details).toEqual(["Astro.pkg (My NAS)", "G_0.pkg"]);
  });

  it("says what a read-only server needs, and what went before it stopped", async () => {
    trashPreview.mockResolvedValue(forGood);
    trashApply.mockResolvedValue({
      moved: [],
      failed: ["x: STATUS_ACCESS_DENIED"],
      problems: [
        {
          path: onNas.path,
          name: "Astro.pkg",
          code: "read_only",
          error: "STATUS_ACCESS_DENIED",
          server: "My NAS",
          removed_count: 1,
          left_count: 2,
          removed: ["Astro_2.pkg"],
          left: ["Astro_1.pkg", "Astro_0.pkg"],
        },
      ],
    });
    const left = await trashCopies([onNas.path], vi.fn().mockResolvedValue(true), tr as never);
    // The page shows the same words, not only the inbox.
    expect(left?.detail).toContain("doesn't let PS5Upload change files");
    const [kind, title, o] = pushNotification.mock.calls[0];
    expect([kind, title]).toEqual(["error", "1 could not be deleted"]);
    expect(o.body).toContain("My NAS doesn't let PS5Upload change files in this folder.");
    expect(o.body).toContain("1 of 3 files were already deleted. Still there: Astro_1.pkg, Astro_0.pkg");
    expect(o.body).not.toContain("STATUS_");
  });

  it("words a read-only folder on this computer (a Docker :ro folder)", async () => {
    trashPreview.mockRejectedValue(new CollectionApiError("read-only here", "read_only", "G_0.pkg"));
    const confirm = vi.fn();
    await trashCopies([item.path], confirm, tr as never);
    expect(confirm).not.toHaveBeenCalled();
    expect(pushNotification.mock.calls[0][1]).toContain("In Docker, take “:ro” off");
  });

  it("refuses a copy this window is sending or converting, without asking the engine", async () => {
    copyInUse.mockReturnValueOnce(true);
    await trashCopies([onNas.path], vi.fn(), tr as never);
    expect(trashPreview).not.toHaveBeenCalled();
    expect(pushNotification.mock.calls[0][1]).toContain("Astro.pkg is in use");
  });
});
