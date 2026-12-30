import { mkdirSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

// Shared Folders: every place is added the same way ("Where are your games?"), with one button.

const base = { share: "", user: "", start_path: "", host_key: null, has_secret: true };
const saved = [
  { ...base, id: "nas", name: "Living room NAS", protocol: "smb", host: "10.0.0.5", port: 445, share: "games" },
  { ...base, id: "list", name: "Cloud list", protocol: "webdav", host: "10.0.0.6", port: 5244, start_path: "/dav" },
  { ...base, id: "gd", name: "Google Drive", protocol: "gdrive", host: "", port: 443, cloud: { sign_in: "again", account: "ann@example.com" } },
];
const services = [
  { id: "gdrive", name: "Google Drive", available: true, key: "id_and_secret", sign_in: "browser", app_folder: false },
  { id: "onedrive", name: "OneDrive", available: true, key: "id", sign_in: "code", app_folder: false },
  { id: "baidu", name: "Baidu", available: true, key: "id_and_secret", sign_in: "qr", app_folder: true },
  { id: "dropbox", name: "Dropbox", available: false, key: "none", sign_in: "paste", app_folder: false },
];

async function open(
  page: Page,
  o: { lang?: string; connections?: unknown[]; test?: (body: { id?: string }) => unknown } = {},
) {
  const calls: string[] = [];
  const tested: string[] = [];
  let polls = 0;
  await page.addInitScript((lang) => {
    window.localStorage.setItem("ps5upload.host", "192.168.1.100");
    if (lang) window.localStorage.setItem("ps5upload.lang", lang);
  }, o.lang);
  await routeEngine(page, async (path, req) => {
    const method = req.method();
    if (path.startsWith("/api/remote")) calls.push(`${method} ${path}`);
    if (path === "/api/version") return { version: "14.0.21", caps: {} };
    if (path === "/api/remote/cloud") return { services };
    if (path === "/api/remote/connections" && method === "GET") return { connections: o.connections ?? saved };
    if (path === "/api/remote/connections") return { ...saved[0], id: "new", ...req.postDataJSON().connection };
    if (path === "/api/remote/test") return (await o.test?.(req.postDataJSON())) ?? { ok: true };
    if (/^\/api\/remote\/connections\/[^/]+$/.test(path) && method === "PUT") {
      const id = path.split("/").at(-1)!;
      const all = (o.connections ?? saved) as { id: string }[];
      return { ...all.find((c) => c.id === id), ...req.postDataJSON().connection, id };
    }
    if (/\/test$/.test(path)) {
      tested.push(path.split("/").at(-2)!);
      return { ok: true };
    }
    if (/\/sign-in$/.test(path) && method === "DELETE") return {};
    if (/\/sign-in$/.test(path)) {
      if (method === "GET" && ++polls > 1) return { status: "done", account: "ann@example.com" };
      return { status: "waiting", kind: "code", url: "https://example.com/device", user_code: "ABCD-EFGH", qr: "https://example.com/device?c=ABCD", paste: false, expires_in: 600 };
    }
    if (path === "/api/remote/list") return { entries: [{ name: "Games", is_dir: true, size: 0, mtime: null }], next_cursor: null };
    return {};
  });
  await page.goto("/shared-folders", { waitUntil: "domcontentloaded" });
  await expect(page.locator("#servers-heading")).toBeVisible({ timeout: 30_000 });
  return { calls, tested };
}

const shots = process.env.SHOTS;
async function shot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${shots}/${name}.png` });
}

test("a NAS: pick the place, two fields, Connect tests, saves and opens it", async ({ page }) => {
  const { calls } = await open(page);
  await shot(page, "1-list");
  await page.getByRole("button", { name: "Add a place" }).first().click();
  await expect(page.getByTestId("place-picker")).toBeVisible();
  await expect(page.getByTestId("place-dropbox")).toHaveCount(0);
  await shot(page, "2-places");
  await page.getByTestId("place-nas").click();
  await shot(page, "3-nas");
  await page.getByLabel("Server address").fill("\\\\10.0.0.9\\Media\\PS5");
  await page.getByLabel("Server address").blur();
  await expect(page.getByLabel("Share", { exact: true })).toHaveValue("Media");
  await page.getByTestId("conn-connect").click();
  await expect(page.getByRole("dialog").getByText("Games", { exact: true })).toBeVisible();
  expect(calls.filter((c) => c.startsWith("POST /api/remote/test") || c === "POST /api/remote/connections")).toEqual([
    "POST /api/remote/test",
    "POST /api/remote/connections",
  ]);
});

test("a try that failed says why, saves nothing by itself, and can be saved anyway", async ({ page }) => {
  const { calls } = await open(page, {
    test: () => ({ ok: false, error: "connect ECONNREFUSED", code: "not_reachable" }),
  });
  await page.getByRole("button", { name: "Add a place" }).first().click();
  await page.getByTestId("place-sftp").click();
  await page.getByLabel("Server address").fill("10.0.0.9");
  await page.getByTestId("conn-connect").click();
  await expect(page.getByRole("alert")).toContainText("No answer from there");
  await shot(page, "4-failed");
  expect(calls).not.toContain("POST /api/remote/connections");
  await page.getByRole("button", { name: "Save anyway" }).click();
  await expect.poll(() => calls.includes("POST /api/remote/connections")).toBe(true);
});

test("an SFTP server's key is accepted once: the connection is saved, tried and opened", async ({ page }) => {
  let accepted = false;
  const { calls, tested } = await open(page, {
    // Until its key is accepted, a try of the form ends at the key.
    test: () => (accepted ? { ok: true } : { ok: false, error: "Sign-in failed: unknown host key", host_key: "SHA256:abc" }),
  });
  page.on("request", (r) => {
    if (r.url().endsWith("/host-key")) accepted = true;
  });
  await page.getByRole("button", { name: "Add a place" }).first().click();
  await page.getByTestId("place-sftp").click();
  await page.getByLabel("Server address").fill("10.0.0.9");
  await page.getByTestId("conn-connect").click();
  await expect(page.getByText("SHA256:abc")).toBeVisible();
  await page.getByRole("button", { name: "Accept" }).click();
  // Saved with what was typed, the key kept on it, tried as saved, and its folders shown.
  await expect(page.getByRole("dialog").getByText("Games", { exact: true })).toBeVisible();
  const wrote = calls.filter((c) => !c.startsWith("GET") && !c.endsWith("/list"));
  const tried = wrote.lastIndexOf("POST /api/remote/test");
  expect(wrote.slice(tried, tried + 4)).toEqual([
    "POST /api/remote/test",
    "POST /api/remote/connections",
    "POST /api/remote/connections/new/host-key",
    "POST /api/remote/connections/new/test",
  ]);
  expect(tested.at(-1)).toBe("new");
  await expect(page.getByTestId("conn-connect")).toHaveCount(0);
});

test("editing a server whose key is asked for again keeps the edit", async ({ page }) => {
  const sftp = { ...base, id: "box", name: "Box", protocol: "sftp", host: "10.0.0.7", port: 22, host_key: "SHA256:old" };
  const { calls } = await open(page, {
    connections: [sftp],
    test: () => ({ ok: false, error: "Sign-in failed: unknown host key", host_key: "SHA256:new" }),
  });
  await page.getByRole("button", { name: "More actions" }).first().click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await page.getByLabel("Server address").fill("10.0.0.8");
  await page.getByTestId("conn-connect").click();
  await page.getByRole("button", { name: "Accept" }).click();
  await expect(page.getByTestId("conn-connect")).toHaveCount(0);
  // The new address is saved before its key is kept on it.
  const wrote = calls.filter((c) => !c.startsWith("GET"));
  const tried = wrote.lastIndexOf("POST /api/remote/test");
  expect(wrote.slice(tried, tried + 4)).toEqual([
    "POST /api/remote/test",
    "PUT /api/remote/connections/box",
    "POST /api/remote/connections/box/host-key",
    "POST /api/remote/connections/box/test",
  ]);
});

test("Cancel while a server is being tried keeps nothing", async ({ page }) => {
  let answer: (v: unknown) => void = () => {};
  const { calls } = await open(page, { test: () => new Promise((r) => (answer = r)) });
  await page.getByRole("button", { name: "Add a place" }).first().click();
  await page.getByTestId("place-nas").click();
  await page.getByLabel("Server address").fill("10.0.0.9");
  await page.getByLabel("Share", { exact: true }).fill("games");
  await page.getByTestId("conn-connect").click();
  await expect.poll(() => calls.includes("POST /api/remote/test")).toBe(true);
  await page.getByRole("button", { name: "Cancel" }).click();
  // The NAS answers at last: nobody is waiting for it any more.
  answer({ ok: true });
  await page.waitForTimeout(500);
  expect(calls).not.toContain("POST /api/remote/connections");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // And the next form is not held up by the old one.
  await page.getByRole("button", { name: "Add a place" }).first().click();
  await page.getByTestId("place-nas").click();
  await page.getByLabel("Server address").fill("10.0.0.9");
  await page.getByLabel("Share", { exact: true }).fill("games");
  await expect(page.getByTestId("conn-connect")).toBeEnabled();
});

test("a cloud drive that is signed out says so, and signs in again on the service's page", async ({ page }) => {
  const { tested } = await open(page);
  await expect(page.getByText("Signed out")).toBeVisible();
  // Known without a check: Baidu allows few requests.
  expect(tested).not.toContain("gd");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByTestId("cloud-sign-in")).toContainText("ABCD-EFGH");
  await shot(page, "5-sign-in");
  await expect(page.getByTestId("cloud-sign-in")).toHaveCount(0, { timeout: 10_000 });
});

test("another client ID for a cloud drive asks for that key's secret", async ({ page }) => {
  const drive = { ...saved[2], user: "id-1", cloud: { sign_in: "ok", account: "ann@example.com" } };
  await open(page, { connections: [drive] });
  const sent: { client_secret?: string; connection: { user: string } }[] = [];
  page.on("request", (r) => r.method() === "PUT" && sent.push(r.postDataJSON()));
  await page.getByRole("button", { name: "More actions" }).first().click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  const secret = page.getByLabel("Client secret");
  // The saved key: its secret stays, and need not be typed again.
  await expect(secret).toHaveAttribute("placeholder", /Saved/);
  await expect(page.getByTestId("conn-connect")).toBeEnabled();
  // Another ID is another key: the secret saved for the first one is not its secret.
  await page.getByLabel("Client ID").fill("id-2");
  await expect(secret).toHaveAttribute("placeholder", "");
  await expect(page.getByTestId("conn-connect")).toBeDisabled();
  await secret.fill("its-own");
  await page.getByTestId("conn-connect").click();
  await expect.poll(() => sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ client_secret: "its-own", connection: { user: "id-2" } });
});

test("a cloud sign-in that cannot start says why in the app's words, or what to check", async ({ page }) => {
  await open(page);
  let refusal: { status: number; body: unknown } = {
    status: 400,
    body: { error: "Google Drive needs your app's client secret first", code: "key_missing" },
  };
  await page.route("**/api/remote/connections/gd/sign-in", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: refusal.status, contentType: "application/json", body: JSON.stringify(refusal.body) })
      : route.fallback(),
  );
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("The key was not accepted");
  // Not reached: "check the address, and that it is turned on" is no help with a cloud drive.
  refusal = {
    status: 502,
    body: { error: "Can't reach Google Drive", code: "not_reachable", hint: "Check this computer's internet connection." },
  };
  await page.getByRole("button", { name: "Sign in again" }).click();
  await expect(page.getByRole("alert")).toContainText("Can't reach Google Drive");
  await expect(page.getByRole("alert")).toContainText("Check this computer's internet connection.");
  await expect(page.getByRole("alert")).not.toContainText("Check the address");
});

test("the folder list of a server can be read again from the server itself", async ({ page }) => {
  const asked: unknown[] = [];
  await open(page);
  page.on("request", (r) => r.url().endsWith("/api/remote/list") && asked.push(r.postDataJSON().refresh ?? false));
  await page.getByRole("button", { name: "Browse", exact: true }).first().click();
  await expect(page.getByRole("dialog").getByText("Games", { exact: true })).toBeVisible();
  await page.getByTestId("picker-refresh").click();
  await expect.poll(() => asked).toEqual([false, true]);
});

for (const [name, width, lang] of [["phone", 320, "de"], ["phone-ar", 390, "ar"]] as const) {
  test(`fits a ${name} screen`, async ({ page }) => {
    await page.setViewportSize({ width, height: 780 });
    await open(page, { lang });
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    expect(await fits()).toBe(true);
    await shot(page, `6-${name}-list`);
    await page.locator("#servers-heading").scrollIntoViewIfNeeded();
    await page.evaluate(() => window.history.pushState({}, "", "/shared-folders"));
    await page.locator("section[aria-labelledby=servers-heading] button").nth(1).click();
    await expect(page.getByTestId("place-picker")).toBeVisible();
    expect(await fits()).toBe(true);
    await page.getByTestId("place-baidu").click();
    expect(await fits()).toBe(true);
    await shot(page, `7-${name}-baidu`);
  });
}
