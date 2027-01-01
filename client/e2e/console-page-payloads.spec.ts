import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

// System › Payloads on the helper's own page, with the keys a controller sends, at the TV's and a
// phone's size. The helper's API stood in for; needs `npm run build:console` first.

const PS5_AGENT =
  "Mozilla/5.0 (PlayStation; PlayStation 5/13.60) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.4 Safari/605.1.15";
const ORIGIN = "http://console.test";
const G = 1024 ** 3;

const file = (name: string, size: number) => ({ name, kind: "file", size, mtime: 1_798_000_000 });
const dir = (name: string) => ({ name, kind: "dir", size: 0, mtime: null });

const focusedPayload = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("data-payload") ?? null);

const focusedAction = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("data-action") ?? null);

for (const size of [
  { name: "tv", width: 1540, height: 700, agent: PS5_AGENT },
  { name: "phone", width: 360, height: 800, agent: undefined },
]) {
  test.describe(size.name, () => {
    test.use({
      viewport: { width: size.width, height: size.height },
      ...(size.agent ? { userAgent: size.agent } : { isMobile: true, hasTouch: true }),
    });

    test("lists the payloads, keeps the focus over a refresh, and loads one only after the question", async ({ page }, info) => {
      const errors: string[] = [];
      const loads: string[] = [];
      let refuse = true;
      const PM = "/data/pldmgr/payloads";
      const tree: Record<string, object[]> = {
        [PM]: [dir("local")],
        [`${PM}/local`]: [dir("example-service-with-a-long-name")],
        [`${PM}/local/example-service-with-a-long-name`]: [file("example-service-with-a-long-name.elf", 1_250_000)],
        "/data/ps5_autoloader": [file("hello.elf", 40_000), file("autoload.txt", 20)],
        "/mnt/usb0": [file("hello.elf", 40_000), file("tool.bin", 90_000), dir("games")],
        // more than one screen of them
        "/mnt/usb0/ps5_autoloader": Array.from({ length: 8 }, (_, i) => file(`z${i}.elf`, 1000)),
      };
      await page.addInitScript(() => localStorage.setItem("ps5upload.console.tourSeen", "1"));
      page.on("pageerror", (e) => errors.push(e.message));
      const html = readFileSync(resolve(process.cwd(), "dist-console/index.html"), "utf8");
      await page.route(`${ORIGIN}/**`, async (route) => {
        const url = new URL(route.request().url());
        if (!url.pathname.startsWith("/api/")) {
          if (url.pathname === "/" || url.pathname.endsWith(".html")) return route.fulfill({ contentType: "text/html", body: html });
          return route.fulfill({ status: 404, body: "" });
        }
        const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
        const body = (route.request().postDataJSON() ?? {}) as { path?: string };
        switch (url.pathname) {
          case "/api/token":
            return json({ token: "test" });
          case "/api/volumes":
            return json({
              volumes: [
                { path: "/data", mount_from: "/dev/ssd0.user", total_bytes: 800 * G, free_bytes: 163 * G, writable: true },
                { path: "/mnt/usb0", mount_from: "/dev/da0s1", total_bytes: 64 * G, free_bytes: 20 * G, writable: true },
              ],
            });
          case "/api/fs/list": {
            const entries = tree[body.path ?? ""];
            return entries ? json({ entries, more: false }) : json({ error: "fs_list_dir_opendir_errno_2" }, 404);
          }
          case "/api/payload/load":
            loads.push(body.path ?? "");
            return refuse ? json({ error: "pkg_install_busy" }, 409) : json({ bytes: 1 });
          default:
            return json({});
        }
      });
      await page.goto(`${ORIGIN}/`);
      await page.locator('[data-rail-id="system"]').click({ timeout: 20_000 });
      await page.locator('[data-action="system-view-payloads"]').focus();
      await page.keyboard.press("Enter");
      const rows = page.locator("[data-payload]");
      await expect(rows).toHaveCount(12);
      expect((await rows.evaluateAll((els) => els.map((e) => e.getAttribute("data-payload")))).slice(0, 4)).toEqual([
        `${PM}/local/example-service-with-a-long-name/example-service-with-a-long-name.elf`,
        "/data/ps5_autoloader/hello.elf",
        "/mnt/usb0/hello.elf",
        "/mnt/usb0/tool.bin",
      ]);
      await page.screenshot({ path: info.outputPath(`payloads-top-${size.name}.png`) });
      // The view switch still has the focus: the D-pad goes on from there.
      expect(await focusedAction(page)).toBe("system-view-payloads");
      // Nothing runs past the edge.
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(size.width);
      expect(await rows.evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth).length)).toBe(0);

      // The D-pad: from Refresh down through the files.
      await page.locator('[data-action="payloads-refresh"]').focus();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      expect(await focusedPayload(page)).toBe("/mnt/usb0/hello.elf");
      await page.screenshot({ path: info.outputPath(`payloads-${size.name}.png`) });

      // A refusal is said in the question, which stays; nothing was sent before it was answered.
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toContainText("/mnt/usb0/hello.elf");
      expect(loads).toEqual([]);
      await dialog.getByRole("button", { name: "Load payload" }).click();
      await expect(dialog).toContainText("A package is being installed.");
      await page.screenshot({ path: info.outputPath(`payloads-question-${size.name}.png`) });
      refuse = false;
      await dialog.getByRole("button", { name: "Load payload" }).click();
      await expect(dialog).toBeHidden();
      // Said in sight, wherever the list is scrolled to.
      await page.locator("[data-payload]").last().scrollIntoViewIfNeeded();
      const sent = page.getByText("Sent “hello.elf” to the payload loader.");
      await expect(sent).toBeInViewport({ ratio: 1 });
      // and not see-through: it lies over the rows
      expect(await sent.evaluate((e) => getComputedStyle(e).backgroundColor)).toMatch(/^rgb\(/);
      await page.screenshot({ path: info.outputPath(`payloads-sent-${size.name}.png`) });
      expect(loads).toEqual(["/mnt/usb0/hello.elf", "/mnt/usb0/hello.elf"]);
      await expect.poll(() => focusedPayload(page)).toBe("/mnt/usb0/hello.elf");

      // Refreshed with the focused file there, and then gone: the focus stays, then takes its neighbour.
      const refresh = () => page.evaluate(() => document.querySelector<HTMLElement>('[data-action="payloads-refresh"]')!.click());
      tree["/mnt/usb0"] = [file("another.elf", 5_000), ...tree["/mnt/usb0"]];
      await refresh();
      await expect(rows).toHaveCount(13);
      expect(await focusedPayload(page)).toBe("/mnt/usb0/hello.elf");
      tree["/mnt/usb0"] = [file("another.elf", 5_000), file("tool.bin", 90_000)];
      await refresh();
      await expect(rows).toHaveCount(12);
      await expect.poll(() => focusedPayload(page)).toBe("/mnt/usb0/tool.bin");

      for (const k of Object.keys(tree)) delete tree[k];
      await refresh();
      await expect(page.getByText("No payloads found.")).toBeVisible();
      await expect.poll(() => focusedAction(page)).toBe("payloads-refresh");
      await page.screenshot({ path: info.outputPath(`payloads-none-${size.name}.png`) });
      expect(errors).toEqual([]);
    });
  });
}
