import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";

test("browser payload selection sends bytes only after the Send action", async ({ page }) => {
  let sends = 0;
  let sent: Buffer | null = null;
  await page.addInitScript(() => window.localStorage.setItem("ps5upload.host", "192.168.1.100"));
  await page.route((url) => url.pathname.startsWith("/api/"), async (route) => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = {};
    if (path === "/api/version") body = { version: "7.1.11", caps: {} };
    if (path === "/api/ps5/status") body = { ok: true };
    if (path === "/api/payload/send") {
      sends++;
      sent = route.request().postDataBuffer();
      body = { bytes_sent: sent?.length };
    }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto("/payloads?tab=send", { waitUntil: "domcontentloaded" });
  const bytes = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 2, 3]);
  await page.getByLabel("Payload file").setInputFiles({ name: "test.elf", mimeType: "application/octet-stream", buffer: bytes });
  expect(sends).toBe(0);
  await page.getByRole("button", { name: "Send payload", exact: true }).click();
  await expect.poll(() => sends).toBe(1);
  expect(sent).toEqual(bytes);
  await expect(page.getByText("Sent 7 bytes to the loader.", { exact: true })).toBeVisible();
});

test("browser files stage to the server and enter review without starting a transfer", async ({ page }) => {
  let staged = 0;
  let transfers = 0;
  await page.addInitScript(() => window.localStorage.setItem("ps5upload.host", "192.168.1.100"));
  await page.route((url) => url.pathname.startsWith("/api/"), async (route) => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = {};
    if (path === "/api/version") body = { version: "7.1.11", caps: {} };
    if (path === "/api/ps5/status") body = { ok: true };
    if (path === "/api/ps5/volumes") body = { volumes: [] };
    if (path === "/api/files/upload") {
      staged++;
      expect(route.request().postDataBuffer()?.toString()).toContain("notes.txt");
      body = { upload_id: "test-upload", path: "/tmp/test-upload/notes.txt", size: 5, filename: "notes.txt" };
    }
    if (path.startsWith("/api/transfer/")) transfers++;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto("/upload", { waitUntil: "domcontentloaded" });
  const picker = page.getByRole("button", { name: "From this device…", exact: true });
  const chooser = page.waitForEvent("filechooser");
  await picker.click();
  await (await chooser).setFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
  await expect.poll(() => staged).toBe(1);
  await expect(page.getByText("/tmp/test-upload/notes.txt", { exact: true }).first()).toBeVisible();
  expect(transfers).toBe(0);
});

/** The engine's staging area, as far as the page can tell: every file lands under its upload. */
async function stagingEngine(page: Page, opts: { refuse?: string; hang?: string } = {}) {
  const seen = { staged: [] as string[], removed: [] as string[], totals: [] as (string | null)[], transfers: 0 };
  let next = 0;
  await page.addInitScript(() => window.localStorage.setItem("ps5upload.host", "192.168.1.100"));
  await page.route((url) => url.pathname.startsWith("/api/"), async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    let status = 200;
    let body: unknown = {};
    if (path === "/api/version") body = { version: "14.0.19", caps: {} };
    if (path === "/api/ps5/status") body = { ok: true };
    if (path === "/api/ps5/volumes") body = { volumes: [] };
    if (path === "/api/local/inspect-folder") {
      body = { ok: true, result: { path: "/stage", meta_source: "none", total_size: 3, file_count: 3 }, wrapped_hint: null };
    }
    if (path === "/api/files/upload") {
      const name = /filename="([^"]*)"/.exec(route.request().postDataBuffer()?.toString() ?? "")?.[1] ?? "";
      const rel = url.searchParams.get("relpath");
      seen.totals.push(url.searchParams.get("total_bytes"));
      if (opts.hang === name) return; // never answered: the page is left to cancel it
      if (opts.refuse === name) {
        status = 507;
        body = { error: "Not enough space: needs 90.0 GiB, 12.0 GiB free." };
      } else {
        const id = url.searchParams.get("upload_id") ?? `up${next++}`;
        seen.staged.push(`${id}/${rel ?? name}`);
        body = {
          upload_id: id,
          path: `/stage/${id}/${rel ?? name}`,
          size: 1,
          filename: name,
          ...(rel ? { root: `/stage/${id}/${rel.split("/")[0]}` } : {}),
        };
      }
    }
    if (path.startsWith("/api/pkg/upload/") && route.request().method() === "DELETE") {
      seen.removed.push(path.split("/").pop()!);
    }
    if (path.startsWith("/api/transfer/")) seen.transfers++;
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) }).catch(() => {});
  });
  await page.goto("/upload", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: "From this device…", exact: true })).toBeVisible({ timeout: 30_000 });
  return seen;
}

/** Drops onto `selector` what a file manager would give: `Game/sub/a.bin` is a file in a folder,
 *  `Game/empty/` a folder with nothing in it. Read back through the browser's own entries. */
