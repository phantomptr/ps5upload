import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  add: vi.fn(),
  remove: vi.fn(),
  clear: vi.fn(),
}));
vi.mock("../api/archivePasswords", () => ({ archivePasswordsApi: api }));

import {
  canRememberArchivePassword,
  loadArchivePasswords,
  maskedArchivePassword,
  rememberArchivePassword,
  useArchivePasswordsStore,
} from "./archivePasswords";

const saved = (count: number, max = 50) => ({ count, max, kept: true, passwords: [] });

beforeEach(() => {
  vi.clearAllMocks();
  useArchivePasswordsStore.setState({ saved: null });
});

describe("the saved archive passwords as this window knows them", () => {
  it("shows a password as dots, with no more of it than the engine gives", () => {
    const p = (length: number, ends_with?: string) => ({ id: "x", length, added_at_ms: 0, ...(ends_with ? { ends_with } : {}) });
    expect(maskedArchivePassword(p(5))).toBe("•••••");
    expect(maskedArchivePassword(p(12, "m"))).toBe("•••••••••••m");
    // A long one is not drawn out: sixteen places, then its end.
    expect(maskedArchivePassword(p(40, "!"))).toBe(`${"•".repeat(15)}…!`);
    expect(maskedArchivePassword(p(0))).toBe("");
  });

  it("offers to remember one only when the engine keeps such a list and it has room", () => {
    expect(canRememberArchivePassword(null)).toBe(false);
    expect(canRememberArchivePassword(saved(0))).toBe(true);
    expect(canRememberArchivePassword(saved(49))).toBe(true);
    expect(canRememberArchivePassword(saved(50))).toBe(false);
  });

  it("stays without a list for an engine that has none", async () => {
    api.list.mockRejectedValueOnce(new Error("no such route"));
    await loadArchivePasswords();
    expect(useArchivePasswordsStore.getState().saved).toBeNull();
    api.list.mockResolvedValueOnce(saved(2));
    await loadArchivePasswords();
    expect(useArchivePasswordsStore.getState().saved?.count).toBe(2);
  });

  it("asks the engine to remember a typed password for its archive, and never fails for it", async () => {
    api.add.mockResolvedValueOnce(saved(1));
    await rememberArchivePassword("open sesame", "/dl/G.part1.rar");
    expect(api.add).toHaveBeenCalledWith("open sesame", "/dl/G.part1.rar");
    expect(useArchivePasswordsStore.getState().saved?.count).toBe(1);
    // The archive refused it: nothing is saved, nothing is thrown, the list is as it was.
    api.add.mockRejectedValueOnce(new Error("that password does not open the archive"));
    await expect(rememberArchivePassword("typo", "/dl/G.part1.rar")).resolves.toBeUndefined();
    expect(useArchivePasswordsStore.getState().saved?.count).toBe(1);
  });
});
