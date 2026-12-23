import { expect, test, type Page } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

// "Reinstall?" and "Not enough space?" used to be asked when the install's own turn came, after the
// whole package had been sent and with three minutes to answer. They are asked when Install is
// pressed, once, and the install then doesn't stop to ask them again.

const CONTENT = "UP0000-PPSA01234_00-TESTGAME00000000";
const status = {
  job: "j1", ps5_addr: "192.168.1.100", content_id: CONTENT, title_id: "PPSA01234", route: "stream", code: 0,
  hint: null, reason: null, app_ver_before: null, app_ver_after: null, patch_verdict: null, shortened: false,
  metrics: { total_bytes: 0, served_bytes: 0, throughput_mbps: 0, phase_ms: {}, retries: 0, sony_rc: 0 },
  started_at: 1, updated_at: 1,
};

async function openWithInstalledGame(page: Page) {
  const installs: { options?: Record<string, unknown> }[] = [];
  await page.addInitScript(() => window.localStorage.setItem("ps5upload.host", "192.168.1.100"));
  await routeEngine(page, (path, req) => {
    if (path === "/api/version") return { version: "14.0.0", caps: {} };
    if (path === "/api/ps5/status") return { ok: true, version: "14.0.0" };
    if (path === "/api/ps5/readiness") return { ready: true, detail: "" };
    if (path === "/api/ps5/volumes")
      return { volumes: [{ path: "/data", writable: true, is_placeholder: false, free_bytes: 1e12, total_bytes: 2e12 }] };
    if (path === "/api/files/upload")
      return { upload_id: "u1", path: "/tmp/staged/GameA.pkg", size: 5, filename: "GameA.pkg" };
    if (path === "/api/pkg/parse-split")
      return {
        head: { content_id: CONTENT, title: "Game A", category: "gd", platform: "ps5", app_ver: "01.00" },
        parts: [],
        total_size: 1 << 30,
      };
    if (path === "/api/pkg/install/preflight")
      return { state: "installed", title_id: "PPSA01234", detail: "", category: "gd", installed_version: "01.00", installed_artifacts: [] };
    if (path === "/api/pkg/install") {
      installs.push(req.postDataJSON() as { options?: Record<string, unknown> });
      return { ok: true, job: "j1" };
    }
    if (path === "/api/pkg/install/status")
      // The engine's own guard stops the first try, as it does for any installed game.
      return installs.at(-1)?.options?.allow_destructive_reinstall
        ? { ...status, phase: "done", verdict: "installed" }
        : { ...status, phase: "failed", verdict: "failed", reason: "destructive_guard", replaces: "game" };
    return {};
  });
  await page.goto("/send", { waitUntil: "domcontentloaded" });
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "From this device…", exact: true }).click();
  await (await chooser).setFiles([{ name: "GameA.pkg", mimeType: "application/octet-stream", buffer: Buffer.from("GameA") }]);
  await expect(page.getByTestId("pkg-fact")).toHaveText("Already installed (01.00)", { timeout: 30_000 });
  await expect(page.getByTestId("pkg-room")).toContainText("free to install");
  return installs;
}

test("a no queues nothing and leaves the pick as it was", async ({ page }) => {
  const installs = await openWithInstalledGame(page);
  await page.getByTestId("upload-stream-install").click();
  const ask = page.getByRole("alertdialog");
  await expect(ask).toContainText("Reinstall Game A?");
  expect(installs).toHaveLength(0);
  await ask.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByTestId("queue-row")).toHaveCount(0);
  await expect(page.getByTestId("upload-stream-install")).toBeEnabled();
});

test("a yes is asked for once: the install goes through without another question", async ({ page }) => {
  const installs = await openWithInstalledGame(page);
  await page.getByTestId("upload-stream-install").click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Reinstall", exact: true }).click();
  await expect.poll(() => installs.length, { timeout: 30_000 }).toBe(2);
  expect(installs[1].options?.allow_destructive_reinstall).toBe(true);
  await expect(page.getByTestId("queue-row").first()).toContainText("installed", { timeout: 30_000 });
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
});
