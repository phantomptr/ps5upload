import { expect, test, type Page, type Route } from "@playwright/test";

// Getting a PS5 to work, against a mocked engine: what Home and the console's card say for each
// state, a scan that finds a PS5 with nothing of ours on it, and one that moved to a new address.

const HOST = "192.168.1.100";
const NEW = "192.168.1.177";
const PROFILE = { id: "p1", name: "Living room", host: HOST, last_seen_at: 1_760_000_000, wake_credential: "12345" };

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

const found = (ip: string, more: object) => ({
  ip,
  hostname: null,
  all_ips: [ip],
  services: [],
  loader_port_open: false,
  payload_port_open: false,
  confidence: 100,
  likely_ps5: true,
  ...more,
});

async function setUp(
  page: Page,
  opts: { saved?: boolean; status?: (addr: string) => { body: unknown; code: number }; candidates?: object[]; same?: string; to: string },
  asked: Record<string, unknown[]> = {},
) {
  await page.addInitScript(
    ([p, saved]) => {
      if (!saved || localStorage.getItem("ps5upload.roster.v1")) return;
      localStorage.setItem("ps5upload.host", (p as { host: string }).host);
      localStorage.setItem("ps5upload.roster.v1", JSON.stringify({ active_id: (p as { id: string }).id, profiles: [p] }));
    },
    [PROFILE, opts.saved !== false] as const,
  );
  await page.route(
    (u) => u.pathname.startsWith("/api/"),
    async (route) => {
      const u = new URL(route.request().url());
      const body = () => route.request().postDataJSON() as unknown;
      if (u.pathname === "/api/ps5/status") {
        const r = opts.status?.(u.searchParams.get("addr") ?? "") ?? { body: { error: "x", reason: "ava1_unreachable", power: "unreachable" }, code: 502 };
        return json(route, r.body, r.code);
      }
      if (u.pathname === "/api/ps5/port-check") return json(route, { open: u.searchParams.get("port") === "9021", error: null });
      if (u.pathname === "/api/discover") {
        (asked.discover ??= []).push(body());
        return json(route, { ok: true, scanned_ms: 1, browsed_services: [], candidates: opts.candidates ?? [] });
      }
      if (u.pathname === "/api/ava1/same-console") {
        (asked.same ??= []).push(body());
        return json(route, { ok: true, result: opts.same ?? "unknown" });
      }
      if (u.pathname === "/api/payload/send") (asked.send ??= []).push(u.search);
      return json(route, {});
    },
  );
  await page.goto(opts.to, { waitUntil: "domcontentloaded" });
}

const main = (page: Page) => page.locator("[data-scroll-root]:visible");
const roster = (page: Page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem("ps5upload.roster.v1") ?? "{}") as { profiles: { host: string; name: string; wake_credential?: string }[] });

test("a new person: the scan asks the PS5s themselves, and lists one that runs nothing of ours", async ({ page }) => {
  const asked: Record<string, unknown[]> = {};
  await setUp(page, { saved: false, to: "/connection", candidates: [found("192.168.1.30", { hostname: "PS5-123", power: "awake", host_id: "AA" })] }, asked);
  const sheet = page.getByRole("dialog", { name: "Add a PS5" });
  const row = sheet.getByTestId("consoles-found-row");
  await expect(row).toContainText("PS5-123", { timeout: 30_000 });
  await expect(row).toContainText("On. Its helper isn't running yet");
  expect(asked.discover?.[0]).toEqual({ ask_consoles: true });
  await row.getByTestId("consoles-found-add").click();
  await expect.poll(async () => (await roster(page)).profiles?.map((p) => p.host)).toEqual(["192.168.1.30"]);
});

test("a saved PS5 that moved: Look for it finds it with no helper running, and Switch keeps its entry", async ({ page }) => {
  const asked: Record<string, unknown[]> = {};
  await setUp(page, { to: "/files", same: "same", candidates: [found(NEW, { power: "awake", host_id: "AA" })] }, asked);
  await expect(main(page).getByRole("heading", { name: "Your PS5 isn't answering" })).toBeVisible({ timeout: 60_000 });
  await expect(main(page).getByTestId("console-next-wake")).toBeVisible();
  // Nothing is broadcast until someone presses.
  expect(asked.discover ?? []).toHaveLength(0);
  await main(page).getByTestId("look-for-console").click();
  await page.getByRole("button", { name: `Switch to ${NEW}` }).click();
  expect(asked.same).toEqual([{ old: HOST, new: NEW, host_id: "AA" }]);
  const now = await roster(page);
  expect(now.profiles).toHaveLength(1);
  expect(now.profiles[0]).toMatchObject({ host: NEW, name: "Living room", wake_credential: "12345" });
  expect(asked.send ?? []).toHaveLength(0);
});

test("Add a PS5 with one saved PS5 away and no proof: it asks, and a move keeps one entry", async ({ page }) => {
  await setUp(page, { to: "/connection", candidates: [found(NEW, { hostname: "PS5-123", power: "awake" })] });
  await expect(main(page).getByTestId("console-card-status")).toHaveText("Not answering", { timeout: 60_000 });
  await main(page).getByTestId("consoles-add-open").click();
  await page.getByRole("dialog", { name: "Add a PS5" }).getByTestId("consoles-found-add").click();
  await expect(page.getByRole("dialog", { name: "Is this a different PS5?" })).toBeVisible();
  await page.getByTestId("address-choice-move").click();
  await expect.poll(async () => (await roster(page)).profiles.map((p) => [p.host, p.name])).toEqual([[NEW, "Living room"]]);
});

