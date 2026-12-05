import { expect, test, type Page, type Route } from "@playwright/test";

// "Download to PS5": in Files › Download from a link, "The PS5 itself" makes the console's
// helper download the link into the open folder. An https:// link is checked on the PS5 and starts
// at once; the certificate check can be turned off for a server the user trusts. Progress shows
// and Cancel stops the job. The engine is a fake.

const HOST = "192.168.0.5";
const JOB = "11111111-2222-3333-4444-555555555555";

interface Seen {
  starts: Array<Record<string, unknown>>;
  cancels: string[];
}

async function fakeEngine(page: Page): Promise<Seen> {
  const seen: Seen = { starts: [], cancels: [] };
  await page.addInitScript((host) => {
    window.localStorage.setItem("ps5upload.host", host);
  }, HOST);
  const json = (route: Route, body: unknown, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    async (route) => {
      const url = new URL(route.request().url());
      const p = url.pathname;
      if (p === "/api/version") return json(route, { caps: { rar: true }, version: "13.0.12" });
      if (p === "/api/ps5/status")
        return json(route, {
          command_count: 1,
          instance_id: 1,
          max_transfer_streams: 8,
          prior_instance: "clean",
          ps5_kernel: "r229358/releases/13.60 Jul 17 2026 02:16:29",
          started_at_unix: 1791360198,
          ucred_elevated: true,
          version: "13.0.12",
        });
      if (p === "/api/ps5/volumes") return json(route, { volumes: [] });
      if (p === "/api/ps5/list-dir")
        return json(route, {
          path: url.searchParams.get("path") ?? "/data",
          entries: [{ name: "homebrew", kind: "dir", size: 0, mtime: 1791360199 }],
          truncated: false,
          total_scanned: 1,
          returned: 1,
        });
      if (p === "/api/ps5/fs/download-url") {
        seen.starts.push(route.request().postDataJSON());
        return json(route, { job_id: JOB }, 202);
      }
      if (p === `/api/jobs/${JOB}/cancel` || (p.endsWith("/cancel") && p.includes(JOB))) {
        seen.cancels.push(p);
        return json(route, {});
      }
      if (p.startsWith("/api/jobs/"))
        return json(route, {
          status: seen.cancels.length ? "failed" : "running",
          error: seen.cancels.length ? "cancelled" : undefined,
          error_reason: seen.cancels.length ? "cancelled" : undefined,
          bytes_sent: 1024 * 1024,
          total_bytes: 4 * 1024 * 1024,
        });
      if (p === "/api/jobs") return json(route, []);
      return json(route, {});
    },
  );
  return seen;
}

async function openPanel(page: Page) {
  await page.goto("/files", { waitUntil: "domcontentloaded" });
  const main = page.getByRole("main");
  await expect(main.getByText("homebrew", { exact: true })).toBeVisible({ timeout: 30_000 });
  await main.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Download from a link" }).click();
  await page.getByTestId("fs-link-by-ps5").click();
  await expect(page.getByTestId("fs-console-download")).toBeVisible();
}

test("Download to PS5: an http link starts on the console, shows progress, and cancels", async ({ page }) => {
  const seen = await fakeEngine(page);
  await openPanel(page);
  await page.getByTestId("condl-url").fill("http://files.example.com/dl/tool.bin");
  await expect(page.getByTestId("condl-name")).toHaveValue("tool.bin");
  await expect(page.getByTestId("condl-https")).toHaveCount(0);
  await page.getByTestId("condl-start").click();

  await expect.poll(() => seen.starts.length).toBe(1);
  expect(seen.starts[0]).toMatchObject({
    addr: HOST,
    url: "http://files.example.com/dl/tool.bin",
    file_name: "tool.bin",
    overwrite: false,
    insecure_tls: false,
  });
  expect(String(seen.starts[0].dest_dir).startsWith("/")).toBe(true);
  await expect(page.getByTestId("condl-progress")).toContainText("(25%)");

  await page.getByTestId("condl-cancel").click();
  await expect.poll(() => seen.cancels.length).toBeGreaterThan(0);
  await expect(page.getByTestId("condl-start")).toBeVisible();
});

test("Download to PS5: an https link is checked on the PS5 and starts at once", async ({ page }) => {
  const seen = await fakeEngine(page);
  await openPanel(page);
  await page.getByTestId("condl-url").fill("https://files.example.com/dl/Game.pkg?token=abc");
  await expect(page.getByTestId("condl-https")).toContainText("checks the server");
  await expect(page.getByTestId("condl-start")).toBeEnabled();
  await page.getByTestId("condl-start").click();
  await expect.poll(() => seen.starts.length).toBe(1);
  expect(seen.starts[0]).toMatchObject({ file_name: "Game.pkg", insecure_tls: false });
});

test("Download to PS5: the certificate check can be turned off for a trusted server", async ({ page }) => {
  const seen = await fakeEngine(page);
  await openPanel(page);
  await page.getByTestId("condl-url").fill("https://nas.local.example/dl/Game.pkg");
  await page.getByText("Don't check the certificate (only for a server you trust)").click();
  await page.getByTestId("condl-start").click();
  await expect.poll(() => seen.starts.length).toBe(1);
  expect(seen.starts[0]).toMatchObject({ insecure_tls: true });
});

test("Download to PS5: a link the console cannot use is refused before anything starts", async ({ page }) => {
  const seen = await fakeEngine(page);
  await openPanel(page);
  await page.getByTestId("condl-url").fill("ftp://files.example.com/a.bin");
  await expect(page.getByTestId("condl-invalid")).toBeVisible();
  await expect(page.getByTestId("condl-start")).toBeDisabled();
  expect(seen.starts).toEqual([]);
});
