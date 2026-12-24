import { expect, test, type Page } from "@playwright/test";

// 10.0.0: Play (was Remote Play) sits under Home at the top of the app, Home shows a Play card,
// and Play › Set up is a checklist that ticks each step by itself from what the console says.

const HOST = "192.168.1.100";

interface Console {
  readiness: Record<string, unknown>;
  paired: number;
  enabled: string[];
  /** Hush on the console: null = not there; else whether config.ini says enabled=1. */
  hush: { enabled: boolean } | null;
  /** Every pairing request's body, and an error the helper's automatic pairing fails with. */
  pairBodies: Record<string, unknown>[];
  failAuto: string | null;
  /** The signed-in user's PSN state the helper reads (np-fake-signin's files). */
  np: Record<string, unknown>;
  /** Calls to the payload-source routes, as "METHOD path body". */
  sourceCalls: string[];
}

const SIGNED_IN = {
  ok: true, slot: 1, uid: 0x10000000, backup: false, backup_slot: 0, online_id: "alice_ps",
  dob: "1983-04-12", auth_dat: true, config_dat: true, sub_account: 0, offline_adult: 1, age: 43, login_flag: 1,
};
const NOT_SIGNED_IN = { ...SIGNED_IN, online_id: "", auth_dat: false, config_dat: false, dob: "" };
const NP_SOURCE = {
  id: "custom-0123456789ab",
  name: "np-fake-signin",
  kind: "gitea",
  project_url: "https://git.etawen.dev/earthonion/np-fake-signin",
  owner: "earthonion",
  repo: "np-fake-signin",
  file_name: "np-fake-signin-ps5.elf",
  file_pattern: "np-fake-signin-ps5.elf",
  update_available: false,
};

/** A console part-way set up: the user signed in on an activated account, the offline sign-in
 *  done, Remote Play off, and this app not paired yet. */
