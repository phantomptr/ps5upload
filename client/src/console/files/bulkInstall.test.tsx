import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  return { ...real, call: vi.fn(), callBlob: vi.fn() };
});

import { planBulkInstall } from "../../lib/bulkPkgInstall";
import { t } from "../strings";
import { BulkInstallDialog, kindOfInfo } from "./BulkInstallDialog";
import { sheetActions, smbSheetActions } from "./Files";
import { isPkg } from "./pkg";
import type { Entry } from "./useDir";

const entry = (name: string, kind: Entry["kind"] = "file", size = 10): Entry => ({ name, kind, size, mtime: 0 });

describe("Minion Files: Install selected (#1121)", () => {
  const entries = [entry("a.pkg"), entry("b.pkg"), entry("notes.txt"), entry("Saves", "dir")];

  it("is offered for a selection that holds a package, first", () => {
    expect(sheetActions(["a.pkg", "notes.txt"], entries, null)[0]).toBe("installsel");
    expect(sheetActions(["notes.txt", "Saves"], entries, null)).not.toContain("installsel");
    // One package keeps its own Install.
    expect(sheetActions(["a.pkg"], entries, null)).not.toContain("installsel");
    expect(smbSheetActions(["a.pkg", "b.pkg"], entries)[0]).toBe("installsel");
    expect(smbSheetActions(["notes.txt", "Saves"], entries)).not.toContain("installsel");
  });

  it("offers a _sc.pkg: only its header says whether it is a part (#1391)", () => {
    const set = [entry("Up_0.pkg"), entry("Up_1.pkg"), entry("Up_sc.pkg"), entry("Lone_sc.pkg")];
    expect(sheetActions(["Up_sc.pkg"], set, null)).toContain("install");
    expect(smbSheetActions(["Up_sc.pkg"], set)).toContain("install");
    expect(sheetActions(["Up_0.pkg"], set, null)).toContain("install");
    expect(sheetActions(["Lone_sc.pkg"], set, null)).toContain("install");
  });

  it("reads the kind from the package info", () => {
    expect(kindOfInfo({ category: "gd", kind: "game" })).toBe("base");
    expect(kindOfInfo({ category: "", kind: "patch" })).toBe("update");
    expect(kindOfInfo({ category: "ac", kind: "other" })).toBe("dlc");
    expect(kindOfInfo({ category: "", kind: "other" })).toBe("unknown");
    expect(kindOfInfo(null)).toBe("unknown");
  });

  it("lists the packages, the total, and what is skipped", () => {
    const plan = planBulkInstall(["b.pkg", "notes.txt", "a.pkg", "Saves"], entries, isPkg);
    const html = renderToStaticMarkup(
      <BulkInstallDialog dir="/data/pkg" plan={plan} readInfo={false} onInstall={() => {}} onCancel={() => {}} />,
    );
    expect(html).toContain(t("cw_files_install_sel_title", { n: 2 }));
    expect(html.indexOf('data-bi-pkg="b.pkg"')).toBeLessThan(html.indexOf('data-bi-pkg="a.pkg"'));
    expect(html).toMatch(/data-bi-skip="notes.txt".*?Not a package/);
    expect(html).toMatch(/data-bi-skip="Saves".*?Folder/);
    expect(html).toContain(t("cw_files_install_sel_total", { size: "20 B" }));
    expect(html).toContain(t("cw_files_install_sel_go", { n: 2 }));
  });

  it("keeps Install off while the packages are read, and on when nothing needs reading", () => {
    const plan = planBulkInstall(["b.pkg", "a.pkg"], entries, isPkg);
    const go = /<button[^>]*data-action="bi-go"[^>]*>/;
    const reading = renderToStaticMarkup(
      <BulkInstallDialog dir="/data/pkg" plan={plan} onInstall={() => {}} onCancel={() => {}} />,
    );
    expect(reading.match(go)?.[0]).toContain('disabled=""');
    const share = renderToStaticMarkup(
      <BulkInstallDialog dir="/data/pkg" plan={plan} readInfo={false} onInstall={() => {}} onCancel={() => {}} />,
    );
    expect(share.match(go)?.[0]).not.toContain("disabled");
  });
});
