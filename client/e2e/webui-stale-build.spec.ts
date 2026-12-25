import { expect, test } from "@playwright/test";

import { routeEngine, seedConsole } from "./fixtures/engine";

// The web UI brought back from the browser's cache after the engine was updated (13.0.6): it is
// the old build, and the engine it asks already answers with the new version, so the version
// never changes under it. The page asks its own origin for index.html again and reloads when
// that page starts with other scripts than it did; a page that is the build its origin serves
// stays, whatever version the engine it talks to has.

test("a page that is not the build its origin serves now reloads once", async ({ page }) => {
  await seedConsole(page);
  await routeEngine(page, (path) => (path === "/api/version" ? { version: "13.0.6", caps: {} } : undefined));
  let asked = 0;
  // What the origin serves now: the same page, started by another build's scripts (the dev
  // server's page starts with two).
  // Read once, here: a request still open when the page reloads or closes failed the test.
  const fresh = await (await page.request.get("/index.html")).text();
  expect(fresh).toContain('<script type="module"');
  await page.route("**/index.html", async (route) => {
    asked++;
    let n = 0;
    await route.fulfill({
      status: 200,
      contentType: "text/html",
      body: fresh.replace(/(<script type="module"[^>]*\bsrc=")[^"]*(")/g, (_m, a: string, b: string) => `${a}/assets/new-${n++}.js${b}`),
    });
  });
  let loads = 0;
  page.on("load", () => loads++);
  await page.goto("/", { waitUntil: "load" });
  // Reloaded for it...
  await expect.poll(() => loads, { timeout: 60_000 }).toBe(2);
  // ...and, still the old page after that (a cache in between), asked again and not reloaded again.
  const before = asked;
  await expect.poll(() => asked, { timeout: 60_000 }).toBeGreaterThan(before - 1);
  await page.waitForTimeout(3000);
  expect(loads).toBe(2);
  await expect(page.locator("#root")).not.toBeEmpty();
  expect(await page.evaluate(() => localStorage.getItem("ps5upload.webui-reloaded-for-build"))).toMatch(/^new-0\.js(,new-\d\.js)*$/);
});

test("a page that is the build its origin serves stays, with an engine of another version", async ({ page }) => {
  await seedConsole(page);
  await routeEngine(page, (path) => (path === "/api/version" ? { version: "1.2.3", caps: {} } : undefined));
  let asked = 0;
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/index.html") asked++;
  });
  let loads = 0;
  page.on("load", () => loads++);
  await page.goto("/", { waitUntil: "load" });
  // (Twice in the dev server's page, whose effects run twice.)
  await expect.poll(() => asked, { timeout: 60_000 }).toBeGreaterThan(0);
  await page.waitForTimeout(3000);
  expect(loads).toBe(1);
  expect(await page.evaluate(() => localStorage.getItem("ps5upload.webui-reloaded-for-build"))).toBeNull();
});