async function consoleHalfSetUp(page: Page, opts: { paired?: boolean } = {}): Promise<Console> {
  const c: Console = {
    readiness: {
      fw_magic: 0x13600000,
      has_per_user: 1,
      foreground_uid: 0x10000000,
      account_uid: 0x10000000,
      account_via: "foreground",
      user_slot: 1,
      account_id_b64: "AAAAAAAAAAE=",
      account_id_raw: 1,
      account_type: "np",
      service_enabled: 0,
      user_enabled: 0,
      symbols_ok: 1,
      registry_err: 0,
    },
    paired: 0,
    enabled: [],
    hush: null,
    pairBodies: [],
    failAuto: null,
    np: SIGNED_IN,
    sourceCalls: [],
  };
  await page.addInitScript(
    ([host, paired]) => {
      window.localStorage.setItem("ps5upload.host", host);
      window.localStorage.setItem(
        "ps5upload.roster.v1",
        JSON.stringify({
          active_id: "p1",
          profiles: [
            {
              id: "p1",
              name: "Living room",
              host,
              ...(paired
                ? { wake_regist_key: "00000000000000000000000000000001", wake_rp_key: "00000000000000000000000000000002" }
                : {}),
            },
          ],
        }),
      );
    },
    [HOST, !!opts.paired] as const,
  );
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    async (route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      let body: unknown = {};
      if (path === "/api/version") body = { version: "10.0.0", caps: {} };
      if (path === "/api/ps5/status") body = { ok: true };
      if (path === "/api/ps5/rp/session") body = { host: null };
      if (path === "/api/ps5/remoteplay/readiness") body = c.readiness;
      // Hush's files and its process (elfldr lists it as payload.elf; pid.lock names it).
      if (path === "/api/ps5/list-dir") {
        const dir = new URL(req.url()).searchParams.get("path");
        // While Hush is on its patch is in place: state.txt is there (#651).
        body = {
          entries:
            c.hush && dir === "/data"
              ? [{ name: "hush" }]
              : c.hush?.enabled && dir === "/data/hush"
                ? [{ name: "state.txt" }]
                : [],
        };
      }
      if (path === "/api/ps5/fs/stat") {
        const asked = (route.request().postDataJSON() as { path: string }).path;
        const there = c.hush && (asked === "/data/hush" || (c.hush.enabled && asked === "/data/hush/state.txt"));
        if (!there) {
          await route.fulfill({
            status: 502,
            contentType: "application/json",
            body: JSON.stringify({ error: "payload rejected FS_STAT: fs_stat_failed_errno_2" }),
          });
          return;
        }
        body = { kind: "file", size: 1, mtime: 1, mode: 420, dev: 1 };
      }
      if (path === "/api/ps5/fs/read-preview") {
        const file = (req.postDataJSON() as { path: string }).path;
        const text =
          c.hush && file === "/data/hush/config.ini"
            ? `# hush\nenabled=${c.hush.enabled ? 1 : 0}\nmode=apply\n`
            : c.hush && file === "/data/hush/pid.lock"
              ? "142\n"
              : c.hush?.enabled && file === "/data/hush/state.txt"
                ? "pid=60\n"
                : null;
        if (text === null) {
          await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "not found" }) });
          return;
        }
        body = { size: text.length, base64: Buffer.from(text).toString("base64") };
      }
      if (path === "/api/ps5/process/list")
        body = {
          truncated: false,
          processes: c.hush
            ? [{ pid: 142, name: "payload.elf", comm: "payload.elf", title_id: "", app_id: 0, memory_mib: 1, threads: 1, kind: "payload" }]
            : [],
        };
      if (path === "/api/ps5/remoteplay/enable") {
        const scope = (req.postDataJSON() as { scope: string }).scope;
        c.enabled.push(scope);
        if (scope === "service") c.readiness = { ...c.readiness, service_enabled: 1 };
        else c.readiness = { ...c.readiness, user_enabled: 1 };
        body = c.readiness;
      }
      if (path === "/api/profile/info")
        body = {
          ok: true,
          uid: 0x10000000,
          uid_hex: "0x10000000",
          username: "Alice",
          users: [{ uid: 0x10000000, uid_hex: "0x10000000", username: "Alice" }],
          slots: [{ slot: 1, name: "Alice", type: "np", flags: 4098, id: "0x0000000000000001", activated: true, offline_activated: true }],
        };
      if (path === "/api/profile/np/state") body = c.np;
      // np-fake-signin from its project, as one of the user's own payload sources.
      if (path.startsWith("/api/payloads/repos")) {
        c.sourceCalls.push(`${req.method()} ${path}${new URL(req.url()).search} ${req.postData() ?? ""}`.trim());
        if (path === "/api/payloads/repos" && req.method() === "GET") body = { sources: [] };
        if (path === "/api/payloads/repos" && req.method() === "POST") body = NP_SOURCE;
        if (path.endsWith("/download"))
          body = {
            ...NP_SOURCE,
            latest: { tag: "v1.4", release_name: "v1.4", file_name: NP_SOURCE.file_name, size: 1, published_at: "", prerelease: false, html_url: "" },
            have: {
              tag: "v1.4", file_name: NP_SOURCE.file_name, size: 1, sha256: "0123456789abcdef".repeat(4), published_at: "",
              downloaded_at: 1, checksum: "none", path: "/engine/payloads/custom-0123456789ab/np-fake-signin-ps5.elf",
            },
          };
      }
      if (path === "/api/ps5/power/pair") {
        const sent = req.postDataJSON() as Record<string, unknown>;
        c.pairBodies.push(sent);
        if (c.failAuto && !sent.pin) {
          await route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: c.failAuto }) });
          return;
        }
        c.paired++;
        body = {
          credential: "1234567890",
          regist_key: "00000000000000000000000000000001",
          rp_key: "00000000000000000000000000000002",
          nickname: "PS5-Living",
          mac: "",
          account_id_b64: "AAAAAAAAAAE=",
          account_via: "foreground",
        };
      }
      await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    },
  );
  return c;
}

