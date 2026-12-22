import { expect, test } from "@playwright/test";
import { LIVING_ROOM, routeEngine } from "./fixtures/engine";

// Backup & Restore › Match another PS5, on a mocked engine with two consoles: what the other one
// lacks is listed, a save that is there already is never offered, and copying asks the engine for
// exactly what was picked.

const A = LIVING_ROOM.host;
const B = "192.168.1.101";
const title = (id: string, name: string, origin = "registered") => ({
  title_id: id,
  title_name: name,
  origin,
  source: "",
  system: false,
});
const save = (id: string, user: number, hex: string) => ({
  title_id: id,
  user_id: user,
  path: `/user/home/${hex}/savedata_prospero/${id}`,
  size: 1_000_000,
  mtime: 1,
  kind: "ps5",
});

test("lists what the other PS5 lacks and copies the saves picked", async ({ page }) => {
  await page.addInitScript(
    ([a, b]) => {
      window.localStorage.setItem("ps5upload.host", a.host);
      window.localStorage.setItem("ps5upload.roster.v1", JSON.stringify({ active_id: a.id, profiles: [a, b] }));
    },
    [LIVING_ROOM, { ...LIVING_ROOM, id: "p2", name: "Bedroom", host: B }] as const,
  );
  const copies: unknown[] = [];
  await routeEngine(page, (path, req) => {
    const url = new URL(req.url());
    const at = (url.searchParams.get("addr") ?? (req.postDataJSON() as { addr?: string } | null)?.addr ?? "").split(":")[0];
    if (path === "/api/ps5/apps/installed")
      return {
        titles:
          at === B
            ? [title("PPSA00001", "Both have it")]
            : [
                title("PPSA00001", "Both have it"),
                title("PPSA00002", "Only here"),
                title("PPSA00003", "From a package", "pkg"),
              ],
      };
    if (path === "/api/ps5/saves/list")
      return {
        saves:
          at === B
            ? [save("PPSA00001", 9, "00000009")]
            : [save("PPSA00001", 5, "00000005"), save("PPSA00002", 5, "00000005"), save("PPSA00003", 5, "00000005")],
      };
    if (path === "/api/profile/info")
      return {
        ok: true,
        uid: 5,
        users:
          at === B
            ? [
                { uid: 8, uid_hex: "00000008", username: "Guest" },
                { uid: 9, uid_hex: "00000009", username: "Sam" },
              ]
            : [{ uid: 5, uid_hex: "00000005", username: "Sam" }],
        slots: [],
      };
    if (path === "/api/save-backup/copy-console") {
      copies.push(req.postDataJSON());
      return { ok: true, from: "", to: "", parts: [] };
    }
    return {};
  });
  await page.goto("/console-backup", { waitUntil: "domcontentloaded" });
  await page.getByTestId("cb-tab-match").click({ timeout: 30_000 });
  await page.getByTestId("match-compare").click();

  const pane = page.getByTestId("cb-match");
  await expect(pane.getByTestId("match-packages")).toContainText("From a package", { timeout: 15_000 });
  await expect(pane).toContainText("Only here");
  await expect(pane).not.toContainText("Both have it");

  // Sam goes to Sam; the save both have is not offered.
  await expect(pane.getByTestId("match-to-user")).toHaveValue("9");
  await expect(pane.getByTestId("match-saves").locator("li")).toHaveCount(2);
  await page.screenshot({ path: "../output/playwright/match-consoles.png", fullPage: true });
  await pane.getByTestId("match-copy-saves").click();
  await expect(pane.getByTestId("match-saves-done")).toContainText("Saves copied to Bedroom: 2");
  expect(copies).toEqual(
    ["PPSA00002", "PPSA00003"].map((id) => ({
      from: A,
      to: B,
      from_path: `/user/home/00000005/savedata_prospero/${id}`,
      to_user: 9,
    })),
  );

  // For a user whose saves are nobody's guess, everything is offered but only once they are picked.
  await pane.getByTestId("match-to-user").selectOption("0");
  await expect(pane.getByTestId("match-copy-saves")).toHaveCount(0);
  await pane.getByTestId("match-to-user").selectOption("8");
  await expect(pane.getByTestId("match-saves").locator("li")).toHaveCount(3);
});
