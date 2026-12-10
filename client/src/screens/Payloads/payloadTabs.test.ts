// @ts-expect-error -- the app tsconfig has no node types; Vitest runs this under Node.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { NAV_ITEMS } from "../../layout/navItems";
import {
  defaultPayloadTab,
  legacyPayloadsTarget,
  payloadCardLink,
  payloadTabs,
} from "./payloadTabs";

const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), "utf8");
const app = read("../../App.tsx");
const shim = read("../../lib/browserInvoke.ts");

describe("Payloads in the browser build", () => {
  it("has every tab in every build: the catalogue runs on the engine", () => {
    expect(payloadTabs()).toEqual(["catalog", "ps5", "send"]);
    for (const cmd of ["payloads_catalog", "payloads_releases", "payloads_local_inventory", "payload_send"]) {
      expect(shim).toContain(`case "${cmd}":`);
    }
    // Downloads go to the engine itself, in every build (api/payloadDownloads.ts).
    for (const cmd of ["payloads_download", "payloads_add_custom_repo", "payloads_add_source", "payloads_refresh_sources"]) {
      expect(shim).not.toContain(`case "${cmd}":`);
    }
  });

  it("opens on On the PS5 once a console is connected", () => {
    expect(defaultPayloadTab(true)).toBe("ps5");
    expect(defaultPayloadTab(false)).toBe("catalog");
  });

  it("is reachable: in the nav and not behind NativeOnlyRoute", () => {
    expect(NAV_ITEMS.find((i) => i.to === "/payloads")?.hideInBrowser).toBeFalsy();
    expect(app).not.toMatch(/path="\/payloads"\s*element=\{\s*<NativeOnlyRoute>/);
  });

  it("relies only on calls the browser build maps", () => {
    for (const cmd of [
      "smp_status",
      "fs_read_preview",
      "fs_write_bytes_run",
      "process_list_get",
      "process_kill_pid",
      "ps5_list_dir",
    ]) {
      expect(shim, cmd).toContain(`case "${cmd}":`);
    }
  });
});

describe("old Payloads links", () => {
  it("open the integration's card on On the PS5", () => {
    expect(legacyPayloadsTarget("manager")).toBe("/payloads?tab=ps5&open=payload-manager");
    expect(legacyPayloadsTarget("shadowmount")).toBe("/payloads?tab=ps5&open=shadowmountplus");
    expect(legacyPayloadsTarget("nanodns")).toBe("/payloads?tab=ps5&open=nanodns");
  });

  it("open the processes for the old Running, Processes and Ports tabs", () => {
    expect(legacyPayloadsTarget("processes")).toBe("/payloads?tab=ps5&open=processes");
    expect(legacyPayloadsTarget("running")).toBe("/payloads?tab=ps5&open=processes");
    expect(legacyPayloadsTarget("ports")).toBe("/payloads?tab=ps5&open=processes");
  });

  it("leave current tabs alone", () => {
    for (const t of [null, "catalog", "send", "ps5", "nonsense"]) {
      expect(legacyPayloadsTarget(t)).toBeNull();
    }
  });

  it("are routed in the app", () => {
    for (const [from, card] of [
      ["/nanodns", "nanodns"],
      ["/nano-dns", "nanodns"],
      ["/shadowmount", "shadowmountplus"],
      ["/payloads/manager", "payload-manager"],
      ["/payloads/shadowmount", "shadowmountplus"],
      ["/payloads/nanodns", "nanodns"],
    ]) {
      expect(app, from).toContain(`path="${from}" element={<Navigate to={payloadCardLink("${card}")} replace />}`);
    }
    expect(app).toContain(`path="/payloads/ports" element={<Navigate to={RUNNING_LINK} replace />}`);
    expect(app).toContain(`path="/ports" element={<Navigate to={RUNNING_LINK} replace />}`);
    expect(payloadCardLink("payload-manager")).toBe("/payloads?tab=ps5&open=payload-manager");
  });
});
