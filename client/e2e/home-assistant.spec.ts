import { expect, test } from "@playwright/test";
import { routeEngine, seedConsole } from "./fixtures/engine";

// Settings › Home Assistant, on a mocked engine: connecting sends what was typed and never shows a
// password again, a refusal is said, and the PS5s Home Assistant knows of are named.

test("connects to a broker and says how it went", async ({ page }) => {
  await seedConsole(page);
  const sent: Record<string, unknown>[] = [];
  const view = {
    enabled: false,
    host: "",
    port: 1883,
    user: "",
    has_password: false,
    control: false,
    connected: false,
    error: "",
    consoles: [] as string[],
  };
  await routeEngine(page, (path, req) => {
    if (path !== "/api/home-assistant") return {};
    if (req.method() === "PUT") {
      const p = req.postDataJSON() as Record<string, unknown>;
      sent.push(p);
      const { password, words, ...rest } = p;
      void words;
      Object.assign(view, rest, password ? { has_password: true } : {});
      const right = password === "right" || (password === undefined && view.connected);
      view.connected = right;
      view.error = right ? "" : "The broker refused the user name or password";
      view.consoles = right ? ["Living room"] : [];
    }
    return view;
  });
  await page.goto("/settings", { waitUntil: "domcontentloaded" });
  const card = page.getByTestId("settings-home-assistant");
  await card.scrollIntoViewIfNeeded({ timeout: 30_000 });
  await expect(card.getByTestId("ha-connect")).toBeDisabled();
  await card.getByTestId("ha-host").fill("192.168.1.20");
  await card.getByLabel("User", { exact: true }).fill("ha");
  await card.getByLabel("Password").fill("wrong");
  await card.getByTestId("ha-connect").click();
  await expect(card.getByTestId("ha-status")).toContainText("refused the user name or password");
  // Kept, but not shown.
  await expect(card.getByLabel("Password")).toHaveValue("");
  await card.getByLabel("Password").fill("right");
  await card.getByTestId("ha-connect").click();
  await expect(card.getByTestId("ha-status")).toContainText("Living room");
  await card.getByRole("switch").click();
  await expect.poll(() => sent.length).toBe(3);
  expect(sent[0]).toMatchObject({ enabled: true, host: "192.168.1.20", port: 1883, user: "ha", password: "wrong" });
  expect(sent[2]).toMatchObject({ control: true });
  expect(sent[2]).not.toHaveProperty("password");
  await card.screenshot({ path: "../output/playwright/home-assistant.png" });
});
