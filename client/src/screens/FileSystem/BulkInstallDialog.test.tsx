import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", () => ({
  useTr: () =>
    (key: string, vars?: Record<string, string | number>, fallback?: string) => {
      let s = fallback ?? key;
      for (const [k, v] of Object.entries(vars ?? {})) s = s.replace(`{${k}}`, String(v));
      return s;
    },
}));
vi.mock("../../api/ps5", () => ({ pkgMetadataConsole: vi.fn(async () => null) }));

import { planBulkInstall } from "../../lib/bulkPkgInstall";
import { BulkInstallDialog } from "./BulkInstallDialog";

const file = (name: string, size: number) => ({ name, kind: "file", size });

// No DOM here (vitest in node): render to markup and check what a user would see.
describe("Files: Install selected", () => {
  const entries = [
    file("Game.pkg", 2 * 1024 ** 3),
    file("Dlc.pkg", 1024 ** 3),
    file("readme.txt", 10),
    { name: "Extras", kind: "dir", size: 0 },
  ];
  const plan = planBulkInstall(["Game.pkg", "readme.txt", "Extras", "Dlc.pkg"], entries);
  const html = renderToStaticMarkup(
    <BulkInstallDialog host="192.0.2.5" dir="/mnt/ext0/pkgs" plan={plan} onCancel={() => {}} onConfirm={() => {}} />,
  );

  it("lists the packages with their total size and an Install button for them", () => {
    expect(html).toContain("Install packages (2)");
    expect(html.indexOf('data-bulk-pkg="Game.pkg"')).toBeLessThan(html.indexOf('data-bulk-pkg="Dlc.pkg"'));
    expect(html).toContain("Total size: 3.00 GiB");
    expect(html).toContain("Install (2)");
    expect(html).toContain("Move up: Dlc.pkg");
    expect(html).toContain("Reading the packages…");
  });

  it("keeps Install off until the packages are read, so an update can't go before its game", () => {
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="bulk-install-confirm"/);
  });

  it("shows what cannot be installed and why", () => {
    expect(html).toContain("Not installable, skipped (2)");
    expect(html).toMatch(/data-bulk-skip="readme.txt".*Not a package/);
    expect(html).toMatch(/data-bulk-skip="Extras".*Folder/);
    expect(html).not.toContain('data-bulk-pkg="readme.txt"');
  });

  it("says a USB or extended drive's packages are copied in first", () => {
    expect(html).toContain("stages the package to internal storage");
  });
});
