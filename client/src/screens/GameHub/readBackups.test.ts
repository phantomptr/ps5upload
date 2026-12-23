import { afterEach, describe, expect, it, vi } from "vitest";

import { saveBackupApi, serverBackupApi } from "../../api/saveBackup";
import { readBackups } from "./readBackups";

const b = (stamp: string) => ({ file: `T_user00000001_${stamp}.zip`, title_id: "T", user_id: 1, stamp, size: 1 });
const all = () => true;

describe("readBackups", () => {
  afterEach(() => vi.restoreAllMocks());

  it("says a share that does not answer was not read, and still lists the folder's", async () => {
    vi.spyOn(saveBackupApi, "list").mockResolvedValue([b("2026-12-01_101500")]);
    vi.spyOn(serverBackupApi, "list").mockRejectedValue(new Error("no route"));
    const r = await readBackups("T", { folder: true, server: true }, all);
    expect(r.backups).toHaveLength(1);
    expect(r.unread).toEqual(["server"]);
  });

  it("tells every place read with nothing in it from one that failed", async () => {
    vi.spyOn(saveBackupApi, "list").mockResolvedValue([]);
    vi.spyOn(saveBackupApi, "consoleList").mockRejectedValue(new Error("off"));
    expect(await readBackups("T", { folder: true, server: false }, all)).toEqual({ backups: [], unread: [] });
    expect((await readBackups("T", { folder: true, server: false, drive: "1.2.3.4" }, all)).unread).toEqual(["drive"]);
  });
});