test("Play sits under Home at the top of the sidebar, not in Console", async ({ page }) => {
  await consoleHalfSetUp(page);
  await page.goto("/home", { waitUntil: "domcontentloaded" });
  const nav = page.getByRole("navigation").first();
  const home = nav.locator('a[href="/home"]').first();
  const play = nav.locator('a[href="/play"]');
  const bug = nav.locator('a[href="/bug-report"]').first();
  await expect(play).toHaveCount(1, { timeout: 30_000 });
  const y = async (l: typeof home) => (await l.boundingBox())!.y;
  expect(await y(home)).toBeLessThan(await y(play));
  expect(await y(play)).toBeLessThan(await y(bug));
  await expect(play).toContainText("Play");
});

test("the checklist ticks steps by itself and does the ones it can", async ({ page }) => {
  const c = await consoleHalfSetUp(page);
  await page.goto("/home", { waitUntil: "domcontentloaded" });

  // Home: not set up yet, so the Play card offers the setup with its progress.
  const card = page.getByTestId("home-play");
  await expect(card).toHaveAttribute("data-state", "setup", { timeout: 30_000 });
  await card.getByTestId("home-play-setup").click();
  await expect(page).toHaveURL(/\/play\/setup$/);

  const step = (k: string) => page.locator(`[data-step="${k}"]`);
  // Read from the console: connected, the user, the account and the offline sign-in are done.
  for (const k of ["connect", "user", "account", "signin"]) {
    await expect(step(k)).toHaveAttribute("data-state", "ok", { timeout: 15_000 });
  }
  // Remote Play is off: the open step, with one button that turns it on, allows it for this user
  // (firmware 10.00 and later) and pairs.
  await expect(step("service")).toHaveAttribute("data-state", "todo");
  await step("service").getByRole("button", { name: "Turn on and pair" }).click();
  await expect(step("service")).toHaveAttribute("data-state", "ok");
  expect(c.enabled).toEqual(["service", "user"]);

  // Rest mode is optional (only for starting Play while the PS5 sleeps): never the step in the way.
  await expect(step("rest")).toHaveAttribute("data-state", "optional");

  // Paired by the same press.
  await expect(step("pair")).toHaveAttribute("data-state", "ok");
  expect(c.paired).toBe(1);
  await expect(step("play")).toHaveAttribute("data-state", "todo");
  await expect(page.getByTestId("play-setup")).toContainText("7 of 8 done");

  // Home now offers Play itself (in-app navigation: a reload would rerun this test's setup).
  await page.getByRole("navigation").first().locator('a[href="/home"]').first().click();
  await expect(page.getByTestId("home-play")).toHaveAttribute("data-state", "ready", { timeout: 30_000 });
  await expect(page.getByTestId("home-play-start")).toBeVisible();
  // No game played yet: no picture on the card, and no stand-in for one.
  await expect(page.getByTestId("home-play-art")).toHaveCount(0);
});

test("an offline user gets an account ID right here, after a yes; nothing to make up", async ({ page }) => {
  const c = await consoleHalfSetUp(page);
  c.readiness = { ...c.readiness, account_uid: 0, account_id_raw: 0, account_type: "" };
  const writes: unknown[] = [];
  await page.route(
    (u) => u.pathname === "/api/profile/info" || u.pathname === "/api/profile/activate",
    async (route) => {
      const activate = new URL(route.request().url()).pathname.endsWith("/activate");
      if (activate) {
        writes.push(route.request().postDataJSON());
        c.readiness = { ...c.readiness, account_uid: 0x10000000, account_id_raw: 1, account_type: "np" };
      }
      const id = writes.length ? "0x000000000000ab12" : "0x0";
      const body = activate
        ? { ok: true, id }
        : {
            ok: true,
            uid: 0x10000000,
            uid_hex: "0x10000000",
            username: "Alice",
            users: [{ uid: 0x10000000, uid_hex: "0x10000000", username: "Alice" }],
            slots: [{ slot: 1, name: "Alice", type: "", flags: 0, id, activated: false, offline_activated: false }],
          };
      await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    },
  );
  await page.goto("/play/setup", { waitUntil: "domcontentloaded" });
  const step = page.locator('[data-step="account"]');
  await expect(step).toHaveAttribute("data-state", "todo", { timeout: 30_000 });
  await step.getByTestId("play-setup-give-id").click();
  const ask = page.getByRole("alertdialog");
  await expect(ask).toContainText("Saves made from now on are tied to this ID");
  await expect(ask).toContainText("region-locked market");
  // No: nothing is written.
  await ask.getByRole("button", { name: "Cancel" }).click();
  expect(writes).toEqual([]);
  await step.getByTestId("play-setup-give-id").click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Give Alice an ID" }).click();
  await expect(step).toHaveAttribute("data-state", "ok");
  expect(writes).toHaveLength(1);
  await expect(page.getByTestId("play-setup")).toContainText("Alice's account ID is 0xab12");
  await expect(page.getByTestId("play-setup-given-copy")).toBeVisible();
});

