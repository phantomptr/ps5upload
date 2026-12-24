import { expect, test, type Page } from "@playwright/test";

// #1016: the PS5 refused Remote Play (80108b26) after it crashed and the jailbreak was run again,
// before the helper was back. The refusal showed twice, once in English over the picture.

const LIVING = { id: "p1", name: "Living room", host: "192.168.1.100" };
const BEDROOM = { id: "p2", name: "Bedroom", host: "192.168.1.101" };
const keys = { wake_regist_key: "00112233", wake_rp_key: "00".repeat(16) };
const helperUp = { command_count: 1, instance_id: 1, prior_instance: "clean", ps5_kernel: "r1/13.60", ucred_elevated: true, version: "13.0.7" };

/** Play with `consoles` saved (the first selected) and `up` the ones whose helper answers. The
 *  engine refuses every start the way the PS5 did. */
async function refusing(page: Page, { lang = "en", consoles = [LIVING], up = [] as string[], answer = { code: "refused", error: "session init refused (HTTP 403): 80108b26" } } = {}) {
  const starts: { height?: number }[] = [];
  await page.addInitScript(
    ({ lang, consoles, keys }) => {
      window.localStorage.setItem("ps5upload.lang", lang);
      window.localStorage.setItem("ps5upload.host", consoles[0].host);
      window.localStorage.setItem(
        "ps5upload.roster.v1",
        JSON.stringify({ active_id: consoles[0].id, profiles: consoles.map((c) => ({ ...c, ...keys })) }),
      );
    },
    { lang, consoles, keys },
  );
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (path === "/api/ps5/status") {
        const addr = (url.searchParams.get("addr") ?? "").split(":")[0];
        if (up.includes(addr)) return route.fulfill({ contentType: "application/json", body: JSON.stringify(helperUp) });
        // The console answers; nothing listens where the helper would.
        return route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({ error: "connection refused", power: "awake" }),
        });
      }
      let body: unknown = {};
      if (path === "/api/version") body = { version: "13.0.7", caps: {} };
      if (path === "/api/ps5/rp/session") body = { host: null };
      await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    },
  );
  await page.routeWebSocket(/\/api\/ps5\/rp\/ws/, (ws) => {
    ws.onMessage((m) => {
      const msg = JSON.parse(String(m)) as { host?: string; height?: number };
      if (!msg.host) return;
      starts.push(msg);
      ws.send(JSON.stringify({ stage: "error", ...answer }));
      void ws.close({ code: 1000, reason: "error" });
    });
  });
  return { starts };
}

test("a refused game start is said once, in the app's language, with the code", async ({ page }) => {
  const engine = await refusing(page, { lang: "pt-BR", up: [LIVING.host] });
  await page.goto("/play?launch=PPSA01234&name=Astro%20Bot", { waitUntil: "domcontentloaded" });
  await expect.poll(() => engine.starts.length, { timeout: 30_000 }).toBeGreaterThan(0);
  const card = page.locator("[role=alert]").filter({ hasText: "80108b26" });
  await expect(card).toContainText("O PS5 recusou iniciar o Remote Play", { timeout: 20_000 });
  // Not again over the picture, and nowhere in English.
  await expect(page.getByTestId("rp-launch-status")).toHaveCount(0);
  await expect(page.getByText(/The PS5 refused/)).toHaveCount(0);
});

test("a refusal while the helper is not running says so first, with Send helper and Try again", async ({ page }) => {
  const engine = await refusing(page);
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Play", exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("rp-start").click();
  const hints = page.getByTestId("rp-refusal-hints");
  await expect(hints.getByTestId("rp-refusal-helper")).toContainText("helper is not running on Living room", {
    timeout: 20_000,
  });
  await expect(hints.getByTestId("send-helper")).toBeVisible();
  // The PS5's code stays.
  await expect(page.locator("[role=alert]").filter({ hasText: "80108b26" })).toBeVisible();
  await hints.getByTestId("rp-refusal-retry").click();
  await expect.poll(() => engine.starts.length).toBe(2);
});

test("a refusal on a console that does not answer offers the saved console that does", async ({ page }) => {
  await refusing(page, { consoles: [LIVING, BEDROOM], up: [BEDROOM.host] });
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Play", exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("rp-start").click();
  const other = page.getByTestId("rp-refusal-other");
  await expect(other).toContainText("Play is set to Living room, but Bedroom is the console that answers now.", {
    timeout: 20_000,
  });
  await other.getByTestId("rp-refusal-switch").click();
  // Bedroom's Play is on show (Living room's stays, hidden, for coming back to).
  await expect(page.getByTestId("rp-refusal-hints").filter({ visible: true })).toHaveCount(0);
  await expect(page.getByTestId("rp-start").filter({ visible: true })).toBeVisible();
});

test("a refused picture size offers 720p in one press, for that stream only", async ({ page }) => {
  const engine = await refusing(page, { up: [LIVING.host], answer: { code: "video_refused", error: "Nagare: AvCap" } });
  await page.goto("/play", { waitUntil: "domcontentloaded" });
  await page.getByTestId("rp-start").click({ timeout: 30_000 });
  await page.getByTestId("rp-err-start-720").click({ timeout: 20_000 });
  await expect.poll(() => engine.starts.map((s) => s.height)).toEqual([1080, 720]);
  // Tried and refused too: not offered again. Settings still say 1080p.
  await expect(page.locator("[role=alert]").filter({ hasText: "refused that picture size" })).toBeVisible();
  await expect(page.getByTestId("rp-err-start-720")).toHaveCount(0);
  await expect(page.getByLabel("Picture", { exact: true })).toHaveValue("1920x1080");
});
