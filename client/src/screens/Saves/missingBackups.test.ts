import { describe, expect, it } from "vitest";

import type { ProfileUser, SaveEntry } from "../../api/ps5";
import { backupRestoreTargets, hasNoSaveHere } from "./missingBackups";

const ANN = 0x10000001;
const BEN = 0x10000002;
const GONE = 0x1abcdef0;
const users = [
  { uid: ANN, username: "Ann" },
  { uid: BEN, username: "Ben" },
] as ProfileUser[];
const save = (title_id: string, user_id: number, kind: SaveEntry["kind"] = "ps5") =>
  ({ title_id, user_id, kind, path: `/x/${title_id}`, size: 1, mtime: 1 }) as SaveEntry;
const backup = (title_id: string, user_id: number) => ({ title_id, user_id });

describe("backups with no save on the connected PS5", () => {
  it("are every game's after a reset, and only those no save shows once some are back", () => {
    expect(hasNoSaveHere(backup("PPSA01234", GONE), [], users)).toBe(true);
    expect(hasNoSaveHere(backup("PPSA01234", ANN), [save("PPSA01234", ANN)], users)).toBe(false);
    // Another user's save of the game is not Ben's.
    expect(hasNoSaveHere(backup("PPSA01234", BEN), [save("PPSA01234", ANN)], users)).toBe(true);
    // A former user's PS5 backup shows under the save there; their PS4 one shows nowhere.
    expect(hasNoSaveHere(backup("PPSA01234", GONE), [save("PPSA01234", ANN)], users)).toBe(false);
    expect(hasNoSaveHere(backup("CUSA00900", GONE), [save("CUSA00900", ANN, "ps4")], users)).toBe(true);
  });

  it("leaves emulators' saves to their own sections", () => {
    expect(hasNoSaveHere(backup("PPSA99249", 0), [], users)).toBe(false);
    expect(hasNoSaveHere(backup("0100F2C0115B6000", ANN), [], users)).toBe(false);
  });

  it("go to any user here, those with a save of the game first", () => {
    const { targets, refused } = backupRestoreTargets(backup("PPSA01234", GONE), users, [save("PPSA01234", BEN)]);
    expect(refused).toBeNull();
    expect(targets.map((t) => [t.name, !!t.save])).toEqual([["Ben", true], ["Ann", false]]);
    expect(backupRestoreTargets(backup("PPSA01234", GONE), [], []).refused).toBe("no-users");
  });

  it("say why a PS4 save can't go back rather than offering what the engine refuses", () => {
    expect(backupRestoreTargets(backup("CUSA00900", GONE), users, []).refused).toBe("ps4-other-user");
    expect(backupRestoreTargets(backup("CUSA00900", ANN), users, []).refused).toBe("ps4-no-save");
    expect(backupRestoreTargets(backup("CUSA00900", ANN), users, [save("CUSA00900", ANN, "ps4")]).targets).toHaveLength(1);
  });
});
