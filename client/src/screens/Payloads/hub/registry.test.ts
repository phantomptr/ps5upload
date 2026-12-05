import { describe, expect, it } from "vitest";

import type { PayloadInfo, ProcessInfo } from "../../../api/ps5";
import {
  detectHubCards,
  entryFromCatalog,
  hubEntries,
  markerFolders,
  markerIsPayload,
  mergedName,
  normProcName,
} from "./registry";

const proc = (pid: number, comm: string, kind: ProcessInfo["kind"] = "payload", extra: Partial<ProcessInfo> = {}): ProcessInfo => ({
  pid,
  name: comm,
  comm,
  title_id: "",
  app_id: 0,
  memory_mib: 4,
  threads: 3,
  kind,
  ...extra,
});

const info = (id: string, display: string, hint: string | null, marker: string | null, ports: number[] = []): PayloadInfo => ({
  id,
  display_name: display,
  role: "",
  description: "",
  repo_owner: "o",
  repo_name: "r",
  on_console_marker_path: marker,
  process_name_hint: hint,
  ports,
  autoload_priority: 0,
  autoload_delay_ms: 0,
  homepage: "",
});

// A slice of the desktop catalogue (ps5upload-core payload_library).
const CATALOG: PayloadInfo[] = [
  info("kstuff-echostretch", "kstuff", null, "/data/kstuff.elf"),
  info("kstuff-lite-drakmor", "kstuff-lite", null, "/data/kstuff.elf"),
  info("kstuff-ng", "kstuff-ng", null, "/data/kstuff.elf"),
  info("shadowmountplus", "ShadowMount+", "shadowmountplus", "/data/shadowmount/debug.log"),
  info("ftpsrv", "ftpsrv", "ftpsrv", null, [2121]),
  info("payload-manager", "Payload Manager", null, "/data/pldmgr/pldmgr_config.txt", [8084]),
  info("nanodns", "nanoDNS", "nanodns.elf", "/data/nanodns/nanodns.ini", [53]),
  info("klogsrv", "klogsrv", "klogsrv.elf", "/data/klog/klog.log", [3232]),
];

// The FW 13.60 Phat's process list (payloads + the helper), 2026-10-18.
const PHAT: ProcessInfo[] = [
  proc(130, "ps5upload-tile", "system", { is_self: true }),
  proc(129, "shadowmountplus.elf"),
  proc(128, "kstuff.elf"),
  proc(127, "elfldr.elf"),
  proc(107, "kstuff.elf"),
  proc(97, "ftpsrv.elf"),
  proc(96, "nanodns.elf"),
  proc(90, "pldmgr.elf"),
  proc(60, "SceShellUI", "system"),
];

