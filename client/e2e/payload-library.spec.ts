import { expect, test, type Page, type Request } from "@playwright/test";

import { routeEngine, seedConsole } from "./fixtures/engine";

// Payloads › Library against a made-up engine: download a payload, a chosen pre-release, update
// one that is also in Payload Manager, and take one out of it. Nothing reaches GitHub or a
// console. PS5UPLOAD_SHOTS=<dir> also saves screenshots.

const SHOTS = process.env.PS5UPLOAD_SHOTS;

const entry = (id: string, name: string, role: string, file: string) => ({
  id,
  display_name: name,
  role,
  description: `${role}. What it does and how to use it, in a sentence or two.`,
  repo_owner: "someone",
  repo_name: id,
  on_console_marker_path: null,
  process_name_hint: null,
  ports: [],
  autoload_priority: 1,
  autoload_delay_ms: 0,
  homepage: `https://github.com/someone/${id}`,
  file_name: file,
});
const payloads = [
  entry("elfldr", "elfldr", "ELF loader", "elfldr-ps5.elf"),
  entry("kstuff-lite-drakmor", "kstuff-lite (drakmor)", "Kernel patcher", "kstuff.elf"),
  entry("shadowmountplus", "ShadowMount+", "Mounts games", "shadowmountplus.elf"),
  entry("nanodns", "nanoDNS", "DNS server", "nanodns.elf"),
  entry("kstuff-ng", "kstuff-ng", "Kernel patcher", "kstuff.elf"),
  entry("etahen", "etaHEN", "Homebrew enabler", "etahen.bin"),
  entry("nexhen", "nexHEN", "Homebrew enabler", "nexhen.elf"),
  entry("cheatrunner", "CheatRunner", "Cheats", "cheatrunner.elf"),
  entry("payload-manager", "Payload Manager", "Keeps payloads", "pldmgr.elf"),
  entry("ftpsrv", "ftpsrv", "FTP server", "ftpsrv.elf"),
  entry("klogsrv", "klogsrv", "Kernel log", "klogsrv.elf"),
];
const local = (id: string, version: string, file: string) => ({
  payload_id: id,
  version,
  path: `/home/me/payloads/${id}/${file}`,
  size: 130_000,
  mtime: 1_800_000_000,
});
const updateRow = (id: string, installed: string, latest: string, newer: boolean) => ({
  payload_id: id,
  display_name: id,
  is_custom: false,
  installed_version: installed,
  latest_version: latest,
  update_available: newer,
  prerelease: false,
  published_at: "2026-11-08T00:00:00Z",
  html_url: "https://github.com/someone/x",
});

async function open(page: Page) {
  const calls: string[] = [];
  let here = [local("shadowmountplus", "1.7beta11", "shadowmountplus.elf"), { ...local("nanodns", "0.4", "nanodns.elf"), file_name: "nanodns-14xx.elf" }];
  let smp = "1.7beta11";
  let stored = ["shadowmountplus.elf", "mine.elf"];
  let boot = ["local/shadowmountplus"];
  await seedConsole(page);
  await page.addInitScript(() =>
    window.localStorage.setItem(
      "ps5upload.pmStored.v1",
      JSON.stringify({ "192.168.1.100": { "shadowmountplus.elf": { id: "shadowmountplus", tag: "1.7beta11" } } }),
    ),
  );
  await routeEngine(page, async (path, req: Request) => {
    const m = req.method();
    const body = () => JSON.parse(req.postData() ?? "{}") as Record<string, unknown>;
    if (path === "/api/version") return { version: "13.1.24", caps: {} };
    if (path === "/api/ps5/status") return { ok: true };
    if (path === "/api/payloads") return { payloads, local: here };
    if (path === "/api/payloads/sources") return { sources: [] };
    if (path === "/api/payloads/repos") return { sources: [] };
    const state = { checked_at: 1, rate_limited: false, applied: [], available_seq: 0, applied_seq: 0, pm_syncs: {}, rows: [updateRow("shadowmountplus", smp, "1.7beta12", smp !== "1.7beta12"), updateRow("nanodns", "0.4", "0.4", false)] };
    if (path === "/api/payloads/updates") return { state };
    if (path === "/api/payloads/updates/check") return state;
    if (path === "/api/payloads/nanodns/releases")
      return ["0.5-test1", "0.4", "0.3", "0.2", "0.1", "0.0.9"].map((tag, i) => ({
        tag,
        name: tag,
        published_at: `2026-0${8 - i}-04T00:00:00Z`,
        html_url: "https://github.com/x",
        prerelease: i === 0,
        // One release with a build per firmware (#1379); the copy here is the second.
        files: [{ name: "nanodns.elf", size: 129_000 }, ...(tag === "0.4" ? [{ name: "nanodns-14xx.elf", size: 131_000 }] : [])],
      }));
    const dl = /^\/api\/payloads\/([^/]+)\/download$/.exec(path);
    if (dl) {
      calls.push(`${m} ${dl[1]} ${req.postData() ?? ""}`);
      const id = dl[1];
      if (m === "DELETE") {
        here = here.filter((l) => l.payload_id !== id);
        return { removed: true };
      }
      const version = (body().tag as string) ?? (id === "shadowmountplus" ? "1.7beta12" : "v1");
      if (id === "shadowmountplus") smp = version;
      const l = local(id, version, `${id}.elf`);
      here = [...here.filter((x) => x.payload_id !== id), l];
      return { ...l, file_name: `${id}.elf`, sha256: "0".repeat(64), checksum: "none", replaced: "" };
    }
    if (path === "/api/ps5/pldmgr")
      return {
        present: true,
        version: "0.6.6",
        payloads: stored.map((f) => ({ path: `/data/pldmgr/payloads/local/${f}/${f}`, slot: `local/${f.replace(".elf", "")}`, filename: f, folder: f, name: "", version: "", source: "", install_source: "" })),
        autoload: { enabled: true, delay_s: 0, list: boot },
      };
    if (path === "/api/ps5/pldmgr/store") {
      calls.push(`store ${body().filename} ${body().confirmed}`);
      stored = [...new Set([...stored, body().filename as string])];
      return { ok: true, folder: "x" };
    }
    if (path === "/api/ps5/pldmgr/delete") {
      calls.push(`delete ${body().filename}`);
      stored = stored.filter((f) => f !== body().filename);
      return { ok: true };
    }
    if (path === "/api/ps5/pldmgr/autoload") {
      boot = body().list as string[];
      calls.push(`boot ${boot.join(",")}`);
      return { ok: true, autoload: { enabled: true, delay_s: 0, list: boot } };
    }
    return undefined;
  });
  await page.goto("/payloads?tab=catalog", { waitUntil: "domcontentloaded" });
  await expect(row(page, "nanodns")).toBeVisible({ timeout: 60_000 });
  return calls;
}
const root = (page: Page) => page.locator("[data-scroll-root]:visible");
const row = (page: Page, id: string) => root(page).getByTestId(`payload-row-${id}`);

