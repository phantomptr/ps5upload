import { expect, test } from "@playwright/test";
const A = { id: "console-a", name: "PS5Pro", host: "192.168.0.5" };
const B = { id: "console-b", name: "PS5Fat", host: "192.168.0.6" };
// A console chip switches on the first click: on its rim too, and with the small wobble of a
// real click (it took a few clicks before: a wobble counted as a drag, the rim did nothing).
for (const path of ["/faq", "/play"]) {
  test(`one click switches the console (${path})`, async ({ page }) => {
    await page.addInitScript(([a, b]) => {
      if (localStorage.getItem("ps5upload.roster.v1")) return;
      localStorage.setItem("ps5upload.host", a.host);
      localStorage.setItem("ps5upload.roster.v1", JSON.stringify({ profiles: [a, b], active_id: a.id }));
    }, [A, B] as const);
    await page.route((u) => u.pathname.startsWith("/api/"), (r) => r.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
    await page.goto(path, { waitUntil: "domcontentloaded" });
    await expect(page.locator(`[data-console-id="${A.id}"]:visible`)).toHaveAttribute("aria-current", "page", { timeout: 30_000 });
    const misses: string[] = [];
    for (let i = 0; i < 16; i++) {
      const to = i % 2 === 0 ? B : A;
      const chip = page.locator(`[data-console-tab="${to.id}"]:visible`);
      const box = (await chip.boundingBox())!;
      // Where: middle, near each end, and the very edge (the chip's border).
      const spots = [[0.5, 0.5], [0.1, 0.5], [0.9, 0.5], [0.5, 0.06], [0.02, 0.5], [0.98, 0.5]];
      const [fx, fy] = spots[i % spots.length];
      const x = box.x + box.width * fx, y = box.y + box.height * fy;
      const wobble = [0, 2, 4, 7][i % 4];
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + wobble, y, { steps: 2 });
      await page.mouse.up();
      await page.waitForTimeout(300);
      const cur = await page.locator(`[data-console-id="${to.id}"]:visible`).getAttribute("aria-current");
      if (cur !== "page") misses.push(`click ${i} spot ${fx},${fy} wobble ${wobble}`);
    }
    expect(misses).toEqual([]);
  });
}