test("a step ticks by itself when the console changes", async ({ page }) => {
  const c = await consoleHalfSetUp(page);
  // Nobody signed in: no user in front, none with an account ID.
  c.readiness = { ...c.readiness, foreground_uid: -1, account_uid: -1 };
  await page.goto("/play/setup", { waitUntil: "domcontentloaded" });
  const user = page.locator('[data-step="user"]');
  await expect(user).toHaveAttribute("data-state", "todo", { timeout: 30_000 });
  // Someone signs in on the console, with no account ID yet (#864): the next read ticks the
  // step, no button pressed, and the account ID is left to its own step.
  c.readiness = { ...c.readiness, foreground_uid: 0x10000000, account_uid: 0 };
  await expect(user).toHaveAttribute("data-state", "ok", { timeout: 12_000 });
});

test("No payload blocks Remote Play ticks once Hush is off", async ({ page }) => {
  const c = await consoleHalfSetUp(page, { paired: true });
  c.hush = { enabled: true };
  await page.goto("/play/setup", { waitUntil: "domcontentloaded" });
  const step = page.locator('[data-step="blockers"]');
  await expect(step).toHaveAttribute("data-state", "todo", { timeout: 30_000 });
  await expect(step).toContainText("No payload blocks Remote Play");
  // Hush switched off (its card, or by hand): the next read ticks it.
  c.hush = { enabled: false };
  await expect(step).toHaveAttribute("data-state", "ok", { timeout: 12_000 });
});

test("Home's Play card can be hidden, and comes back from Play › Set up", async ({ page }) => {
  await consoleHalfSetUp(page, { paired: true });
  await page.goto("/home", { waitUntil: "domcontentloaded" });
  const card = page.getByTestId("home-play");
  await expect(card).toHaveAttribute("data-state", "ready", { timeout: 30_000 });
  await card.getByTestId("home-play-hide").click();
  await expect(card).toHaveCount(0);
  // The rest of Home is still there.
  await expect(page.getByTestId("home-greeting")).toBeVisible();
  await page.goto("/play/setup", { waitUntil: "domcontentloaded" });
  await page.getByRole("switch", { name: "Show Play on Home" }).click();
  await page.goto("/home", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("home-play")).toBeVisible({ timeout: 30_000 });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true });
  test("the Play card's hide button is wide enough for a finger", async ({ page }) => {
    await consoleHalfSetUp(page, { paired: true });
    await page.goto("/home", { waitUntil: "domcontentloaded" });
    const hide = page.getByTestId("home-play").getByTestId("home-play-hide");
    await expect(hide).toBeVisible({ timeout: 30_000 });
    const box = (await hide.boundingBox())!;
    // It was 28 px wide: the 14 px cross and its padding.
    expect(box.width).toBeGreaterThanOrEqual(40);
    expect(box.height).toBeGreaterThanOrEqual(40);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
  });
});

