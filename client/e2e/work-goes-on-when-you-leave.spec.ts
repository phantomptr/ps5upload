import { expect, test, type Page, type Request } from "@playwright/test";

// What was already confirmed goes on when another page, or another PS5's tab, comes to the front:
// for the console it was started on, with its result said. It used to be dropped without a word.

const A = { id: "console-a", name: "Living room", host: "192.168.0.5" };
const B = { id: "console-b", name: "Office", host: "192.168.0.6" };
const status = { command_count: 1, instance_id: 1, prior_instance: "clean", ps5_kernel: "releases/12.40", ucred_elevated: true, version: "14.0.4" };

type Answer = { status?: number; body: unknown } | undefined;

async function open(page: Page, url: string, answer: (path: string, req: Request) => Answer | Promise<Answer>) {
  await page.addInitScript(
    ([a, b]) => {
      window.localStorage.setItem("ps5upload.host", a.host);
      window.localStorage.setItem("ps5upload.roster.v1", JSON.stringify({ profiles: [a, b], active_id: a.id }));
    },
    [A, B],
  );
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      let a = await answer(path, route.request());
      if (!a && path === "/api/version") a = { body: { version: "14.0.4", caps: {} } };
      if (!a && path === "/api/ps5/status") a = { body: status };
      if (!a && path === "/api/jobs") a = { body: [] };
      await route
        .fulfill({ status: a?.status ?? 200, contentType: "application/json", body: JSON.stringify(a?.body ?? {}) })
        .catch(() => {});
    },
  );
  await page.goto(url, { waitUntil: "domcontentloaded" });
}

const tab = (page: Page, c: { id: string }) => page.locator(`[data-console-id="${c.id}"]:visible`);
async function toConsole(page: Page, c: { id: string }) {
  await tab(page, c).click();
  await expect(tab(page, c)).toHaveAttribute("aria-current", "true");
}
/** An answer the test lets go. */
function held() {
  let release = () => {};
  const wait = new Promise<void>((r) => (release = r));
  return { wait, release: () => release(), asked: false };
}
/** The desktop app's commands, for pages the browser version does not have. */
async function desktopApp(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    let id = 0;
    const calls: string[] = [];
    w.__calls = calls;
    w.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args: { path?: string }) => {
        calls.push(`${cmd} ${args?.path ?? ""}`.trim());
        if (cmd === "engine_url_get") return window.location.origin;
        if (cmd === "payload_check") return { ok: true, reachable: true, engine: true, status: { version: "14.0.4", ucred_elevated: true, instance_id: 1 } };
        if (cmd === "screenshots_list") return { items: [{ path: "/user/av_contents/photo/shot.png", size: 10, mtime: 1 }] };
        if (cmd === "save_archive_make_temp") return "/tmp/ss-preview-1";
        if (cmd === "transfer_download") return { job_id: "job-1" };
        if (cmd === "job_status") return { status: "done", bytes_sent: 10, total_bytes: 10 };
        if (cmd === "port_check") return { open: true, error: null };
        if (cmd === "payload_send") return new Promise(() => {}); // still sending
        return null;
      },
      transformCallback: () => ++id,
      unregisterCallback: () => {},
      convertFileSrc: (p: string) => p,
      metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
      plugins: {},
    };
    w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  });
}
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __calls: string[] }).__calls);

const app = (title_id: string, name: string, pid: number) => ({
  pid, name, comm: name, title_id, app_id: pid, memory_mib: 900, threads: 40, kind: "app",
});

test("Restart asks first, and starts the game again though the page was left", async ({ page }) => {
  const calls: string[] = [];
  await open(page, "/payloads?tab=ps5&open=processes", (path, req) => {
    if (path === "/api/ps5/process/list") return { body: { truncated: false, processes: [app("PPSA01234", "Astro Test", 4242)] } };
    if (path === "/api/ps5/process/kill") {
      calls.push("kill");
      return { body: { ok: true } };
    }
    if (path === "/api/ps5/app/launch") {
      calls.push(`launch ${(req.postDataJSON() as { title_id: string }).title_id}`);
      return { body: { ok: true } };
    }
  });
  const restart = page.getByRole("main").getByRole("button", { name: "Restart", exact: true }).first();
  await restart.click({ timeout: 30_000 });
  const ask = page.getByRole("alertdialog");
  await expect(ask).toContainText("Any unsaved progress will be lost");
  expect(calls).toEqual([]);
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(ask).toHaveCount(0);
  expect(calls).toEqual([]);

  await restart.click();
  await ask.getByRole("button", { name: "Restart", exact: true }).click();
  await expect.poll(() => calls).toEqual(["kill"]);
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Volumes", exact: true }).click();
  await expect(page).toHaveURL(/\/volumes/);
  await expect(page.getByRole("heading", { name: "Volumes", exact: true }).filter({ visible: true })).toBeVisible();
  await expect.poll(() => calls, { timeout: 10_000 }).toEqual(["kill", "launch PPSA01234"]);
});

