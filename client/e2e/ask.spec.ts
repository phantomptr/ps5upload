// The Ask bar (Ctrl/Cmd+K): a sentence becomes a card that says what will happen, and nothing
// happens before its button is pressed. Against a made-up engine; no console is contacted.
import { expect, test, type Page } from "@playwright/test";

const A = { id: "a", name: "Living Room", host: "192.168.0.5" };
const B = { id: "b", name: "PS5 Pro", host: "192.168.0.6" };

async function open(page: Page, profiles = [A, B]) {
  const sent: string[] = [];
  await page.addInitScript((list) => {
    if (localStorage.getItem("ps5upload.roster.v1")) return;
    localStorage.setItem("ps5upload.host", list[0].host);
    localStorage.setItem("ps5upload.roster.v1", JSON.stringify({ profiles: list, active_id: list[0].id }));
  }, profiles);
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    (route) => {
      const r = route.request();
      const u = new URL(r.url());
      const json = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
      if (r.method() === "POST" && u.pathname.startsWith("/api/ps5/power")) {
        sent.push(`${u.pathname} ${r.postData() ?? ""}`);
        return json({ ok: true, action: "standby", err: null, code: null });
      }
      if (u.pathname === "/api/ps5/status") return json({ reachable: true, version: "14.0.0" });
      if (u.pathname === "/api/ps5/volumes")
        return json({ volumes: [{ path: "/data", fs_type: "ufs", total_bytes: 800e9, free_bytes: 200e9, writable: true, is_placeholder: false }] });
      if (u.pathname === "/api/games/installed") return json([{ title_id: "PPSA90001", title: "Copper Canyon", hosts: [A.host] }]);
      return json({});
    },
  );
  await page.goto("/faq", { waitUntil: "domcontentloaded" });
  await expect(page.locator(`[data-console-id="${profiles[0].id}"]:visible`)).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press("Control+k");
  const field = page.getByRole("dialog").getByRole("textbox");
  await expect(field).toBeFocused();
  return { field, sent };
}

test("a question is answered in place", async ({ page }) => {
  const { field } = await open(page);
  await field.fill("how much space is left?");
  await expect(page.getByTestId("ask-space")).toContainText(`Space on ${A.name}`);
  await expect(page.getByTestId("ask-answer")).toContainText("free of");
});

test("rest mode waits for the button; the PS5 named is the one it is about", async ({ page }) => {
  const { field, sent } = await open(page);
  await field.fill("put the pro in rest mode");
  const card = page.getByTestId("ask-rest");
  await expect(card).toContainText(`Put ${B.name} in rest mode`);
  // Enter in the field goes to the button; it does not press it.
  await page.keyboard.press("Enter");
  await expect(card.getByRole("button", { name: "Rest mode" })).toBeFocused();
  expect(sent).toEqual([]);
  await page.keyboard.press("Enter");
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toContain(B.host);
});

test("shutting down is asked twice", async ({ page }) => {
  const { field, sent } = await open(page);
  await field.fill("shut down the ps5");
  const card = page.getByTestId("ask-shutdown");
  await expect(card).toContainText("ends the jailbreak");
  await card.getByRole("button", { name: "Shut down" }).click();
  expect(sent).toEqual([]);
  await card.getByRole("button", { name: "Shut down: are you sure?" }).click();
  await expect.poll(() => sent.length).toBe(1);
});

test("a game opens its page, a word that is no task searches as before", async ({ page }) => {
  const { field } = await open(page);
  await field.fill("install copper canyon");
  await page.getByTestId("ask-install").getByRole("button", { name: "Open its page" }).click();
  await expect(page).toHaveURL(/\/games\/PPSA90001/);
  await page.keyboard.press("Control+k");
  await field.fill("settings");
  await expect(page.getByTestId("ask-cards")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/settings/);
});

test("a pointer that only rests where the results appear picks none of them", async ({ page }) => {
  const { field } = await open(page);
  await field.fill("settings");
  const rows = page.getByRole("dialog").locator("button.rounded-full");
  const last = (await rows.last().boundingBox())!;
  await page.keyboard.press("Escape");
  await page.mouse.move(last.x + 40, last.y + last.height / 2);
  await page.keyboard.press("Control+k");
  await field.fill("settings");
  await expect(rows.first()).toHaveClass(/font-medium/);
  await page.waitForTimeout(300);
  await expect(rows.first()).toHaveClass(/font-medium/);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/settings/);
});

test("it fits on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const { field } = await open(page);
  await field.fill("shut down the ps5");
  await expect(page.getByTestId("ask-shutdown")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
});