for (const [name, size] of [["desktop", { width: 1280, height: 900 }], ["phone", { width: 390, height: 844 }]] as const) {
  test.describe(name, () => {
    test.use({ viewport: size });

    test("downloads, updates and keeps payloads", async ({ page }) => {
      const calls = await open(page);
      await expect(root(page).getByRole("tab")).toHaveText([/Library/, /On the PS5/, /Send payload/]);
      await expect(row(page, "shadowmountplus").getByText("In Payload Manager, loads at boot")).toBeVisible();
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/library-${name}.png`, fullPage: false });
      const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(sideways).toBeLessThanOrEqual(0);

      // A first download, then it can be sent.
      await expect(row(page, "ftpsrv").getByRole("button", { name: "Send", exact: true })).toHaveCount(0);
      await row(page, "ftpsrv").getByRole("button", { name: "Download" }).click();
      await expect(row(page, "ftpsrv").getByRole("button", { name: "Send", exact: true })).toBeVisible();

      // An update also goes to the copy Payload Manager keeps.
      await row(page, "shadowmountplus").getByRole("button", { name: "Update to 1.7beta12" }).click();
      await expect(row(page, "shadowmountplus").getByText("1.7beta12", { exact: true }).first()).toBeVisible();
      await expect.poll(() => calls).toContain("store shadowmountplus.elf true");

      // Every version, the pre-release too.
      await row(page, "nanodns").getByRole("button", { name: /nanoDNS/ }).first().click();
      const versions = root(page).getByTestId("payload-versions-nanodns");
      await expect(versions.getByText("Pre-release")).toHaveCount(1);
      await expect(versions.getByText("On this computer")).toHaveCount(1);
      await expect(versions.getByText("· nanodns-14xx.elf")).toBeVisible();
      await expect(versions.getByRole("button", { name: "nanodns.elf", exact: true })).toBeVisible();
      await expect(versions.getByRole("button", { name: "nanodns-14xx.elf" })).toHaveCount(0);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/versions-${name}.png` });
      await versions.getByRole("button", { name: "Show all 6" }).click();
      await versions.getByRole("button", { name: "Download" }).first().click();
      await expect.poll(() => calls).toContain('POST nanodns {"tag":"0.5-test1","file":"nanodns.elf"}');

      // Into Payload Manager, and out again.
      await row(page, "nanodns").getByRole("button", { name: "Add to Payload Manager" }).click();
      await expect(row(page, "nanodns").getByText("In Payload Manager", { exact: true })).toBeVisible();
      await row(page, "nanodns").getByRole("button", { name: /More for/ }).click();
      await page.getByRole("menuitem", { name: "Remove from Payload Manager" }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
      await expect.poll(() => calls).toContain("delete nanodns.elf");
      await expect(row(page, "nanodns").getByText("In Payload Manager", { exact: true })).toHaveCount(0);

    });
  });
}
