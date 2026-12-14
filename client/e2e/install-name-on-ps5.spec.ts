import { expect, test, type Page } from "@playwright/test";
import { routeEngine } from "./fixtures/engine";

// Name on the PS5 for a package on a drive (#1230): the field is in the install dialog, from the
// drive list on Upload & Install and from Files, and what is asked for names the copy.

const PKG = "/mnt/usb0/Game_dump.pkg";
const NAMES = {
  platform: "ps5",
  content_id: "UP0000-PPSA01234_00-TESTGAME00000000",
  name: "The Very Long Official Name",
  default_language: "en-US",
  entries: [{ key: "en-US", name: "The Very Long Official Name" }],
  other_names: 0,
  refusal: null,
  max_bytes: 127,
  room: { default_name: 40, all_languages: 40, shared: 40, languages: [] },
  writable: true,
};

async function setUp(page: Page, names: unknown = NAMES) {
  await page.addInitScript(() => window.localStorage.setItem("ps5upload.host", "192.168.1.100"));
  const asked: Record<string, unknown>[] = [];
  await routeEngine(page, (path, req) => {
    if (path === "/api/version") return { version: "13.1.37", caps: {} };
    if (path === "/api/ps5/status")
      return { command_count: 1, instance_id: 1, prior_instance: "clean", ps5_kernel: "r229358/releases/13.60", ucred_elevated: true, version: "13.1.37" };
    if (path === "/api/ps5/pkg/scan-external")
      return { packages: [{ path: PKG, drive: "/mnt/usb0", name: "Game_dump.pkg", size: 4096, content_id: "", title_id: "PPSA01234", platform: "ps5" }] };
    if (path === "/api/ps5/pkg/name") {
      asked.push(req.postDataJSON() as Record<string, unknown>);
      return names;
    }
    return {};
  });
  return asked;
}

/** Upload & Install › On the PS5 or USB, and the package's menu › Install with another name…. */
async function openDialog(page: Page) {
  await page.goto("/send", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "On the PS5 or USB" }).click({ timeout: 30_000 });
  const row = page.locator("li").filter({ hasText: "Game_dump.pkg" }).first();
  if (!(await row.isVisible())) {
    const scan = page.getByRole("button", { name: /^(Scan|Rescan)$/ }).first();
    if (await scan.isVisible()) await scan.click();
  }
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.locator("button[aria-haspopup=menu]").click();
  await page.getByTestId("external-pkg-install-name").click();
}

for (const width of [1280, 390]) {
  test(`a package on a drive can be installed with another name (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const asked = await setUp(page);
    await openDialog(page);
    const input = page.getByTestId("install-name-input");
    await expect(input).toHaveValue(NAMES.name);
    await expect(page.getByText("Your file on the drive isn't changed.", { exact: false })).toBeVisible();
    // Too long for this package: said, and Install waits.
    await input.fill("x".repeat(41));
    await expect(page.getByTestId("install-name-go")).toBeDisabled();
    await input.fill("Short");
    if (process.env.NAME_SHOTS) await page.screenshot({ path: `${process.env.NAME_SHOTS}/name-${width}.png` });
    await expect(page.getByTestId("install-name-go")).toBeEnabled();
    // Only read so far, and never by a rename of the file on the drive.
    expect(asked.every((b) => b.path === PKG && b.name === undefined)).toBe(true);
  });
}

test("an official package says why its name stays", async ({ page }) => {
  await setUp(page, { ...NAMES, room: null, refusal: { code: "retail", reason: "signed" } });
  await openDialog(page);
  await expect(page.getByTestId("install-name-why")).toContainText("official package");
  await expect(page.getByTestId("install-name-input")).toHaveCount(0);
  await expect(page.getByTestId("install-name-go")).toBeEnabled();
});
