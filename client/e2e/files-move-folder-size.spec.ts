import { expect, test, type Page } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

// Move to… another drive: a folder's size is measured once the dialog needs it, a folder that
// won't fit is refused, one whose measuring was stopped says its size isn't known, and a new
// drive's homebrew folder is made by the move.

const vol = (path: string, free: number) => ({
  path,
  fs_type: "ufs",
  total_bytes: 900e9,
  free_bytes: free,
  allocatable_bytes: free,
  writable: true,
  is_placeholder: false,
});

async function open(page: Page) {
  await page.addInitScript(() => window.localStorage.setItem("ps5upload.host", "192.168.0.5"));
  const calls: string[] = [];
  const state = { bytes: null as number | null, running: false, rev: 1 };
  const queue = () => ({
    rev: state.rev,
    running: state.running ? { addr: "x", path: "/data/GameA", started_at_ms: 0, files: 0, bytes: 0 } : null,
    queued: [],
    paused: null,
    keep_fresh: false,
  });
  await routeEngine(page, (path, req) => {
    if (path === "/api/version") return { version: "14.0.0", caps: {} };
    if (path === "/api/ps5/status") return { command_count: 1, instance_id: 1, prior_instance: "clean", version: "14.0.0" };
    if (path === "/api/ps5/volumes") return { volumes: [vol("/data", 400e9), vol("/mnt/usb0", 50e9)] };
    if (path === "/api/ps5/list-dir")
      return { path: "/data", entries: [{ name: "GameA", kind: "dir", size: 0, mtime: 1 }], truncated: false, total_scanned: 1, returned: 1 };
    if (path === "/api/ps5/folder-sizes")
      return {
        dir: "/data",
        self: null,
        children: state.bytes === null ? {} : { GameA: { bytes: state.bytes, files: 1, measured_at_ms: 1, source: "measured", stored: true, partial: false } },
        queue: queue(),
      };
    if (path === "/api/ps5/folder-sizes/measure") {
      calls.push(`measure ${(req.postDataJSON() as { paths: string[] }).paths.join()}`);
      state.running = true;
      return queue();
    }
    if (path === "/api/ps5/folder-sizes/cancel") {
      calls.push("cancel");
      state.running = false;
      return queue();
    }
    if (path === "/api/ps5/folder-sizes/queue") return queue();
    // Only what changes something: a move that takes a moment is also asked how far it is (a GET).
    if (path.startsWith("/api/ps5/fs/") && req.method() === "POST") {
      const b = req.postDataJSON() as { path?: string; to?: string };
      calls.push(`${path.split("/").pop()} ${b.path ?? b.to}`);
    }
    return {};
  });
  // The routes above are tried last first: the missing folder's answer must win.
  await page.route(
    (u) => u.pathname === "/api/ps5/list-dir" && u.searchParams.get("path") === "/mnt/usb0/homebrew",
    (route) => route.fulfill({ status: 502, contentType: "application/json", body: '{"error":"fs_list_dir_errno_2"}' }),
  );
  await page.goto("/files", { waitUntil: "domcontentloaded" });
  const main = page.getByRole("main");
  await expect(main.getByText("GameA", { exact: true })).toBeVisible({ timeout: 30_000 });
  await main.getByTitle("Select all").check();
  await main.getByRole("button", { name: "Move to…" }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Already in this folder.")).toBeVisible();
  expect(calls).toEqual([]);
  await dialog.getByRole("button", { name: /\/mnt\/usb0\/homebrew/ }).click();
  await expect(dialog.getByText("Measuring the size…")).toBeVisible();
  expect(calls).toEqual(["measure /data/GameA"]);
  return { dialog, calls, state };
}

test("a folder that won't fit on the other drive is refused once measured", async ({ page }) => {
  const { dialog, state } = await open(page);
  Object.assign(state, { bytes: 90e9, running: false, rev: 2 });
  await expect(dialog.getByText(/83\.8\d? GiB won't fit there/)).toBeVisible({ timeout: 15_000 });
  await expect(dialog.getByRole("button", { name: "Move here" })).toBeDisabled();
  await expect(dialog.getByRole("link", { name: "Plan space" })).toBeVisible();
});

test("stopping the measuring leaves the size unknown, and the move makes the missing folder", async ({ page }) => {
  const { dialog, calls } = await open(page);
  await dialog.getByRole("button", { name: "Stop measuring" }).click();
  await expect(dialog.getByText(/The size isn't known/)).toBeVisible();
  await expect(dialog.getByTestId("move-creates-folder")).toHaveText(/\/mnt\/usb0\/homebrew isn't there yet and will be created/);
  await dialog.getByRole("button", { name: "Move here" }).click();
  await expect.poll(() => calls).toEqual([
    "measure /data/GameA",
    "cancel",
    "mkdir /mnt/usb0/homebrew",
    expect.stringMatching(/^(move|copy) \/mnt\/usb0\/homebrew\/GameA$/),
  ]);
});
