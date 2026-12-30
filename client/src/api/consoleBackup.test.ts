import { describe, expect, it } from "vitest";
import { groupsInBackup, hasTrophies, LEAVE_OUT, matchUser, restoreUsers, usersWithSaves, type BackupManifest } from "./consoleBackup";

const manifest: BackupManifest = {
  format: 1,
  app_version: "11.3.0",
  made_at_ms: 0,
  host: "h",
  complete: true,
  groups: [
    { id: "settings", bytes: 0, items: 0, folders: [{ path: "/data/etaHEN", bytes: 0, files: 0 }] },
    { id: "other", bytes: 0, items: 0, folders: [] },
  ],
  saves: [
    { title_id: "A", user_id: 5, path: "", file: "", bytes: 0 },
    { title_id: "B", user_id: 5, path: "", file: "", bytes: 0 },
    { title_id: "C", user_id: 6, path: "", file: "", bytes: 0 },
  ],
  users: [{ uid: 5, name: "Ann" }],
  failed: [],
};

describe("what a backup holds", () => {
  it("offers only groups with something in them", () => {
    expect(groupsInBackup(manifest)).toEqual(["saves", "settings"]);
  });
  it("says that trophies are there, and doesn't offer to put them back", () => {
    const folders = [{ path: "/user/home/1a2b3c4d/trophy2", bytes: 1, files: 1 }];
    const withTrophies: BackupManifest = {
      ...manifest,
      groups: [...manifest.groups, { id: "trophies", bytes: 1, items: 1, folders }],
    };
    expect(groupsInBackup(withTrophies)).toEqual(["saves", "settings"]);
    expect([hasTrophies(withTrophies), hasTrophies(manifest)]).toEqual([true, false]);
  });
  it("names each user with saves once", () => {
    expect(usersWithSaves(manifest)).toEqual([
      { uid: 5, name: "Ann" },
      { uid: 6, name: "" },
    ]);
  });
});

describe("what a restore asks for", () => {
  it("names the users to skip, so that the engine doesn't go by their number", () => {
    expect(restoreUsers([{ uid: 5 }, { uid: 6 }], { "5": 9 })).toEqual({ "5": 9, "6": LEAVE_OUT });
    expect(restoreUsers([{ uid: 5 }], {})).toEqual({ "5": LEAVE_OUT });
  });
});

describe("matching a backup's user to one here", () => {
  const here = [
    { uid: 9, username: "ann " },
    { uid: 6, username: "Bob" },
  ];
  it("takes the same number under the same name, or when the backup has no name", () => {
    expect(matchUser({ uid: 6, name: "bob" }, here)).toBe(6);
    expect(matchUser({ uid: 6, name: "" }, here)).toBe(6);
  });
  it("never gives someone's saves to another person who has their old number", () => {
    expect(matchUser({ uid: 6, name: "Alice" }, here)).toBeNull();
    expect(matchUser({ uid: 6, name: "Ann" }, here)).toBe(9);
  });
  it("then the same name, as a reset console has new numbers", () => {
    expect(matchUser({ uid: 5, name: "Ann" }, here)).toBe(9);
  });
  it("and doesn't guess otherwise", () => {
    expect(matchUser({ uid: 5, name: "Cid" }, here)).toBeNull();
    expect(matchUser({ uid: 5, name: "" }, here)).toBeNull();
  });
});
