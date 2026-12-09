import { describe, expect, it } from "vitest";

import type { PayloadInfo } from "../../../api/ps5";
import { CLASHES, runningClashes } from "./clash";

const entry = (id: string, display_name: string, process_name_hint: string): PayloadInfo => ({
  id,
  display_name,
  role: "",
  description: "",
  repo_owner: "",
  repo_name: "",
  on_console_marker_path: null,
  process_name_hint,
  ports: [],
  autoload_priority: 2,
  autoload_delay_ms: 0,
  homepage: "",
});

const catalog = [
  entry("etahen", "etaHEN", "etaHEN"),
  entry("onionhen", "OnionHEN", "onion_daemon"),
  entry("nexhen", "nexHEN", "nexHEN Daemon"),
];

describe("runningClashes", () => {
  it("names a running payload that clashes, matched by process or thread name, .elf or not", () => {
    expect(runningClashes("onionhen", catalog, [{ name: "main", comm: "etaHEN.elf" }])).toEqual(["etaHEN"]);
    expect(runningClashes("etahen", catalog, [{ name: "onion_daemon", comm: "x" }])).toEqual(["OnionHEN"]);
    expect(runningClashes("etahen", catalog, [{ name: "nexHEN Daemon", comm: "x" }])).toEqual(["nexHEN"]);
    expect(runningClashes("nexhen", catalog, [{ name: "x", comm: "etaHEN.elf" }])).toEqual(["etaHEN"]);
  });

  it("says nothing when the other is not running, or the payload has no known clash", () => {
    expect(runningClashes("onionhen", catalog, [{ name: "shellui", comm: "SceShellUI" }])).toEqual([]);
    expect(runningClashes("ftpsrv", catalog, [{ name: "etaHEN", comm: "etaHEN" }])).toEqual([]);
  });

  it("lists every pair both ways", () => {
    for (const [a, others] of Object.entries(CLASHES))
      for (const b of others) expect(CLASHES[b] ?? []).toContain(a);
  });
});

describe("payloads that clash with PS5Upload's Cheats", () => {
  it("ps5-mvfg asks first while Cheats is on", async () => {
    const { CHEATS_CLASH } = await import("./clash");
    expect(CHEATS_CLASH.has("ps5-mvfg")).toBe(true);
    expect(CHEATS_CLASH.has("ftpsrv")).toBe(false);
  });
});
