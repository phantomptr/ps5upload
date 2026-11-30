import { expect, test } from "@playwright/test";

import { LIVING_ROOM, routeEngine, seedConsole } from "./fixtures/engine";

test("Download starts a direct console job in the chosen folder", async ({ page }) => {
  await seedConsole(page);
  let body: unknown;
  let probed = false;
  await routeEngine(page, (path, req) => {
    if (path === "/api/version") return { version: "12.6.32", caps: {} };
    if (path === "/api/ps5/status") return { ok: true, version: "12.6.32", ucred_elevated: true };
    if (path === "/api/ps5/volumes") return { volumes: [] };
    if (path === "/api/ps5/list-dir") {
      const folder = new URL(req.url()).searchParams.get("path");
      return { entries: folder === "/data" ? [{ name: "incoming", kind: "dir" }] : [] };
    }
    if (path === "/api/link/probe") probed = true;
    if (path === "/api/link/download") {
      body = req.postDataJSON();
      return { job_id: "direct-test" };
    }
    if (path === "/api/jobs/direct-test") {
      return { status: "done", bytes_sent: 8, dest: "/data/incoming/notes.txt" };
    }
    return undefined;
  });

  await page.goto("/download", { waitUntil: "domcontentloaded" });
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: "Download", exact: true })).toBeVisible();
  await main.getByRole("textbox", { name: "Link", exact: true }).fill("http://files.example.com/my%20notes.txt");
  const fileName = main.getByRole("textbox", { name: "File name" });
  await expect(fileName).toHaveValue("my notes.txt");
  await fileName.fill("notes.txt");

  await main.getByRole("button", { name: "Browse", exact: true }).click();
  const folderPicker = page.getByRole("dialog", { name: "Folder on the PS5" });
  await folderPicker.getByRole("button", { name: "incoming", exact: true }).click();
  await folderPicker.getByRole("button", { name: "Choose a folder", exact: true }).click();
  await expect(main.getByRole("textbox", { name: "Folder on the PS5" })).toHaveValue("/data/incoming");

  await main.getByRole("button", { name: "Download to the PS5" }).click();
  await expect(main.getByText("Saved on the PS5 at /data/incoming/notes.txt")).toBeVisible();
  expect(body).toMatchObject({
    addr: LIVING_ROOM.host,
    url: "http://files.example.com/my%20notes.txt",
    dest_dir: "/data/incoming",
    file_name: "notes.txt",
    direct: true,
    unpack: false,
  });
  expect(body).not.toHaveProperty("dns_redirect_hosts");
  expect(probed).toBe(false);
});

test("An HTTPS download sends only the link to the PS5", async ({ page }) => {
  await seedConsole(page);
  const submissions: unknown[] = [];
  await routeEngine(page, (path, req) => {
    if (path === "/api/version") return { version: "12.6.32", caps: {} };
    if (path === "/api/ps5/status") return { ok: true, version: "12.6.32", ucred_elevated: true };
    if (path === "/api/link/download") {
      submissions.push(req.postDataJSON());
      return { job_id: "https-test" };
    }
    if (path === "/api/jobs/https-test") {
      return { status: "done", bytes_sent: 8, dest: "/data/notes.txt" };
    }
    return undefined;
  });

  await page.goto("/download", { waitUntil: "domcontentloaded" });
  const main = page.getByRole("main");
  const url = "https://files.example.com/notes.txt";
  await main.getByRole("textbox", { name: "Link", exact: true }).fill(url);
  await main.getByRole("button", { name: "Download to the PS5" }).click();
  await expect(main.getByText("Saved on the PS5 at /data/notes.txt")).toBeVisible();
  expect(submissions).toHaveLength(1);
  expect(submissions[0]).toMatchObject({ url, direct: true, unpack: false });
  expect(submissions[0]).not.toHaveProperty("dns_redirect_hosts");
});