test("pairing that fails on the console says why and offers the PIN shown on the PS5 (#609)", async ({ page }) => {
  const c = await consoleHalfSetUp(page);
  c.readiness = { ...c.readiness, service_enabled: 1, user_enabled: 1 };
  c.failAuto = "the PS5 could not make a pairing PIN: sceRemoteplayGeneratePinCode failed: 0x80C60011";
  await page.goto("/play/setup", { waitUntil: "domcontentloaded" });
  const step = page.locator('[data-step="pair"]');
  await expect(step).toHaveAttribute("data-state", "todo", { timeout: 30_000 });
  await page.getByTestId("play-setup-pair").click();
  // The console's own reason, and the way round it, opened.
  await expect(step).toContainText("sceRemoteplayGeneratePinCode failed: 0x80C60011");
  await expect(page.getByTestId("play-setup-pair-fallback")).toBeVisible();
  const form = page.getByTestId("pin-pair");
  await expect(form).toContainText("Settings › System › Remote Play › Link Device");
  // The signed-in user's account, read by the helper, is filled in.
  await expect(page.getByTestId("pin-pair-account")).toHaveValue("0x0100000000000000");
  const go = page.getByTestId("pin-pair-go");
  await page.getByTestId("pin-pair-pin").fill("1234 567");
  await expect(go).toBeDisabled();
  await page.getByTestId("pin-pair-pin").fill("1234 5678");
  await expect(page.getByTestId("pin-pair-pin")).toHaveValue("12345678");
  await go.click();
  await expect(step).toHaveAttribute("data-state", "ok");
  expect(c.pairBodies[c.pairBodies.length - 1]).toMatchObject({ host: HOST, pin: "12345678", account_id: "AAAAAAAAAAE=" });
});

test("the PIN shown on the PS5 pairs without the helper", async ({ page }) => {
  await consoleHalfSetUp(page);
  // No helper: the payload's status fails, so nothing above the pair step can be read.
  await page.route(
    (url) => url.pathname === "/api/ps5/status" || url.pathname === "/api/ps5/remoteplay/readiness",
    (route) => route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "no helper" }) }),
  );
  await page.goto("/play/setup", { waitUntil: "domcontentloaded" });
  const step = page.locator('[data-step="pair"]');
  await step.getByRole("button", { name: /Pair this app with the console/ }).click();
  await page.getByTestId("play-setup-pin-pair").click();
  await page.getByTestId("pin-pair-pin").fill("87654321");
  // The base64 spelling of the account id works as typed.
  await page.getByTestId("pin-pair-account").fill("iHdmVUQzIhE=");
  await page.getByTestId("pin-pair-go").click();
  await expect(step).toHaveAttribute("data-state", "ok", { timeout: 15_000 });
});

test("a PS5 without the helper is told Remote Play still works and goes straight to the PIN (#921)", async ({ page }) => {
  await consoleHalfSetUp(page);
  await page.route(
    (url) => url.pathname === "/api/ps5/status" || url.pathname === "/api/ps5/remoteplay/readiness",
    (route) => route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "no helper" }) }),
  );
  await page.goto("/play/setup", { waitUntil: "domcontentloaded" });
  const stock = page.getByTestId("play-setup-stock");
  await expect(stock).toBeVisible({ timeout: 15_000 });
  await expect(stock).toContainText("Enable Remote Play");
  await stock.getByTestId("play-setup-stock-pin").click();
  // The account field says what to type when the app can't read it.
  await expect(page.getByTestId("pin-pair-account-hint")).toBeVisible();
  await page.getByTestId("pin-pair-pin").fill("87654321");
  await page.getByTestId("pin-pair-account").fill("0x1122334455667788");
  await page.getByTestId("pin-pair-go").click();
  await expect(page.locator('[data-step="pair"]')).toHaveAttribute("data-state", "ok", { timeout: 15_000 });
  // Paired: the callout has done its job.
  await expect(stock).toHaveCount(0);
});

test("with the helper answering, the no-helper note stays away", async ({ page }) => {
  await consoleHalfSetUp(page);
  await page.goto("/play/setup", { waitUntil: "domcontentloaded" });
  await expect(page.locator('[data-step="connect"]')).toHaveAttribute("data-state", "ok", { timeout: 15_000 });
  await expect(page.getByTestId("play-setup-stock")).toHaveCount(0);
});

