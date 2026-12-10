import { expect, test, type Page } from "@playwright/test";

// A screen that is shown again (after another screen, or another console) runs its effects
// again. What was picked or typed there must survive that, and what it was handed must not be
// done a second time: not on the same console, and not on the one selected since.

const A = { id: "console-a", name: "Living room", host: "192.168.1.100" };
const B = { id: "console-b", name: "Office", host: "192.168.1.101" };
const UP = {
  command_count: 1,
  instance_id: 1,
  prior_instance: "clean",
  ps5_kernel: "r229358/releases/13.60",
  ucred_elevated: true,
  version: "13.1.25",
};

const NANODNS = {
  id: "nanodns",
  display_name: "nanoDNS",
  role: "",
  description: "",
  repo_owner: "o",
  repo_name: "nanodns",
  on_console_marker_path: "/data/nanodns/nanodns.ini",
  process_name_hint: "nanodns",
  ports: [],
  autoload_priority: 0,
  autoload_delay_ms: 0,
  homepage: "",
};

type Answer = (path: string, body: unknown, url: URL) => unknown;

async function mock(page: Page, answer: Answer, consoles = [A]) {
  await page.addInitScript(
    ([list]) => {
      if (window.localStorage.getItem("ps5upload.roster.v1")) return;
      window.localStorage.setItem("ps5upload.host", list[0].host);
      window.localStorage.setItem(
        "ps5upload.roster.v1",
        JSON.stringify({ profiles: list, active_id: list[0].id }),
      );
    },
    [consoles],
  );
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      let body: unknown = null;
      try {
        body = req.postDataJSON();
      } catch {
        // not JSON
      }
      const b =
        answer(url.pathname, body, url) ??
        (url.pathname === "/api/version"
          ? { version: "13.1.25", caps: {} }
          : url.pathname === "/api/ps5/status"
            ? UP
            : {});
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(b) });
    },
  );
}