test("A link that opens a web page offers the page's download links and waits for a pick", async ({ page }) => {
  await seedConsole(page);
  const downloads: Array<Record<string, unknown>> = [];
  const pageLinkRequests: unknown[] = [];
  const sharePage = "https://files.example.com/file/abc/game.pkg/file";
  const fileUrl = "https://download7.files.example.com/token/abc/game.pkg";
  await routeEngine(page, (path, req) => {
    if (path === "/api/version") return { version: "12.6.32", caps: {} };
    if (path === "/api/ps5/status") return { ok: true, version: "12.6.32", ucred_elevated: true };
    if (path === "/api/link/download") {
      downloads.push(req.postDataJSON());
      return { job_id: `job-${downloads.length}` };
    }
    if (path === "/api/jobs/job-1") {
      return {
        status: "failed",
        error: "payload rejected CONSOLE_DOWNLOAD: The link opened a web page, not a file. Use a direct download link.",
      };
    }
    if (path === "/api/link/page-links") {
      pageLinkRequests.push(req.postDataJSON());
      return {
        page_url: sharePage,
        links: [
          { url: fileUrl, label: "Download (1.2 GB)", file_name: "game.pkg", host: "download7.files.example.com", other_site: false },
          { url: "https://mirror.test/game.pkg", label: "Mirror", file_name: "game.pkg", host: "mirror.test", other_site: true },
        ],
      };
    }
    if (path === "/api/jobs/job-2") return { status: "done", bytes_sent: 8, dest: "/data/game.pkg" };
    return undefined;
  });

  await page.goto("/download", { waitUntil: "domcontentloaded" });
  const main = page.getByRole("main");
  await main.getByRole("textbox", { name: "Link", exact: true }).fill(sharePage);
  await main.getByRole("button", { name: "Download to the PS5" }).click();

  const found = main.getByRole("region", { name: "Links found on this page" });
  await expect(found.getByText("download7.files.example.com")).toBeVisible();
  await expect(found.getByText("Other site")).toHaveCount(1);
  await expect(found.getByText("Download (1.2 GB)")).toBeVisible();
  // The PS5 made the only request to the pasted link; the engine was asked for the page's links.
  expect(downloads).toHaveLength(1);
  expect(downloads[0]).toMatchObject({ url: sharePage, direct: true });
  expect(pageLinkRequests).toEqual([{ url: sharePage }]);
  await expect(main.getByText(/The link opened a web page/)).toHaveCount(0);

  await found.getByRole("button", { name: "Download this: game.pkg" }).first().click();
  await expect(main.getByText("Saved on the PS5 at /data/game.pkg")).toBeVisible();
  expect(downloads).toHaveLength(2);
  expect(downloads[1]).toMatchObject({ url: fileUrl, file_name: "game.pkg", direct: true, unpack: false });
  await expect(main.getByRole("textbox", { name: "Link", exact: true })).toHaveValue(fileUrl);
});

test("A web page without download links says to use the browser", async ({ page }) => {
  await seedConsole(page);
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { version: "12.6.32", caps: {} };
    if (path === "/api/ps5/status") return { ok: true, version: "12.6.32", ucred_elevated: true };
    if (path === "/api/link/download") return { job_id: "page-job" };
    if (path === "/api/jobs/page-job") {
      return { status: "failed", error: "payload rejected CONSOLE_DOWNLOAD: The link opened a web page, not a file. Use a direct download link." };
    }
    if (path === "/api/link/page-links") return { page_url: "https://site.test/p", links: [] };
    return undefined;
  });

  await page.goto("/download", { waitUntil: "domcontentloaded" });
  const main = page.getByRole("main");
  await main.getByRole("textbox", { name: "Link", exact: true }).fill("https://site.test/p");
  await main.getByRole("button", { name: "Download to the PS5" }).click();
  await expect(main.getByText(/This page has no download link the app can use/)).toBeVisible();
});

test("A picked link without a file name asks for one instead of doing nothing", async ({ page }) => {
  await seedConsole(page);
  const downloads: Array<Record<string, unknown>> = [];
  const folderUrl = "https://dl.files.example.com/get/abc/";
  await routeEngine(page, (path, req) => {
    if (path === "/api/version") return { version: "12.6.32", caps: {} };
    if (path === "/api/ps5/status") return { ok: true, version: "12.6.32", ucred_elevated: true };
    if (path === "/api/link/download") {
      downloads.push(req.postDataJSON());
      return { job_id: `nameless-${downloads.length}` };
    }
    if (path === "/api/jobs/nameless-1") {
      return { status: "failed", error: "payload rejected CONSOLE_DOWNLOAD: The link opened a web page, not a file. Use a direct download link." };
    }
    if (path === "/api/link/page-links") {
      return {
        page_url: "https://files.example.com/s/abc",
        links: [{ url: folderUrl, label: "Download", file_name: null, host: "dl.files.example.com", other_site: false }],
      };
    }
    if (path === "/api/jobs/nameless-2") return { status: "done", bytes_sent: 8, dest: "/data/named.bin" };
    return undefined;
  });

  await page.goto("/download", { waitUntil: "domcontentloaded" });
  const main = page.getByRole("main");
  await main.getByRole("textbox", { name: "Link", exact: true }).fill("https://files.example.com/s/abc");
  await main.getByRole("button", { name: "Download to the PS5" }).click();
  await main.getByRole("button", { name: "Download this: Download" }).click();

  // Not started: the link is filled in and the name is asked for.
  const fileName = main.getByRole("textbox", { name: "File name" });
  await expect(main.getByText(/This link has no file name/)).toBeVisible();
  await expect(fileName).toBeFocused();
  await expect(main.getByRole("textbox", { name: "Link", exact: true })).toHaveValue(folderUrl);
  expect(downloads).toHaveLength(1);

  await fileName.fill("named.bin");
  await main.getByRole("button", { name: "Download to the PS5" }).click();
  await expect(main.getByText("Saved on the PS5 at /data/named.bin")).toBeVisible();
  expect(downloads[1]).toMatchObject({ url: folderUrl, file_name: "named.bin", direct: true });
});
