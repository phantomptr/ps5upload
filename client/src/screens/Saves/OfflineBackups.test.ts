import { describe, expect, it } from "vitest";

import { offlineRows, type LatestBackup } from "./OfflineBackups";

const row = (title_id: string, stamp: string, user_id = 0x1ea2f4d9): LatestBackup => ({ title_id, user_id, stamp });

describe("backups with no PS5 connected", () => {
  const all = [
    row("PPSA01234", "2026-12-01_100000"),
    row("CUSA00002", "2026-12-14_090000"),
    row("PPSA01234", "2026-12-14_090000", 0x9abcdef0),
  ];
  const nameOf = (id: string) => (id === "PPSA01234" ? "Astro Bot" : undefined);

  it("lists the newest first, equal times by game", () => {
    expect(offlineRows(all, "", nameOf).map((b) => [b.title_id, b.stamp])).toEqual([
      ["CUSA00002", "2026-12-14_090000"],
      ["PPSA01234", "2026-12-14_090000"],
      ["PPSA01234", "2026-12-01_100000"],
    ]);
  });

  it("finds by name, title ID or user", () => {
    expect(offlineRows(all, "astro", nameOf)).toHaveLength(2);
    expect(offlineRows(all, "cusa", nameOf)).toHaveLength(1);
    expect(offlineRows(all, "9abcdef0", nameOf)).toEqual([all[2]]);
    expect(offlineRows(all, "nothing", nameOf)).toEqual([]);
  });
});
