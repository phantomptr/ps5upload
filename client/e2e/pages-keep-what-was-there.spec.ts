import { expect, test, type Page } from "@playwright/test";

// A page you leave stays alive but hidden, and its effects run again when you come back. An effect
// that clears "when the console changes" then also cleared on a plain return: the sensor readings
// were gone, the process list was blank for as long as an upload ran, a typed search was replaced.

const HOST = "192.168.1.100";

/** `gone`: paths that no longer answer, as when a page reads nothing while an upload runs. */
async function mockConsole(page: Page, gone: Set<string>) {
  await page.addInitScript((host) => window.localStorage.setItem("ps5upload.host", host), HOST);
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (gone.has(path)) return; // no answer
      let body: unknown = {};
      if (path === "/api/version") body = { version: "14.0.3", caps: {} };
      else if (path === "/api/ps5/status") body = { ok: true };
      else if (path === "/api/jobs") body = [];
      else if (path === "/api/ps5/hw/temps")
        body = {
          cpu_temp: 61, soc_temp: 58, m2_temp: 0, cpu_freq_mhz: 800, soc_clock_mhz: 0, soc_power_mw: 0,
          cpu_usage_pct: -1, fan_duty_pct: -1, product_shape: -1, fan_pinned_c: 0,
        };
      else if (path === "/api/ps5/hw/drive-sensors") body = { drives: [] };
      else if (path === "/api/ps5/process/list")
        body = {
          truncated: false,
          processes: [
            { pid: 97, name: "pldmgr.elf", comm: "pldmgr.elf", title_id: "", app_id: 0, memory_mib: 3.2, threads: 4, kind: "payload" },
            { pid: 4242, name: "Astro Test", comm: "eboot.bin", title_id: "PPSA01234", app_id: 7, memory_mib: 900, threads: 40, kind: "app" },
          ],
        };
      await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    },
  );
}

/** To another page through the app's own menu, and back with the browser's Back. */
async function leaveAndComeBack(page: Page, back: RegExp) {
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Volumes", exact: true }).click();
  await expect(page).toHaveURL(/\/volumes/);
  await expect(page.getByRole("heading", { name: "Volumes", exact: true })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(back);
}

test("Hardware keeps the sensor readings, without reading them again", async ({ page }) => {
  await mockConsole(page, new Set());
  let reads = 0;
  page.on("request", (r) => {
    if (r.url().includes("/api/ps5/hw/temps")) reads++;
  });
  await page.goto("/hardware", { waitUntil: "domcontentloaded" });
  const main = page.getByRole("main");
  await main.getByRole("button", { name: "Read sensors" }).click({ timeout: 30_000 });
  await expect(main.getByText(/61(\.0)? ?°C/).first()).toBeVisible();
  const before = reads;
  await leaveAndComeBack(page, /\/hardware/);
  await expect(main.getByText(/61(\.0)? ?°C/).first()).toBeVisible();
  expect(reads).toBe(before);
});

test("Processes keeps its list while nothing new can be read", async ({ page }) => {
  const gone = new Set<string>();
  await mockConsole(page, gone);
  await page.goto("/payloads?tab=ps5&open=processes", { waitUntil: "domcontentloaded" });
  // Only the process list names a running game by its process; the cards above are about payloads.
  const row = page.getByRole("main").getByText("4242").first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  gone.add("/api/ps5/process/list");
  await leaveAndComeBack(page, /open=processes/);
  await expect(row).toBeVisible();
});

test("the FAQ keeps the search typed over a linked one", async ({ page }) => {
  await mockConsole(page, new Set());
  await page.goto("/faq?q=firmware", { waitUntil: "domcontentloaded" });
  const search = page.getByRole("main").getByLabel("Search the FAQ…");
  await expect(search).toHaveValue("firmware", { timeout: 30_000 });
  await search.fill("snapshot");
  await leaveAndComeBack(page, /\/faq/);
  await expect(search).toHaveValue("snapshot");
});
