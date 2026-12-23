import { expect, test, type Page } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

// The drive and folder an upload goes to are remembered for the console, and the card says when the
// file does not fit there and which drive has room.

const vol = (path: string, free: number) => ({
  path, writable: true, is_placeholder: false, fs_type: "bfs",
  free_bytes: free, allocatable_bytes: free, total_bytes: 2e12,
});

async function open(page: Page, drives: { list: ReturnType<typeof vol>[] }) {
  await routeEngine(page, (path) => {
    if (path === "/api/version") return { version: "14.0.0", caps: {} };
    if (path === "/api/ps5/status") return { ok: true, version: "14.0.0" };
    if (path === "/api/files/upload")
      return { upload_id: "u1", path: "/tmp/u1/big.bin", size: 5, filename: "big.bin" };
    if (path === "/api/local/list-dir") return [{ name: "big.bin", path: "/tmp/u1/big.bin", is_dir: false, size: 100e9 }];
    if (path === "/api/ps5/volumes") return { volumes: drives.list };
    return {};
  });
}

async function pick(page: Page) {
  await page.goto("/send", { waitUntil: "domcontentloaded" });
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "From this device…", exact: true }).click();
  await (await chooser).setFiles({ name: "big.bin", mimeType: "application/octet-stream", buffer: Buffer.from("hello") });
}

test("one press moves a file that does not fit to a drive with room, and the drive is remembered", async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem("ps5upload.host", "192.168.1.100"));
  const drives = { list: [vol("/data", 40e9), vol("/mnt/ext1", 900e9)] };
  await open(page, drives);
  await pick(page);
  const drive = page.getByRole("combobox", { name: "Drive", exact: true });
  await expect(drive).toHaveValue("/data", { timeout: 30_000 });
  await expect(page.getByTestId("upload-fit")).toContainText("too big for this drive");
  await page.getByTestId("upload-fit-switch").click();
  await expect(drive).toHaveValue("/mnt/ext1");
  await expect(page.getByTestId("upload-fit")).toContainText("fits on this drive");

  // After a restart of the app.
  await pick(page);
  await expect(drive).toHaveValue("/mnt/ext1", { timeout: 30_000 });

  // The drive is unplugged: said, and nothing is aimed at it.
  drives.list = [vol("/data", 900e9)];
  await pick(page);
  await expect(page.getByTestId("upload-dest-missing")).toContainText("/mnt/ext1 isn't there right now", { timeout: 30_000 });
  await expect(drive).toHaveValue("/data");
});
