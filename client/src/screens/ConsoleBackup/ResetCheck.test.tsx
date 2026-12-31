import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import type { ResetCheck, ResetSave } from "../../api/saveBackup";
import en from "../../i18n/locales/en";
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
    expect(html).toContain("No backup found outside this PS5: 1");
    expect(html).toContain("The last backup may be older than the save: 1");
    expect(html).toContain("Game PPSA00001 · Alice");
    expect(html).toContain("Back these saves up below");
  });

  it("never says that a copy opens on another PS5, and says what the copy can't do", () => {
    const ok = render({ saves: [save("PPSA00001", "ok")] });
    expect(ok).toContain("with a copy for other PS5s.");
    expect(ok).toContain("can only go into a save of the same game");
    expect(ok).toContain("Not tried on a real PS5 yet.");
    const all = ok + render({ saves: [save("PPSA00001", "sealed"), save("PPSA00002", "none", null)] });
    expect(all).not.toMatch(/can open|opens on/);
    // With no save at all there is nothing to say about copies.
    expect(render({})).not.toContain("copy for other PS5s");
  });

  // What is measured: a sealed save made on one PS5 opened on another, both on firmware 13.60.
  // The copy has never been put into a save on a real PS5, and only goes into a save of the same
  // game that is already there. So no string may say that it opens on another PS5.
  it("promises nowhere in the app's words that the copy opens on another PS5", () => {
    const about = [
      "saves_openable_setting",
      "saves_openable_note",
      "saves_openable_missing",
      "cb_why_saves",
      "cb_reset_sealed",
      "cb_reset_ok",
    ];
    for (const key of about) {
      expect(en[key], key).toBeTruthy();
      expect(en[key], key).not.toMatch(/can open|opens? on/i);
      expect(en[key], key).toContain("copy for other PS5s");
    }
    expect(en.saves_openable_note).toContain("can only go into a save of the same game");
    expect(en.saves_openable_note).toContain("Not tried on a real PS5 yet.");
    // "goes with each one" was not so for PS4 saves, nor for a game that runs.
    expect(en.cb_why_saves).toContain("PS5 saves also get");
    expect(en.cb_why_saves).toContain("unless the game is running");
  });

  it("names the M.2 drive whose backups a reset can take too", () => {
    const html = render({ saves: [save("PPSA00001", "none", null)], not_counted: ["/mnt/ext1"] });
    expect(html).toContain("M.2 drive (/mnt/ext1) aren&#x27;t counted");
    expect(html).toContain("A reset can erase that drive too.");
    expect(html).toContain("Keep a backup on a USB drive or on this computer as well.");
    // An engine from before the field, and one with nothing to name, say nothing.
    expect(render({ saves: [save("PPSA00001", "ok")] })).not.toContain("M.2");
    expect(render({ saves: [save("PPSA00001", "ok")], not_counted: [] })).not.toContain("M.2");
  });

  it("says when the PS5's clock could not be read", () => {
    const html = render({ saves: [save("PPSA00001", "ok")], clock_unread: "time_get_failed" });
    expect(html).toContain("clock couldn&#x27;t be read");
    expect(html).toContain("time_get_failed");
    expect(render({ saves: [save("PPSA00001", "ok")], clock_unread: null })).not.toContain("clock");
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