describe("On your PS5 detection", () => {
  it("finds every catalogued payload running on the Phat, integrations first", () => {
    const cards = detectHubCards({ entries: hubEntries(CATALOG), processes: PHAT, markers: new Set() });
    expect(cards.map((c) => [c.id, c.state])).toEqual([
      ["nanodns", "running"],
      ["payload-manager", "running"],
      ["shadowmountplus", "running"],
      ["proc:elfldr", "running"],
      ["ftpsrv", "running"],
      ["kstuff-echostretch", "running"],
    ]);
    const kstuff = cards.find((c) => c.id === "kstuff-echostretch")!;
    // Three catalogue builds, one process name: one card named by the process, both pids.
    expect(kstuff.entryIds).toEqual(["kstuff-echostretch", "kstuff-lite-drakmor", "kstuff-ng"]);
    expect(kstuff.name).toBe("kstuff");
    expect(kstuff.variants).toEqual(["kstuff", "kstuff-lite", "kstuff-ng"]);
    expect(kstuff.processes.map((p) => p.pid)).toEqual([128, 107]);
    expect(cards.find((c) => c.id === "payload-manager")!.webPort).toBe(8084);
    expect(cards.find((c) => c.id === "proc:elfldr")!.name).toBe("elfldr.elf");
  });

  it("shows HyperHEN's built-in ShadowMount+ engine on the ShadowMount+ card", () => {
    const procs = [proc(140, "hyperhen_mount.elf"), proc(141, "HyperHEN.elf")];
    for (const entries of [hubEntries(CATALOG), hubEntries(null)]) {
      const cards = detectHubCards({ entries, processes: procs, markers: new Set() });
      const smp = cards.find((c) => c.id === "shadowmountplus")!;
      expect(smp.state).toBe("running");
      expect(smp.processes.map((p) => p.pid)).toEqual([140]);
    }
  });

  it("never shows the helper itself or system processes", () => {
    const cards = detectHubCards({ entries: hubEntries(CATALOG), processes: PHAT, markers: new Set() });
    expect(cards.some((c) => c.processes.some((p) => p.is_self || p.kind === "system"))).toBe(false);
  });

  it("shows a payload as installed only when its marker is the payload file itself", () => {
    const cards = detectHubCards({
      entries: hubEntries(CATALOG),
      processes: [],
      markers: new Set(["/data/kstuff.elf", "/data/nanodns/nanodns.ini", "/data/klog/klog.log"]),
    });
    // kstuff's marker is its .elf; nanoDNS's ini and klogsrv's log stay after the payload is
    // removed: nanoDNS keeps its card (its panel edits the ini) as not running, klogsrv has none.
    expect(cards.map((c) => [c.id, c.state])).toEqual([
      ["kstuff-echostretch", "installed"],
      ["nanodns", "files"],
    ]);
  });

  it("never calls a payload installed for a data folder it leaves behind (LZ4 Compression)", () => {
    const lz4 = info("lz4-compression", "LZ4 Compression (theghostonline)", null, "/data/LZ4Compression", [5920]);
    const entries = hubEntries([...CATALOG, lz4]);
    const markers = new Set(["/data/LZ4Compression"]);
    expect(detectHubCards({ entries, processes: [], markers })).toEqual([]);
    // Nor is the folder looked for.
    expect([...markerFolders(entries).values()].flat()).not.toContain("/data/LZ4Compression");
    expect(markerIsPayload("/data/LZ4Compression")).toBe(false);
    expect(markerIsPayload("/data/kstuff.elf")).toBe(true);
  });

  it("leaves out what is neither running nor installed, unless a link opened it", () => {
    const entries = hubEntries(CATALOG);
    expect(detectHubCards({ entries, processes: [], markers: new Set() })).toEqual([]);
    const forced = detectHubCards({ entries, processes: [], markers: new Set(), forceShow: "nanodns" });
    expect(forced.map((c) => [c.id, c.state])).toEqual([["nanodns", "unknown"]]);
  });

  it("counts an integration whose own API answered as running", () => {
    const cards = detectHubCards({
      entries: hubEntries(CATALOG),
      processes: [],
      markers: new Set(["/data/pldmgr/pldmgr_config.txt"]),
      answering: new Set(["payload-manager"]),
    });
    expect(cards.map((c) => [c.id, c.state, c.integration, c.webPort])).toEqual([
      ["payload-manager", "running", "payload-manager", 8084],
    ]);
  });

  it("finds Hush by the pid in its lock file: elfldr shows it as payload.elf", () => {
    const procs = [proc(101, "payload.elf", "payload", { is_self: true }), proc(142, "payload.elf"), proc(127, "elfldr.elf")];
    for (const entries of [hubEntries([...CATALOG, info("hush", "Hush", "hush.elf", "/data/hush/config.ini")]), hubEntries(null)]) {
      const cards = detectHubCards({
        entries,
        processes: procs,
        markers: new Set(["/data/hush/config.ini"]),
        pids: new Map([["hush", [142]]]),
      });
      const hush = cards.find((c) => c.id === "hush")!;
      expect([hush.state, hush.integration]).toEqual(["running", "hush"]);
      expect(hush.processes.map((p) => p.pid)).toEqual([142]);
      // Its process is not shown again as an uncatalogued payload.elf.
      expect(cards.some((c) => c.id === "proc:payload")).toBe(false);
    }
    // Without the lock (Hush exited), its config keeps its card, not running: the config stays
    // after Hush is removed, so it doesn't say "installed".
    const off = detectHubCards({ entries: hubEntries(null), processes: [], markers: new Set(["/data/hush/config.ini"]) });
    expect(off.map((c) => [c.id, c.state])).toEqual([["hush", "files"]]);
  });

  it("works without a catalogue (the browser build) for the integrations", () => {
    const cards = detectHubCards({ entries: hubEntries(null), processes: PHAT, markers: new Set() });
    expect(cards.map((c) => c.id)).toEqual([
      "nanodns",
      "payload-manager",
      "shadowmountplus",
      "proc:elfldr",
      "proc:ftpsrv",
      "proc:kstuff",
    ]);
    expect(cards.find((c) => c.id === "proc:kstuff")!.processes).toHaveLength(2);
  });

  it("compares process names without case or extension", () => {
    expect(normProcName("ShadowMountPlus.ELF")).toBe("shadowmountplus");
    expect(normProcName("etaHEN")).toBe("etahen");
    expect(entryFromCatalog(CATALOG.find((p) => p.id === "payload-manager")!).processNames).toEqual(["pldmgr"]);
    expect(entryFromCatalog(CATALOG.find((p) => p.id === "nanodns")!).webPort).toBeNull();
  });

  it("lists each marker folder once", () => {
    const folders = markerFolders(hubEntries(CATALOG));
    expect(folders.get("/data")).toEqual(["/data/kstuff.elf"]);
    expect(folders.get("/data/pldmgr")).toEqual(["/data/pldmgr/pldmgr_config.txt"]);
  });

  it("names a merged card by what its entries' names share", () => {
    expect(mergedName(["kstuff-lite (EchoStretch)", "kstuff-lite (drakmor)"], "kstuff.elf")).toEqual({
      name: "kstuff-lite",
      variants: ["EchoStretch", "drakmor"],
    });
    expect(mergedName(["tool (alice — a note)", "tool (bob)"], "tool.elf")).toEqual({
      name: "tool",
      variants: ["alice", "bob"],
    });
    expect(mergedName(["kstuff", "kstuff-lite"], "kstuff.elf")).toEqual({
      name: "kstuff",
      variants: ["kstuff", "kstuff-lite"],
    });
    const catalog = [
      info("kstuff-echostretch", "kstuff-lite (EchoStretch)", null, "/data/kstuff.elf"),
      info("kstuff-lite-drakmor", "kstuff-lite (drakmor)", null, "/data/kstuff.elf"),
    ];
    const cards = detectHubCards({ entries: hubEntries(catalog), processes: [proc(128, "kstuff.elf")], markers: new Set() });
    expect(cards.map((c) => [c.id, c.name, c.variants])).toEqual([
      ["kstuff-echostretch", "kstuff-lite", ["EchoStretch", "drakmor"]],
    ]);
    // With kstuff-ng the names share no part: the card takes the process name and lists all three.
    const withNg = [...catalog, info("kstuff-ng", "kstuff-ng (EchoStretch)", null, "/data/kstuff.elf")];
    const ng = detectHubCards({ entries: hubEntries(withNg), processes: [proc(128, "kstuff.elf")], markers: new Set() });
    expect(ng.map((c) => [c.id, c.name, c.entryIds, c.variants])).toEqual([
      [
        "kstuff-echostretch",
        "kstuff",
        ["kstuff-echostretch", "kstuff-lite-drakmor", "kstuff-ng"],
        ["kstuff-lite (EchoStretch)", "kstuff-lite (drakmor)", "kstuff-ng (EchoStretch)"],
      ],
    ]);
  });

  it("gives each payload.elf its own card, keyed by pid", () => {
    const procs = [proc(150, "payload.elf"), proc(151, "payload.elf"), proc(152, "foo.elf"), proc(153, "foo.elf")];
    const cards = detectHubCards({ entries: hubEntries(null), processes: procs, markers: new Set() });
    expect(cards.map((c) => [c.id, c.byPid, c.processes.map((p) => p.pid)])).toEqual([
      ["proc:foo", false, [152, 153]],
      ["proc:payload:150", true, [150]],
      ["proc:payload:151", true, [151]],
    ]);
  });

  it("finds Kraken Mount by its process name, any loader's", () => {
    for (const name of ["kraken-mount.elf", "Kraken_Mount", "krakenmount.bin"]) {
      const cards = detectHubCards({ entries: hubEntries(null), processes: [proc(160, name)], markers: new Set() });
      expect(cards.map((c) => [c.id, c.name, c.state])).toEqual([["kraken-mount", "Kraken Mount", "running"]]);
    }
    // Its config.toml stays after it is removed: not running, no card.
    const left = detectHubCards({
      entries: hubEntries(null),
      processes: [],
      markers: new Set(["/data/krakenmount/config.toml"]),
    });
    expect(left).toEqual([]);
  });

  it("gives Kraken Mount the one payload.elf left when its API answers", () => {
    const answering = new Set(["kraken-mount"]);
    const one = detectHubCards({
      entries: hubEntries(null),
      processes: [proc(170, "payload.elf"), proc(171, "payload.elf")],
      markers: new Set(),
      answering,
      pids: new Map([["hush", [171]]]),
    });
    expect(one.find((c) => c.id === "kraken-mount")!.processes.map((p) => p.pid)).toEqual([170]);
    expect(one.some((c) => c.id.startsWith("proc:payload"))).toBe(false);
    // Two generic processes left: which is Kraken's can't be told, so neither is given to it.
    const two = detectHubCards({
      entries: hubEntries(null),
      processes: [proc(170, "payload.elf"), proc(171, "payload.elf")],
      markers: new Set(),
      answering,
    });
    expect(two.find((c) => c.id === "kraken-mount")!.processes).toEqual([]);
    expect(two.filter((c) => c.id.startsWith("proc:payload"))).toHaveLength(2);
  });
});
