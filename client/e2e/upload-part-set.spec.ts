import { expect, test, type Page } from "@playwright/test";

// A game packed as Game.part01.zip … part03.zip is three archives: picking one of them sent a third
// of the game. The main action sends the whole set, one part after the other, into one folder.

const PARTS = ["Game.part01.zip", "Game.part02.zip", "Game.part03.zip"];
const ZIP = {
  file_count: 2, total_uncompressed: 10, compressed_size: 5, title: null, title_id: null, content_id: null,
  application_category_type: null, game_root: null, entry_names_complete: true,
  entry_names: ["PPSA01234/sce_sys/icon0.png", "PPSA01234/eboot.bin"],
};

/** The send page with part 2 of 3 picked; the transfers it starts are collected. */
async function openWithPart(page: Page, picked: "one" | "list") {
  const sent: { src: string; dest: string }[] = [];
  await page.addInitScript(() => window.localStorage.setItem("ps5upload.host", "192.168.1.100"));
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/ps5/list-dir") {
        await route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({ error: "payload rejected FS_LIST_DIR: fs_list_dir_opendir_errno_2" }),
        });
        return;
      }
      let body: unknown = {};
      if (path === "/api/version") body = { version: "14.0.0", caps: {} };
      if (path === "/api/ps5/status") body = { ok: true, version: "14.0.0" };
      if (path === "/api/local/list-dir")
        body = PARTS.map((name) => ({ name, path: `/pc/${name}`, is_dir: false, size: 5 }));
      if (path === "/api/ps5/volumes")
        body = { volumes: [{ path: "/data", writable: true, is_placeholder: false, free_bytes: 1e12, total_bytes: 2e12 }] };
      if (path === "/api/transfer/zip") {
        const b = route.request().postDataJSON() as Record<string, string>;
        sent.push({ src: Object.values(b).find((v) => String(v).endsWith(".zip")) ?? "", dest: b.dest ?? b.dest_root });
        body = { job_id: `job-${sent.length}` };
      }
      if (path.startsWith("/api/jobs/"))
        body = { job_id: "j", status: "done", bytes_sent: 5, total_bytes: 5, files_sent: 1, total_files: 1 };
      await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    },
  );
  await page.goto("/send", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("send-drop")).toBeVisible({ timeout: 30_000 });
  // The browser build reads no archives (the apps do): the pick is put in as already inspected.
  await page.evaluate(async ([how, zipInfo]) => {
    const archive = (path: string) => ({ kind: "archive", path, meta: null, wrappedHint: null, zipInfo });
    if (how === "one") {
      const { useUploadStore } = await import(/* @vite-ignore */ "/src/state/upload.ts" as string);
      useUploadStore.setState({ source: archive("/pc/Game.part02.zip") });
    } else {
      const { useUploadBatch, setBatchInspector } = await import(/* @vite-ignore */ "/src/state/uploadBatch.ts" as string);
      setBatchInspector(async (path: string) => archive(path));
      useUploadBatch.getState().add([{ path: "/pc/Game.part02.zip", isDir: false }]);
    }
  }, [picked, ZIP] as const);
  return sent;
}

test("Upload sends every part of the set into one folder", async ({ page }) => {
  const sent = await openWithPart(page, "one");
  await expect(page.getByText("This is part 2 of 3")).toBeVisible();
  await expect(page.getByTestId("upload-only-this-part")).toBeVisible();
  await page.getByRole("button", { name: "Upload all 3 parts", exact: true }).click();
  await expect.poll(() => sent.map((s) => s.src), { timeout: 30_000 }).toEqual(PARTS.map((p) => `/pc/${p}`));
  expect(new Set(sent.map((s) => s.dest)).size).toBe(1);
  await expect(page.getByTestId("queue-row")).toHaveCount(3);
});

test("Only this part sends just the one", async ({ page }) => {
  const sent = await openWithPart(page, "one");
  await page.getByTestId("upload-only-this-part").click();
  await expect.poll(() => sent.map((s) => s.src), { timeout: 30_000 }).toEqual(["/pc/Game.part02.zip"]);
  await expect(page.getByTestId("queue-row")).toHaveCount(1);
});

test("in a list, the missing parts are one press away", async ({ page }) => {
  await openWithPart(page, "list");
  await page.getByRole("button", { name: "Add the other 2", exact: true }).click();
  await expect(page.getByText("3 sources")).toBeVisible();
  await expect(page.getByTestId("batch-add-parts")).toHaveCount(0);
});
