import { expect, test, type Page, type Request } from "@playwright/test";

// Save Data › Restore…: a place that can't be read is said, never "No backups of this save yet".

const HOST = "192.168.1.100";
const T = "PPSA01650";
const ANN = 0x10000000;
const folder = (u: number, t = T) => `/user/home/${u.toString(16)}/savedata_prospero/${t}`;

interface Mock {
  /** Backup folder and share target in the engine's settings. */
  dir?: string;
  target?: string;
  /** The answer to a path, before the defaults; undefined for the default. */
  answer?: (path: string, url: URL, req: Request) => { body: unknown; status?: number } | undefined | Promise<{ body: unknown; status?: number } | undefined>;
}

async function open(page: Page, mock: Mock, ready = "save-row") {
  await page.addInitScript((h) => window.localStorage.setItem("ps5upload.host", h), HOST);
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    async (route) => {
      const url = new URL(route.request().url());
      const json = (b: unknown, status = 200) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(b) });
      const own = await mock.answer?.(url.pathname, url, route.request());
      if (own) return json(own.body, own.status);
      switch (url.pathname) {
        case "/api/version":
          return json({ version: "14.0.0", caps: {} });
        case "/api/ps5/status":
          return json({ ok: true });
        case "/api/profile/info":
          return json({ ok: true, uid: ANN, uid_hex: "10000000", username: "Ann", users: [{ uid: ANN, uid_hex: "10000000", username: "Ann" }], slots: [] });
        case "/api/ps5/saves/list":
          return json({ saves: [{ title_id: T, user_id: ANN, path: folder(ANN), size: 8192, mtime: 1761700000, kind: "ps5" }] });
        case "/api/save-backup":
          return json({
            settings: { enabled: false, dir: mock.dir ?? "/backups", keep: 5, hosts: [], skipped_hosts: [] },
            status: { running: false, last_at: 0, backed_up: 0, failed: 0, last_error: null },
          });
        case "/api/save-backup/server":
          return json({
            settings: { mode: "off", target: mock.target ?? "", every_hours: 24, keep: 5, hosts: [], users: [] },
            status: { running: false, last_at: 0, last_trigger: "", backed_up: 0, verified: 0, failed: 0, last_error: null, last_verified: null, last_check_at: 0 },
            next_at: null,
          });
        case "/api/save-backup/latest":
          return json({ latest: [] });
        case "/api/save-backup/list":
        case "/api/save-backup/server/list":
          return json({ backups: [] });
        case "/api/save-backup/switch":
        case "/api/save-backup/ps2":
          return json({ running: null, saves: [] });
        default:
          return json({});
      }
    },
  );
  await page.goto("/saves", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId(ready)).toBeVisible({ timeout: 30_000 });
}

test("Restore… says the network share isn't answering, not that there is no backup", async ({ page }) => {
  let up = false;
  let hold: () => void = () => {};
  const first = new Promise<void>((r) => (hold = r));
  await open(page, {
    target: "remote://nas/saves",
    answer: async (path) => {
      if (path === "/api/save-backup/latest")
        return { body: { latest: [{ title_id: T, user_id: ANN, stamp: "2026-12-01_101500" }] } };
      if (path !== "/api/save-backup/server/list") return undefined;
      if (up) return { body: { backups: [{ file: `${T}_user10000000_2026-12-01_101500.zip`, title_id: T, user_id: ANN, stamp: "2026-12-01_101500", size: 5_000_000 }] } };
      await first;
      return { body: { error: "connection refused" }, status: 502 };
    },
  });
  await page.getByTestId("save-restore-pick").click();
  const box = page.getByTestId("save-restore-dialog");
  await expect(box.getByText("Looking for backups…")).toBeVisible();
  await expect(box.getByTestId("save-restore-none")).toHaveCount(0);
  hold();
  await expect(box.getByTestId("save-backup-unread")).toContainText("The network share isn't answering");
  await expect(box.getByTestId("save-restore-none")).toHaveCount(0);
  up = true;
  await box.getByRole("button", { name: "Try again" }).click();
  await expect(box.getByText("On the server")).toBeVisible();
  await expect(box.getByTestId("save-backup-unread")).toHaveCount(0);
});

test("Restore… says there is no backup once every place was read", async ({ page }) => {
  await open(page, {});
  await page.getByTestId("save-restore-pick").click();
  await expect(page.getByTestId("save-restore-none")).toContainText("No backups of this save yet");
});