test("Upload goes on for the PS5 it was pressed on, and leaves the other one's form alone", async ({ page }) => {
  const stat = held();
  const sent: { dest: string; addr: string }[] = [];
  await open(page, "/send", async (path, req) => {
    if (path === "/api/files/upload") return { body: { upload_id: "u1", path: "/tmp/u1/notes.txt", size: 5, filename: "notes.txt" } };
    if (path === "/api/ps5/volumes")
      return { body: { volumes: [{ path: "/data", writable: true, is_placeholder: false, free_bytes: 1e12, total_bytes: 2e12 }] } };
    if (path === "/api/ps5/fs/stat") {
      stat.asked = true;
      await stat.wait;
      return { status: 502, body: { error: "payload rejected FS_STAT: fs_stat_failed_errno_2" } };
    }
    if (path === "/api/ps5/list-dir") return { body: { entries: [{ name: "games", kind: "dir", size: 0 }] } };
    if (path.startsWith("/api/transfer/")) {
      sent.push(req.postDataJSON() as { dest: string; addr: string });
      return { body: { job_id: "job-1" } };
    }
    if (path.startsWith("/api/jobs/"))
      return { body: { job_id: "job-1", status: "running", bytes_sent: 2, total_bytes: 5, files_sent: 0, total_files: 1 } };
  });
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "From this device…", exact: true }).click({ timeout: 30_000 });
  await (await chooser).setFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
  const upload = page.getByRole("button", { name: "Upload", exact: true });
  await expect(upload).toBeEnabled({ timeout: 30_000 });
  await upload.click();
  await expect.poll(() => stat.asked).toBe(true);
  await toConsole(page, B);
  stat.release();
  await expect.poll(() => sent.length, { timeout: 30_000 }).toBe(1);
  expect(sent[0].addr).toContain(A.host);
  // Sent, so the form it came from is free again.
  await toConsole(page, A);
  await expect(page.getByRole("button", { name: "From this device…", exact: true })).toBeVisible();
});

test("Close and start starts the game on the PS5 whose game it closed", async ({ page }) => {
  const kill = held();
  const calls: string[] = [];
  const note = (what: string, req: Request) =>
    calls.push(`${what} ${(req.postDataJSON() as { addr: string }).addr.includes(A.host) ? "A" : "B"}`);
  await open(page, "/games", async (path, req) => {
    if (path === "/api/ps5/apps/installed")
      return { body: { titles: [{ title_id: "PPSA01234", title_name: "Astro Bot", origin: "pkg" }, { title_id: "PPSA05678", title_name: "Bloodborne", origin: "pkg" }] } };
    if (path === "/api/ps5/process/list")
      return {
        body: { truncated: false, processes: calls.some((c) => c.startsWith("kill")) ? [] : [app("PPSA05678", "Bloodborne", 77)] },
      };
    if (/\/api\/ps5\/(app\/kill|process\/kill)$/.test(path)) {
      kill.asked = true;
      await kill.wait;
      note("kill", req);
      return { body: { ok: true } };
    }
    if (path === "/api/ps5/app/launch") {
      note("launch", req);
      return { body: { ok: true } };
    }
  });
  await page.getByTestId("collection-card").filter({ hasText: "Astro Bot" }).getByTestId("card-play").click({ timeout: 30_000 });
  await page.getByRole("alertdialog").getByRole("button", { name: "Close and start" }).click();
  await expect.poll(() => kill.asked).toBe(true);
  await toConsole(page, B);
  kill.release();
  await expect.poll(() => calls, { timeout: 30_000 }).toEqual(["kill A", "launch A"]);
});

