import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { CleanupItem, CleanupScan } from "../../api/cleanup";
import { initialSelection } from "../../lib/cleanupModel";
import { ApiError } from "../api";
import { SECTIONS } from "../sections";
import { t } from "../strings";
import { cleanupErrorText, CleanupView, confirmBody, focusedItemId, type CleanupViewProps } from "./Cleanup";
import { systemViewOf } from "../system/SystemSection";

const item = (over: Partial<CleanupItem> & Pick<CleanupItem, "id" | "cat">): CleanupItem => ({
  path: `/data/pkg/x${over.id}.pkg`,
  drive: "internal",
  state: "installed_same",
  bytes: 1e9,
  alloc_bytes: 1e9,
  files: 1,
  is_dir: false,
  mtime: 0,
  default: false,
  action: "delete",
  ...over,
});

const scan = (items: CleanupItem[], over: Partial<CleanupScan> = {}): CleanupScan => ({
  ok: true,
  scan_id: 7,
  state: "done",
  phase: "done",
  age_ms: 0,
  appdb: true,
  can_remove_updates: true,
  install_running: false,
  found: items.length,
  truncated: false,
  reserve_bytes: 92e9,
  free_bytes: 150e9,
  total_bytes: 673e9,
  items,
  ...over,
});

const items = [
  item({ id: 1, cat: "A", action: "sony", state: "update_installed", title_id: "PPSA01650", name: "YouTube", path: "/user/patch/PPSA01650" }),
  item({ id: 2, cat: "C", default: true, name: "Jak X" }),
  item({ id: 3, cat: "G", action: "none", state: "duplicate", path: "/data/homebrew/PPSA03671-app", is_dir: true }),
];

const view = (over: Partial<CleanupViewProps> = {}) =>
  renderToStaticMarkup(
    <CleanupView
      scan={scan(items)}
      scanning={false}
      applying={null}
      summary={null}
      selected={new Set([2])}
      message={null}
      onToggle={() => {}}
      onRescan={() => {}}
      onStop={() => {}}
      onRemove={() => {}}
      onShow={() => {}}
      {...over}
    />,
  );

describe("console Clean up", () => {
  it("is System's third view, labelled with its own string", () => {
    expect(SECTIONS.find((x) => x.id === "system")?.acceptsParams).toBe(true);
    expect(systemViewOf({ view: "cleanup" })).toBe("cleanup");
    expect(t("cw_cleanup_title")).toBe("Clean Up");
  });

  it("offers a title whose files are gone (never ticked), and only lists copies of an installed game", () => {
    const gone = item({ id: 4, cat: "F", action: "unregister", state: "source_gone", title_id: "PPSA22327", path: "/user/app/PPSA22327", source: "/mnt/ext1/PPSA22327.exfat" });
    const copy = item({ id: 5, cat: "G", action: "none", state: "duplicate_installed", path: "/mnt/usb0/homebrew/PPSA01234-app", version: "01.000", installed_version: "01.050" });
    const html = view({ scan: scan([gone, copy]), selected: initialSelection([gone, copy]) });
    expect(html).toMatch(/role="checkbox" aria-checked="false"[^>]*data-cleanup-id="4"/);
    expect(html).toContain("/mnt/ext1/PPSA22327.exfat");
    expect(html).not.toMatch(/role="checkbox"[^>]*data-cleanup-id="5"/);
    expect(html).toContain(t("cw_cleanup_state_duplicate_installed"));
    expect(html).toContain(t("cw_cleanup_installed_version", { version: "01.050" }));
  });

  it("a title with nothing left behind it says so and is never ticked (#1165)", () => {
    const left = item({ id: 6, cat: "F", action: "unregister", state: "no_source", title_id: "PPSA22327", path: "/user/app/PPSA22327" });
    const html = view({ scan: scan([left]), selected: initialSelection([left]) });
    expect(html).toMatch(/role="checkbox" aria-checked="false"[^>]*data-cleanup-id="6"/);
    expect(html).toContain("connect it first");
  });

  it("lists the groups, ticks the selected item and totals it in the bar", () => {
    const html = view();
    expect(html).toContain(t("cw_cleanup_cat_a"));
    expect(html).toContain(t("cw_cleanup_cat_c"));
    expect(html).toContain(t("cw_cleanup_cat_g"));
    expect(html).toMatch(/role="checkbox" aria-checked="true"[^>]*data-cleanup-id="2"/);
    expect(html).toMatch(/role="checkbox" aria-checked="false"[^>]*data-cleanup-id="1"/);
    // "worth a look" is never a check box
    expect(html).not.toMatch(/role="checkbox"[^>]*data-cleanup-id="3"/);
    expect(html).toContain("Selected 1:");
    expect(html).toContain("85.7 GiB");
  });

  it("has no Remove with nothing selected (it read \"Remove 0 B\"), nor while busy", () => {
    expect(view({ selected: new Set() })).not.toContain('data-action="cleanup-remove"');
    expect(view({ selected: new Set([1]) })).toContain('data-action="cleanup-remove"');
    expect(view({ scanning: true, scan: scan([], { state: "running", phase: "packages" }) })).toContain(
      t("cw_cleanup_phase_packages"),
    );
  });

  it("does not call a stopped scan finished: no \"nothing to clean up\", no hints for a half list", () => {
    const stopped = view({ scan: scan([], { state: "cancelled" }), selected: new Set() });
    expect(stopped).not.toContain(t("cw_cleanup_nothing"));
    expect(stopped).not.toContain(t("cw_cleanup_how"));
    // a scan that ran to its end with nothing found still says so
    expect(view({ scan: scan([], { state: "done" }), selected: new Set() })).toContain(t("cw_cleanup_nothing"));
  });

  it("warns about the downgrade only when an installed game's update is picked", () => {
    expect(confirmBody(items, new Set([2]))).not.toContain(t("cw_cleanup_downgrade_title"));
    const body = confirmBody(items, new Set([1, 2]));
    expect(body).toContain(t("cw_cleanup_downgrade_body"));
    expect(body).toContain(t("cw_cleanup_confirm_body"));
  });

  it("says what a game the PS5 does not list may be, before it is deleted", () => {
    const game = item({ id: 9, cat: "G", state: "app_orphan", title_id: "PPSA38500" });
    expect(confirmBody([game], new Set([9]))).toContain(`PPSA38500: ${t("cw_cleanup_state_app_orphan")}`);
  });

  it("says why a refusal happened", () => {
    expect(cleanupErrorText(new ApiError(409, "install_running"))).toBe(t("cw_cleanup_err_install_running"));
    expect(cleanupErrorText(new ApiError(404, "not_found"))).toBe(t("cw_cleanup_err_unsupported"));
    expect(cleanupErrorText(new ApiError(0, "offline"))).toBe(t("cw_home_err_offline"));
  });

  it("finds the focused item for △", () => {
    const root = { contains: () => true } as unknown as Element;
    const el = { closest: () => ({ getAttribute: () => "3" }) } as unknown as Element;
    expect(focusedItemId(root, el)).toBe(3);
    expect(focusedItemId(null, el)).toBeNull();
  });
});