test("the first Back up now offers a folder and makes the backup with the same press", async ({ page }) => {
  let dir = "";
  const calls: string[] = [];
  await open(page, {
    answer: (path, _url, req) => {
      if (path === "/api/save-backup") {
        if (req.method() === "PUT") {
          dir = (req.postDataJSON() as { dir: string }).dir;
          calls.push(`dir ${dir}`);
        }
        return {
          body: {
            settings: { enabled: false, dir, keep: 5, hosts: [], skipped_hosts: [] },
            status: { running: false, last_at: 0, backed_up: 0, failed: 0, last_error: null },
            suggested_dir: "/home/ann/PS5Upload/save-backups",
          },
        };
      }
      if (path === "/api/save-backup/now") {
        calls.push("now");
        return { body: { ok: true, file: "x.zip" } };
      }
      return undefined;
    },
  });
  await page.getByTestId("save-back-up-now").click();
  const ask = page.getByTestId("first-backup-folder");
  await expect(ask.getByTestId("first-backup-folder-path")).toHaveText("/home/ann/PS5Upload/save-backups");
  expect(calls).toEqual([]);
  // Cancel makes nothing.
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(ask).toHaveCount(0);
  expect(calls).toEqual([]);
  await page.getByTestId("save-back-up-now").click();
  await ask.getByRole("button", { name: "Use this folder and back up" }).click();
  await expect.poll(() => calls).toEqual(["dir /home/ann/PS5Upload/save-backups", "now"]);
  // Asked once only.
  await page.getByTestId("save-back-up-now").click();
  await expect.poll(() => calls.length).toBe(3);
});

test("Back up now goes to the network share when that is the only place set", async ({ page }) => {
  let now = 0;
  await open(page, {
    target: "remote://nas/saves",
    answer: (path) => {
      if (path === "/api/save-backup")
        return {
          body: {
            settings: { enabled: false, dir: "", keep: 5, hosts: [], skipped_hosts: [] },
            status: { running: false, last_at: 0, backed_up: 0, failed: 0, last_error: null },
            suggested_dir: "/data/save-backups",
          },
        };
      if (path === "/api/save-backup/now") {
        now += 1;
        return { body: { ok: true, file: "x.zip" } };
      }
      return undefined;
    },
  });
  await page.getByTestId("save-back-up-now").click();
  await expect.poll(() => now).toBe(1);
  await expect(page.getByTestId("first-backup-folder")).toHaveCount(0);
});

test("a reset PS5 lists what is backed up and restores it to a user there", async ({ page }) => {
  const GONE = 0x1abcdef0;
  const T2 = "PPSA09999";
  const file = `${T2}_user1abcdef0_2026-12-01_101500.zip`;
  let restored: unknown = null;
  await open(
    page,
    {
      answer: (path, url, req) => {
        if (path === "/api/ps5/saves/list")
          return {
            body: {
              saves: restored
                ? [{ title_id: T2, user_id: ANN, path: folder(ANN, T2), size: 1, mtime: 1, kind: "ps5" }]
                : [],
            },
          };
        if (path === "/api/save-backup/latest")
          return {
            body: {
              latest: [
                { title_id: T2, user_id: GONE, stamp: "2026-12-01_101500" },
                { title_id: "CUSA00900", user_id: GONE, stamp: "2026-11-01_101500" },
              ],
            },
          };
        if (path === "/api/save-backup/list")
          return {
            body: {
              backups:
                url.searchParams.get("title_id") === T2
                  ? [{ file, title_id: T2, user_id: GONE, stamp: "2026-12-01_101500", size: 5_000_000 }]
                  : [{ file: "x.zip", title_id: "CUSA00900", user_id: GONE, stamp: "2026-11-01_101500", size: 1 }],
            },
          };
        if (path === "/api/save-backup/restore") {
          restored = req.postDataJSON();
          return { body: { ok: true } };
        }
        return undefined;
      },
    },
    "saves-missing",
  );
  const box = page.getByTestId("saves-missing");
  await expect(page.getByText("Browse Library")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Backed up, not on this PS5 \(2\)/ })).toBeVisible();
  // A PS4 save can't be made another user's: said, not offered.
  await box.getByRole("button", { name: /CUSA00900/ }).click();
  await expect(box.getByTestId("missing-backup-refused")).toContainText("PS4 save");
  await expect(box.getByTestId("missing-backup-restore")).toHaveCount(0);

  await box.getByRole("button", { name: /PPSA09999/ }).click();
  await box.getByTestId("missing-backup-restore").click();
  await page.getByTestId("copy-user-picker").getByRole("button", { name: /Ann/ }).click();
  await expect(page.getByTestId("copy-user-confirm")).toContainText("so nothing is replaced");
  expect(restored).toBeNull();
  await page.getByTestId("copy-user-replace").click();
  await expect(page.getByTestId("copy-user-done")).toBeVisible();
  expect(restored).toEqual({ addr: HOST, title_id: T2, file, save_path: folder(ANN, T2), user_id: ANN });
  await page.getByTestId("copy-user-done").getByRole("button", { name: "Close" }).click();
  // It is a save like any other now.
  await expect(page.getByTestId("save-row")).toBeVisible();
  await expect(page.getByRole("button", { name: /Backed up, not on this PS5 \(1\)/ })).toBeVisible();
});