test("a failed uninstall is said though another PS5 is in front, and stays on the game's page", async ({ page }) => {
  const gone = held();
  await open(page, "/games/PPSA01234", async (path) => {
    if (path === "/api/ps5/apps/installed") return { body: { titles: [{ title_id: "PPSA01234", title_name: "Astro Bot", origin: "pkg" }] } };
    if (path === "/api/ps5/process/list") return { body: { truncated: false, processes: [] } };
    if (path === "/api/games/PPSA01234")
      return { body: { title_id: "PPSA01234", title: "Astro Bot", platform: "PS5", cover: null, copies: [], consoles: [] } };
    if (path === "/api/ps5/app/unregister") {
      gone.asked = true;
      await gone.wait;
      return { status: 502, body: { error: "disk went away" } };
    }
  });
  await page.getByRole("main").getByRole("button", { name: "Uninstall", exact: true }).first().click({ timeout: 30_000 });
  await page.getByRole("alertdialog").getByRole("button", { name: "Uninstall", exact: true }).click();
  await expect.poll(() => gone.asked, { timeout: 10_000 }).toBe(true);
  await toConsole(page, B);
  gone.release();
  // In the notifications, with the PS5 it is about.
  await page.getByRole("button", { name: /^Open notifications/ }).click();
  await expect(page.getByText(/Living room.*Couldn't uninstall Astro Bot/).filter({ visible: true }).first()).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press("Escape");
  await toConsole(page, A);
  await expect(page.getByRole("main").getByText("Couldn't uninstall Astro Bot").first()).toBeVisible();
});

test("the setup says it stopped when its page is left, and can be started again", async ({ page }) => {
  await desktopApp(page);
  await page.addInitScript((id) => {
    window.localStorage.setItem("ps5upload.first_run_files.v1", JSON.stringify({ [id]: { "kstuff-echostretch": "/pc/kstuff.elf" } }));
  }, A.id);
  await open(page, "/first-run", (path) => (path === "/api/ps5/port-check" ? { body: { open: true, error: null } } : undefined));
  const main = page.getByRole("main");
  const start = main.getByRole("button", { name: /^Send \(kstuff/ });
  await start.click({ timeout: 30_000 });
  await expect.poll(async () => (await calls(page)).some((c) => c.startsWith("payload_send"))).toBe(true);
  await expect(main.getByRole("button", { name: "Installing…" })).toBeDisabled();
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Volumes", exact: true }).click();
  await expect(page).toHaveURL(/\/volumes/);
  await expect(page.getByRole("heading", { name: "Volumes", exact: true }).filter({ visible: true })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/first-run/);
  await expect(main.getByText("Stopped", { exact: true })).toBeVisible();
  await expect(start).toBeEnabled();
  await expect(main.getByText(/sending to/)).toHaveCount(0);
});

test("a picture left open is closed on the way back, not shown broken", async ({ page }) => {
  await desktopApp(page);
  await open(page, "/screenshots", () => undefined);
  const picture = page.locator("img[src='/tmp/ss-preview-1/shot.png']").last();
  await page.getByRole("main").getByRole("button", { name: "Preview", exact: true }).first().click({ timeout: 30_000 });
  await expect(picture).toBeAttached();
  await expect(page.getByRole("dialog")).toBeVisible();
  // Past the open picture, as a shortcut goes: through the address.
  await page.evaluate(() => {
    window.history.pushState({ idx: 1, key: "x" }, "", "/volumes");
    window.dispatchEvent(new PopStateEvent("popstate", { state: { idx: 1, key: "x" } }));
  });
  await expect(page.getByRole("heading", { name: "Volumes", exact: true })).toBeVisible();
  await expect.poll(() => calls(page)).toContain("save_archive_cleanup_temp /tmp/ss-preview-1");
  await page.goBack();
  await expect(page.getByRole("main").getByRole("button", { name: "Preview", exact: true }).first()).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("Extract keeps the folder name typed when another PS5 came to the front", async ({ page }) => {
  await open(page, "/files", (path) => {
    if (path === "/api/ps5/list-dir")
      return { body: { path: "/data", entries: [{ name: "game.zip", kind: "file", size: 100, mtime: 1 }], truncated: false, total_scanned: 1, returned: 1 } };
    if (path === "/api/ps5/volumes")
      return { body: { volumes: [{ path: "/data", fs_type: "ufs", total_bytes: 8e11, free_bytes: 4e11, writable: true }] } };
  });
  await page.getByRole("main").getByRole("button", { name: /^Extract/ }).first().click({ timeout: 30_000 });
  const dialog = page.getByRole("dialog").filter({ hasText: "game.zip" });
  const name = dialog.locator("input[type='text'], input:not([type])").first();
  await expect(name).toHaveValue("game");
  await name.fill("my game");
  // The dialog covers the tabs: the switch comes as it does from a shortcut.
  await tab(page, B).dispatchEvent("click");
  await expect(tab(page, B)).toHaveAttribute("aria-current", "true");
  await expect(dialog.filter({ visible: true })).toHaveCount(0);
  await tab(page, A).click();
  await expect(name).toHaveValue("my game");
});
