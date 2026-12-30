import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import type { ResetCheck, ResetSave } from "../../api/saveBackup";
import { ResetCheckResult } from "./ResetCheck";

const save = (title_id: string, state: ResetSave["state"], backup_at: number | null = 1_790_000_000): ResetSave => ({
  title_id,
  user_id: 0x1a2b3c4d,
  state,
  changed_at: 1,
  backup_at,
});
const render = (check: Partial<ResetCheck>) =>
  renderToStaticMarkup(
    <ResetCheckResult
      check={{ saves: [], unread: [], ...check }}
      users={[{ uid: 0x1a2b3c4d, uid_hex: "0x1A2B3C4D", username: "Alice" }]}
      game={(id) => `Game ${id}`}
    />,
  );

describe("Before you reset this PS5", () => {
  it("says only then that all is well when every save is", () => {
    expect(render({ saves: [save("PPSA00001", "ok")] })).toContain("All 1 saves are backed up as they are now");
    for (const state of ["none", "old", "sealed"] as const) {
      expect(render({ saves: [save("PPSA00001", "ok"), save("PPSA00002", state)] })).not.toContain("are backed up as they are now");
    }
  });

  it("names the saves that would be lost, whose they are, and what to do", () => {
    const html = render({ saves: [save("PPSA00001", "none", null), save("PPSA00002", "old")] });
    expect(html).toContain("No backup away from the internal drive: 1");
    expect(html).toContain("Changed since the last backup: 1");
    expect(html).toContain("Game PPSA00001 · Alice");
    expect(html).toContain("Back these saves up below");
  });

  it("does not ask for a copy no PS4 save can have", () => {
    expect(render({ saves: [save("PPSA00001", "sealed")] })).not.toContain("PS4 saves can&#x27;t");
    expect(render({ saves: [save("CUSA00001", "sealed")] })).toContain("PS4 saves can&#x27;t have such a copy.");
  });

  it("says which places it could not look at", () => {
    const html = render({ saves: [save("PPSA00001", "none", null)], unread: [{ place: "/mnt/ext0", why: "not mounted" }] });
    expect(html).toContain("/mnt/ext0: not mounted");
  });
});