test("Sign in gets np-fake-signin from its project page and shows the version before sending", async ({ page }) => {
  const c = await consoleHalfSetUp(page);
  c.np = NOT_SIGNED_IN;
  await page.goto("/play/setup", { waitUntil: "domcontentloaded" });
  const step = page.locator('[data-step="signin"]');
  await expect(step).toHaveAttribute("data-state", "todo", { timeout: 30_000 });
  // The order np-fake-signin needs, with what the console already shows ticked.
  const list = page.getByTestId("profile-np-checklist");
  await expect(list.locator("li").nth(0)).toHaveAttribute("data-done", "1");
  await expect(list.locator("li").nth(1)).toHaveAttribute("data-done", "1");
  await expect(list).toContainText("a full restart, not rest mode");
  // No file to pick: Sign in fetches the PS5 build.
  await page.getByTestId("profile-np-sign-in").click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Sends np-fake-signin v1.4 (PS5 build, SHA-256 0123456789abcdef", { timeout: 15_000 });
  expect(
    c.sourceCalls.some((x) => x.startsWith("POST /api/payloads/repos ") && x.includes('"file_name":"np-fake-signin-ps5.elf"')),
  ).toBe(true);
  expect(c.sourceCalls.some((x) => x.startsWith("POST /api/payloads/repos/custom-0123456789ab/download"))).toBe(true);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByTestId("profile-np-build")).toContainText("np-fake-signin v1.4");
});

test("after the restart, the sign-in is checked and the likely cause is said (#990)", async ({ page }) => {
  const c = await consoleHalfSetUp(page);
  c.np = NOT_SIGNED_IN;
  c.readiness = { ...c.readiness, boot_time_sec: 5000 };
  await page.addInitScript(() => {
    window.localStorage.setItem(
      "ps5upload.np_signin_runs.v1",
      JSON.stringify({ "192.168.1.100": { uid: 0x10000000, slot: 1, name: "Alice", bootSec: 1000, version: "v1.4", from: "project" } }),
    );
  });
  await page.goto("/play/setup", { waitUntil: "domcontentloaded" });
  const check = page.getByTestId("play-setup-signin-check");
  await expect(check).toBeVisible({ timeout: 30_000 });
  await expect(check.locator('[data-row="restarted"]')).toHaveAttribute("data-ok", "1");
  await expect(check.locator('[data-row="signed_in"]')).toHaveAttribute("data-ok", "0", { timeout: 15_000 });
  await expect(page.getByTestId("play-setup-signin-cause")).toHaveAttribute("data-cause", "not_kept");
  // The PS5 takes it on a later read: the check goes away.
  c.np = SIGNED_IN;
  await expect(check).toHaveCount(0, { timeout: 15_000 });
});

test("after the restart with no helper yet, the check says to run the jailbreak and send the helper", async ({ page }) => {
  await consoleHalfSetUp(page);
  await page.addInitScript(() => {
    window.localStorage.setItem(
      "ps5upload.np_signin_runs.v1",
      JSON.stringify({ "192.168.1.100": { uid: 0x10000000, slot: 1, name: "Alice", bootSec: 1000 } }),
    );
  });
  await page.route(
    (url) => url.pathname === "/api/ps5/status" || url.pathname === "/api/ps5/remoteplay/readiness",
    (route) => route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "no helper" }) }),
  );
  await page.goto("/play/setup", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("play-setup-signin-cause")).toHaveAttribute("data-cause", "helper_away", { timeout: 30_000 });
  await expect(page.getByTestId("play-setup-signin-check")).toContainText("send the helper again");
});

test("a link can open the sign-in step (from a stream refused because Remote Play is off)", async ({ page }) => {
  const c = await consoleHalfSetUp(page);
  c.np = NOT_SIGNED_IN;
  await page.goto("/play/setup?step=signin", { waitUntil: "domcontentloaded" });
  const step = page.locator('[data-step="signin"]');
  await expect(step).toHaveAttribute("data-state", "todo", { timeout: 30_000 });
  // The first reads move the next step around; the linked one stays open.
  await expect(step.locator("button[aria-expanded]").first()).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator('[data-step="connect"] button[aria-expanded]').first()).toHaveAttribute("aria-expanded", "false");
});