async function dropTree(page: Page, selector: string, paths: string[]) {
  await page.evaluate(
    ({ selector, paths }) => {
      type Node = { name: string; kids: Map<string, Node> | null };
      const top = new Map<string, Node>();
      for (const p of paths) {
        let level = top;
        const parts = p.split("/");
        parts.forEach((name, i) => {
          if (!name) return;
          const leaf = i === parts.length - 1;
          if (!level.has(name)) level.set(name, { name, kids: leaf ? null : new Map() });
          level = level.get(name)!.kids ?? level;
        });
      }
      const entry = (n: Node): unknown =>
        n.kids
          ? {
              name: n.name,
              isFile: false,
              isDirectory: true,
              createReader: () => {
                const left = [...n.kids!.values()].map(entry);
                // Browsers answer in batches of 100.
                return { readEntries: (ok: (e: unknown[]) => void) => setTimeout(() => ok(left.splice(0, 100))) };
              },
            }
          : {
              name: n.name,
              isFile: true,
              isDirectory: false,
              file: (ok: (f: File) => void) => ok(new File(["x"], n.name)),
            };
      const items = [...top.values()].map((n) => ({
        kind: "file",
        webkitGetAsEntry: () => entry(n),
        getAsFile: () => new File(["x"], n.name),
      }));
      const dataTransfer = { types: ["Files"], items, files: [], dropEffect: "none" };
      for (const type of ["dragover", "drop"]) {
        const e = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(e, "dataTransfer", { value: dataTransfer });
        document.querySelector(selector)!.dispatchEvent(e);
      }
    },
    { selector, paths },
  );
}

test("a folder dropped anywhere on the Upload screen keeps its subfolders and enters review", async ({ page }) => {
  const seen = await stagingEngine(page);
  await dropTree(page, "h1", ["Game/eboot.bin", "Game/sce_sys/param.json", "Game/sce_sys/about/icon0.png", "Game/empty/"]);
  await expect(page.getByText("/stage/up0/Game", { exact: true }).first()).toBeVisible();
  expect(seen.staged).toEqual([
    "up0/Game/eboot.bin",
    "up0/Game/sce_sys/param.json",
    "up0/Game/sce_sys/about/icon0.png",
  ]);
  expect(seen.totals).toEqual(["3", null, null]);
  await expect(page.getByText("Empty folders aren't sent from a browser").first()).toBeVisible();
  expect(seen.transfers).toBe(0);
});

test("a mix of files and folders dropped together is one review list", async ({ page }) => {
  const seen = await stagingEngine(page);
  await dropTree(page, "h1", ["notes.txt", "Game/a.bin", "Backport/fakelib/b.prx"]);
  await expect(page.getByText("3 sources")).toBeVisible();
  for (const name of ["notes.txt", "Game", "Backport"])
    await expect(page.getByRole("checkbox", { name: `Include ${name}`, exact: true })).toBeChecked();
  expect(seen.staged).toEqual(["up0/notes.txt", "up1/Game/a.bin", "up2/Backport/fakelib/b.prx"]);
  expect(seen.transfers).toBe(0);
});

test("a folder of thousands of files is one row", async ({ page }) => {
  test.setTimeout(120_000);
  const seen = await stagingEngine(page);
  await dropTree(page, "h1", Array.from({ length: 1500 }, (_, i) => `Game/d${i % 7}/f${i}.bin`));
  await expect(page.getByText("/stage/up0/Game", { exact: true }).first()).toBeVisible({ timeout: 100_000 });
  expect(seen.staged).toHaveLength(1500);
  await expect(page.getByText("f1499.bin")).toHaveCount(0);
});

test("a full server is named; the half folder goes, the finished file stays for the review", async ({ page }) => {
  const seen = await stagingEngine(page, { refuse: "b.bin" });
  await dropTree(page, "h1", ["loose.bin", "Game/a.bin", "Game/b.bin"]);
  await expect(
    page.getByText("The server doesn't have enough free space: it needs 90.0 GiB, and 12.0 GiB is free.").first(),
  ).toBeVisible();
  await expect.poll(() => seen.removed).toEqual(["up1"]);
  await expect(page.getByText("/stage/up0/loose.bin", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("/stage/up1/", { exact: false })).toHaveCount(0);
});

test("a cancelled folder leaves nothing on the server", async ({ page }) => {
  const seen = await stagingEngine(page, { hang: "b.bin" });
  await dropTree(page, "h1", ["Game/a.bin", "Game/b.bin"]);
  await expect.poll(() => seen.totals.length).toBe(2);
  await page.getByRole("main").getByRole("button", { name: "Cancel", exact: true }).first().click();
  await expect.poll(() => seen.removed).toEqual(["up0"]);
  await expect(page.getByRole("button", { name: "From this device…", exact: true })).toBeEnabled();
  await expect(page.getByText("/stage/", { exact: false })).toHaveCount(0);
});

test("the folder button sends the picked folder with its structure", async ({ page }, info) => {
  const seen = await stagingEngine(page);
  const dir = info.outputPath("Game");
  mkdirSync(join(dir, "sce_sys"), { recursive: true });
  writeFileSync(join(dir, "eboot.bin"), "x");
  writeFileSync(join(dir, "sce_sys", "param.json"), "{}");
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Folder from this device…", exact: true }).click();
  await (await chooser).setFiles(dir);
  await expect(page.getByText("/stage/up0/Game", { exact: true }).first()).toBeVisible();
  expect([...seen.staged].sort()).toEqual(["up0/Game/eboot.bin", "up0/Game/sce_sys/param.json"]);
});