/** Another screen, and back by the history. */
async function awayAndBack(page: Page) {
  const primary = page.getByRole("navigation", { name: "Primary" });
  await primary.getByRole("link", { name: "Activity & Logs", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Activity & Logs" })).toBeVisible();
  await page.goBack();
}

test("a package dropped for one PS5 is not installed on the next one selected", async ({ page }) => {
  await mock(page, () => undefined, [A, B]);
  await page.goto("/faq", { waitUntil: "domcontentloaded" });
  const tabA = page.locator(`[data-console-id="${A.id}"]:visible`);
  const tabB = page.locator(`[data-console-id="${B.id}"]:visible`);
  await expect(tabA).toHaveAttribute("aria-current", "page", { timeout: 30_000 });
  // As the app does it after a drop's "Install…": the screen, with the file in the router state.
  await page.evaluate(() => {
    const state = { usr: { droppedPath: "/tmp/dropped-game.pkg" }, key: "drop1", idx: 1 };
    window.history.pushState(state, "", "/send");
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  });
  const queued = () =>
    page.evaluate(() =>
      Object.values(window.localStorage)
        .filter((v) => v.includes("dropped-game.pkg"))
        .flatMap((v) => v.match(/192\.168\.1\.10[01]/g) ?? []),
    );
  await expect.poll(queued, { timeout: 30_000 }).toContain(A.host);
  await tabB.click();
  await expect(tabB).toHaveAttribute("aria-current", "page");
  await page.waitForTimeout(1500);
  expect(await queued()).not.toContain(B.host);
});

test("edits to nanoDNS's settings survive a look at another screen", async ({ page }) => {
  await mock(page, (path) => {
    if (path === "/api/payloads") return { payloads: [NANODNS], local: [] };
    if (path === "/api/ps5/process/list") {
      const p = { pid: 96, name: "nanodns.elf", comm: "nanodns.elf", title_id: "", app_id: 0, memory_mib: 1, threads: 1 };
      return { processes: [{ ...p, kind: "payload" }], truncated: false };
    }
    if (path !== "/api/ps5/fs/read-preview") return undefined;
    const base64 = Buffer.from("[general]\nlog=/data/nanodns/nanodns.log\n").toString("base64");
    return { base64, size: 40, truncated: false };
  });
  await page.goto("/payloads?tab=ps5&open=nanodns", { waitUntil: "domcontentloaded" });
  const box = page.getByRole("main").locator("textarea:visible").first();
  await expect(box).toHaveValue(/general/, { timeout: 30_000 });
  await box.fill("[general]\nmine=1\n");
  await awayAndBack(page);
  await expect(box).toBeVisible();
  await page.waitForTimeout(800);
  await expect(box).toHaveValue("[general]\nmine=1\n");
});

test("the rows picked in Files are still picked after a look at another screen", async ({ page }) => {
  const entry = (name: string) => ({ name, kind: "file", size: 10, mtime: 1 });
  await mock(page, (path) =>
    path === "/api/ps5/list-dir" ? { entries: [entry("one.bin"), entry("two.bin")], truncated: false } : undefined,
  );
  await page.goto("/files?path=/data", { waitUntil: "domcontentloaded" });
  const row = page.locator('[data-fs-name="one.bin"]:visible');
  await expect(row).toBeVisible({ timeout: 30_000 });
  const tick = row.getByRole("checkbox");
  await tick.check();
  await awayAndBack(page);
  await expect(row).toBeVisible();
  await expect(tick).toBeChecked();
});

test("a server being added for the PS5 is still being filled in after a look at another screen", async ({ page }) => {
  await mock(page, (path) =>
    path === "/api/ps5/console-shares" ? { shares: [], protocols: ["smb"] } : undefined,
  );
  await page.goto("/shared-folders", { waitUntil: "domcontentloaded" });
  const main = page.getByRole("main");
  await main.getByRole("button", { name: "Add a server to the PS5" }).click({ timeout: 30_000 });
  await main.getByLabel("Server address").fill("nas.local");
  await awayAndBack(page);
  await expect(main.getByLabel("Server address")).toHaveValue("nas.local");
});

test("the user picked for a PS4's saves stays picked after a look at another screen", async ({ page }) => {
  const alice = { uid: 268435456, uid_hex: "0x10000000", username: "Alice" };
  const bob = { uid: 268435457, uid_hex: "0x10000001", username: "Bob" };
  await mock(page, (path, body) => {
    if (path === "/api/save-backup")
      return {
        settings: { enabled: false, dir: "/backups", keep: 5, hosts: [] },
        status: { running: false, last_at: 0, backed_up: 0, failed: 0, last_error: null },
      };
    if (path === "/api/remote/connections")
      return { id: "c1", name: "PS4", protocol: "ftp", host: "192.168.1.50", port: 2121, share: "", user: "", start_path: "/", host_key: null, has_secret: false, connections: [] };
    if (path === "/api/remote/list") {
      const p = (body as { path: string }).path;
      const dir = (name: string) => ({ name, is_dir: true, size: 0, mtime: null });
      const file = (name: string, size: number) => ({ name, is_dir: false, size, mtime: null });
      const at: Record<string, unknown[]> = {
        "remote://c1/user/home": [dir("1de82450")],
        "remote://c1/user/home/1de82450/savedata": [dir("CUSA00001")],
        "remote://c1/user/home/1de82450/savedata/CUSA00001": [file("sdimg_SAVEDATA00", 1000), file("SAVEDATA00.bin", 96)],
      };
      return { entries: at[p] ?? [], next_cursor: null };
    }
    if (path === "/api/remote/fetch") return { job_id: "j1" };
    if (path.startsWith("/api/jobs/"))
      return { status: "done", dest: "/backups/PS4/CUSA00001", bytes_sent: 1096, total_bytes: 1096 };
    if (path === "/api/profile/info")
      // Alice is the user at the console, so she is picked to begin with.
      return { ok: true, uid: alice.uid, uid_hex: alice.uid_hex, username: "Alice", users: [alice, bob], slots: [] };
    if (path === "/api/ps5/saves/list") return { saves: [] };
    return undefined;
  });
  await page.goto("/saves", { waitUntil: "domcontentloaded" });
  await page.getByTestId("ps4-move-open").click({ timeout: 30_000 });
  await page.getByTestId("ps4-move-host").fill("192.168.1.50");
  await page.getByTestId("ps4-move-connect").click();
  await page.getByTestId("ps4-move-backup").click();
  const user = page.getByTestId("ps4-move-ps5-user");
  await expect(user).toHaveValue(String(alice.uid));
  await user.selectOption(String(bob.uid));
  await awayAndBack(page);
  await expect(user).toBeVisible();
  await page.waitForTimeout(1000);
  await expect(user).toHaveValue(String(bob.uid));
});

test("an image opened in Workshop keeps its changes, and still works, after a look at another screen", async ({ page }) => {
  const file = (name: string) => ({ name, is_dir: false, size: 10, files: 1 });
  await mock(page, (path, body) => {
    if (path === "/api/fpkg/inspect")
      return {
        source: "image /games/Astro.exfat",
        files: 2,
        bytes: 20,
        content_id: "UP9000-PPSA01234_00-ASTROBOT00000000",
        title: "Astro Bot",
        planned_size: 1 << 20,
        output_free: 1 << 40,
        checks: [],
      };
    if (path !== "/api/image/browse") return undefined;
    const dir = (body as { dir?: string }).dir ?? "";
    return {
      filesystem: "exfat",
      compressed: false,
      editable: true,
      dir,
      entries: dir ? [file("inner.bin")] : [{ name: "sub", is_dir: true, size: 10, files: 1 }, file("readme.txt")],
      total_files: 2,
      total_bytes: 20,
      label: "exFAT",
    };
  });
  await page.goto("/workshop?view=inside", { waitUntil: "domcontentloaded" });
  const main = page.getByRole("main");
  const source = main.locator("#fpkg-source");
  await source.fill("/games/Astro.exfat", { timeout: 30_000 });
  await source.blur();
  await main.getByRole("button", { name: "Delete readme.txt" }).click({ timeout: 30_000 });
  await expect(main.getByText("Changes for the edited copy (1)")).toBeVisible();
  await awayAndBack(page);
  await expect(main.getByText("Changes for the edited copy (1)")).toBeVisible();
  await main.getByRole("button", { name: "sub", exact: true }).click();
  await expect(main.getByText("inner.bin")).toBeVisible();
});

test("a copy that was cut off is said once, not at every switch of console", async ({ page }) => {
  await page.addInitScript(
    (host) =>
      window.localStorage.setItem(
        "ps5upload.fsUpload.v1",
        JSON.stringify({
          [host]: { why: "interrupted", srcPaths: ["/tmp/a"], destDir: "/data", steps: [], doneSteps: 0 },
        }),
      ),
    A.host,
  );
  await mock(page, () => undefined, [A, B]);
  await page.goto("/faq", { waitUntil: "domcontentloaded" });
  const tab = (id: string) => page.locator(`[data-console-id="${id}"]:visible`);
  await expect(tab(A.id)).toHaveAttribute("aria-current", "page", { timeout: 30_000 });
  const told = () =>
    page.evaluate(
      () => (window.localStorage.getItem("ps5upload.notifications.v1") ?? "").split("was interrupted").length - 1,
    );
  await expect.poll(told).toBe(1);
  for (const id of [B.id, A.id, B.id]) {
    await tab(id).click();
    await expect(tab(id)).toHaveAttribute("aria-current", "page");
  }
  await page.waitForTimeout(500);
  expect(await told()).toBe(1);
});