for (const [name, status, heading, badge, button] of [
  ["in rest mode", { error: "x", reason: "console_rest_mode", power: "rest" }, "Your PS5 is in rest mode", "In rest mode", "console-next-wake"],
  ["no loader", { error: "x", reason: "helper_not_ava1", power: "awake", loader: "down" }, "This device can't reach a loader on the PS5", "Helper not running", "send-helper"],
  ["not paired", { error: "not_paired: x", reason: "not_paired" }, "This PS5 hasn't let this device in yet", "Needs pairing", "console-next-pair"],
] as const) {
  test(`Home for a PS5 ${name}: its own state and one button, and nothing is sent`, async ({ page }) => {
    const asked: Record<string, unknown[]> = {};
    await setUp(page, { to: "/home", status: () => ({ body: status, code: 502 }) }, asked);
    await expect(main(page).getByRole("heading", { name: heading })).toBeVisible({ timeout: 60_000 });
    await expect(main(page).getByTestId("home-connection-badge")).toHaveText(badge);
    await expect(main(page).getByTestId(button).first()).toBeVisible();
    await expect(main(page).getByText("get started")).toHaveCount(0);
    expect(asked.send ?? []).toHaveLength(0);
  });
}

test("the setup wizard checks the known address by itself and downloads kstuff in place", async ({ page }) => {
  // A desktop screen: a stand-in for the Tauri runtime.
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    let id = 0;
    const calls: string[] = ((w as { __calls?: string[] }).__calls = []);
    w.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string) => {
        calls.push(cmd);
        if (cmd === "payload_check") return { reachable: false, engine: true, error: "x", reason: "helper_not_ava1", power: "awake", loader: "up" };
        if (cmd === "payloads_local_inventory")
          return (w as { __downloaded?: boolean }).__downloaded
            ? [{ payload_id: "kstuff-echostretch", version: "v1.7", path: "/lib/kstuff.elf", size: 1, mtime: 1 }]
            : [];
        if (cmd === "engine_url_get") return window.location.origin;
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
  const downloads: string[] = [];
  await setUp(page, { to: "/home" });
  await page.route(
    (u) => /\/api\/payloads\/[^/]+\/download/.test(u.pathname),
    async (route) => {
      downloads.push(new URL(route.request().url()).pathname);
      await page.evaluate(() => ((window as unknown as { __downloaded: boolean }).__downloaded = true));
      return json(route, { version: "v1.7", path: "/lib/kstuff.elf", file_name: "kstuff.elf", sha256: "", checksum: "none", replaced: "" });
    },
  );
  await page.goto("/first-run", { waitUntil: "domcontentloaded" });
  const send = main(page).getByRole("button", { name: /^Send \(kstuff/ });
  // No press on Check: the second step is there.
  await expect(send).toBeDisabled({ timeout: 30_000 });
  await main(page).getByTestId("first-run-download-kstuff-echostretch").click();
  await expect(main(page).getByText("the copy in the app (v1.7)")).toBeVisible();
  await expect(send).toBeEnabled();
  expect(downloads).toEqual(["/api/payloads/kstuff-echostretch/download"]);
  // Nothing went to the PS5: that is the Send button's.
  expect(await page.evaluate(() => (window as unknown as { __calls: string[] }).__calls.filter((c) => c === "payload_send"))).toEqual([]);
});

test("a PS5 that wakes without its helper, with the default settings: one notice, and nothing is sent", async ({ page }) => {
  // The desktop app: the build whose reconnect loop could send.
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown> & { __phase: string; __calls: string[] };
    let id = 0;
    w.__phase = "up";
    w.__calls = [];
    const down = { reachable: false, engine: true, error: "x" };
    const says: Record<string, unknown> = {
      up: { ok: true, reachable: true, engine: true, status: { version: "14.0.0", ucred_elevated: true, instance_id: 1 } },
      rest: { ...down, reason: "console_rest_mode", power: "rest" },
      awake: { ...down, reason: "helper_not_ava1", power: "awake", loader: "up" },
    };
    w.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string) => {
        w.__calls.push(cmd);
        if (cmd === "payload_check") return says[w.__phase];
        if (cmd === "engine_url_get") return window.location.origin;
        return null;
      },
      transformCallback: () => ++id,
      unregisterCallback: () => {},
      convertFileSrc: (f: string) => f,
      metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
      plugins: {},
    };
    w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  });
  const asked: Record<string, unknown[]> = {};
  await setUp(page, { to: "/home" }, asked);
  const phase = (p: string) => page.evaluate((x) => void ((window as unknown as { __phase: string }).__phase = x), p);
  await expect(main(page).getByTestId("home-connection-badge")).toHaveText("Connected", { timeout: 60_000 });
  await phase("rest");
  await expect(main(page).getByTestId("home-connection-badge")).toHaveText("In rest mode", { timeout: 60_000 });
  await phase("awake");
  const notice = page.getByText("The PS5 is back on, but its helper isn't running");
  await expect(notice).toBeVisible({ timeout: 60_000 });
  await expect(main(page).getByRole("heading", { name: "Helper isn't running on the PS5" })).toBeVisible();
  // Past the notice's own time and two rounds of the reconnect loop: not said again, nothing sent.
  await expect(notice).toHaveCount(0, { timeout: 30_000 });
  await page.waitForTimeout(16_000);
  await expect(notice).toHaveCount(0);
  const calls = await page.evaluate(() => (window as unknown as { __calls: string[] }).__calls);
  expect(calls.filter((c) => c === "payload_send" || c === "bundled_payload_path")).toEqual([]);
  expect(asked.send ?? []).toHaveLength(0);
});
