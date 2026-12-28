import { expect, it, vi } from "vitest";
import { planStreamSelection } from "./streamSelection";
it("reads the whole selection and orders base, update, DLC without duplicates", async () => {
  const read = vi.fn(async (path: string) => ({ head: { category: path.includes("base") ? "gd" : path.includes("dlc") ? "ac" : "gp", content_id: path } }));
  const result = await planStreamSelection(["/pc/update.pkg", "/pc/dlc.pkg", "/pc/base.pkg", "/pc/base.pkg"], read);
  expect(result.map((i) => i.path)).toEqual(["/pc/base.pkg", "/pc/update.pkg", "/pc/dlc.pkg"]);
  expect(result[0].contentId).toBe("/pc/base.pkg");
  expect(read).toHaveBeenCalledTimes(3);
});
it("does not produce a partial install plan when a header cannot be read", async () => {
  await expect(planStreamSelection(["/bad.pkg"], async () => { throw new Error("unreadable"); })).rejects.toThrow("unreadable");
});
it("keeps each package's size for its queue row, and leaves an unknown size out", async () => {
  const result = await planStreamSelection(["/a.pkg", "/b.pkg"], async (path) => ({
    head: { category: "gd" },
    total_size: path === "/a.pkg" ? 1234 : 0,
  }));
  expect(result.map((i) => i.size)).toEqual([1234, undefined]);
});
it("leaves out a set's _sc.pkg picked with its first part, never a package that is only named so (#1391)", async () => {
  const head = (platform: string) => ({ head: { content_id: "X", platform, kind: { kind: "cnt_container" } } });
  const picked = ["/a/G_0.pkg", "/a/G_sc.pkg", "/b/G_0.pkg", "/b/G_sc.pkg", "/c/G_sc.pkg"];
  const result = await planStreamSelection(picked, async (path) => head(path.startsWith("/b/") ? "ps4" : "ps5"));
  // One without its first part goes on to the engine, which says why it can't be installed.
  expect(result.map((x) => x.path)).toEqual(["/a/G_0.pkg", "/b/G_0.pkg", "/b/G_sc.pkg", "/c/G_sc.pkg"]);
});
