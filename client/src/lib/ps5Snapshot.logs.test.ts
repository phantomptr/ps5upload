import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./invokeLogged", () => ({ invoke: vi.fn() }));

import { invoke } from "./invokeLogged";
import { useConnectionStore } from "../state/connection";
import { clearBlackBoxes } from "./payloadBlackBox";
import { buildPs5Snapshot } from "./ps5Snapshot";

type Args = { path?: string; offset?: number | null; maxBytes?: number | null };

/** A console whose log directories hold only the files named here (a name, or [name, size]). */
function consoleWith(
  files: Record<string, Array<string | [string, number]>>,
  unlistable: string[] = [],
) {
  const reads: string[] = [];
  const calls: Array<{ path: string; offset: number | null; maxBytes: number | null }> = [];
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    const a = (args as Args | undefined) ?? {};
    const path = a.path ?? "";
    if (cmd === "ps5_list_dir") {
      if (unlistable.includes(path)) throw new Error("fs_list_dir failed");
      return {
        entries: (files[path] ?? []).map((f) => {
          const [name, size] = typeof f === "string" ? [f, 8] : f;
          return { name, kind: "file", size };
        }),
      };
    }
    if (cmd === "fs_read_preview") {
      reads.push(path);
      calls.push({ path, offset: a.offset ?? null, maxBytes: a.maxBytes ?? null });
      return { base64: btoa("log line") };
    }
    return {};
  });
  return Object.assign(reads, { calls });
}

describe("helper log collection", () => {
  beforeEach(() => {
    clearBlackBoxes();
    vi.mocked(invoke).mockReset();
    useConnectionStore.setState({ host: "192.168.1.50", payloadStatus: "up" });
  });

  it("reads only the log files that exist, so a fresh console logs no failed reads", async () => {
    const reads = consoleWith({ "/data/ps5upload": ["stderr.log", "startup.log"] });
    await buildPs5Snapshot({ redact: true });
    expect([...reads].sort()).toEqual(["/data/ps5upload/startup.log", "/data/ps5upload/stderr.log"]);
  });

  /* #903: the start/stop trace's earlier part comes too, so a crash report shows the steps of
   * both helpers of a takeover after the file has moved to .old. */
  it("collects the start/stop trace and its earlier part", async () => {
    const reads = consoleWith({ "/data/ps5upload": ["startup.log", "startup.log.old"] });
    const { payload_logs } = await buildPs5Snapshot({ redact: true });
    expect([...reads].sort()).toEqual(["/data/ps5upload/startup.log", "/data/ps5upload/startup.log.old"]);
    const names = payload_logs.map((f) => f.name);
    expect(names).toContain("startup.log");
    expect(names).toContain("startup_old.log");
  });

  it("still tries a file when its directory cannot be listed", async () => {
    const reads = consoleWith({}, ["/data/shadowmount"]);
    await buildPs5Snapshot({ redact: true });
    expect(reads).toContain("/data/shadowmount/debug.log");
    expect(reads).toContain("/data/shadowmount/config.ini");
    expect(reads).not.toContain("/data/ps5upload/stderr.log");
  });

  /* The FTX2 transaction logs are gone; AVA1's own event log replaces them, and nothing under
   * tx/ is listed or read (a console without the directory used to cost a failed list). */
  it("collects the AVA1 event log and reads nothing under tx/", async () => {
    const reads = consoleWith({
      "/data/ps5upload": ["stderr.log", "stderr.log.old", "crash.log", "ava1_events.log", "ava1_events.log.old"],
      "/data/ps5upload/ava": ["events.log", "events.log.old", "identity", "peers"],
    });
    const { payload_logs } = await buildPs5Snapshot({ redact: true });
    expect(reads).toContain("/data/ps5upload/ava1_events.log");
    expect(reads).toContain("/data/ps5upload/ava1_events.log.old");
    expect(reads.some((p) => p.includes("/tx/"))).toBe(false);
    // nothing in the trust store's folder: the console refuses those reads, and the identity
    // and the peer list are secrets, not logs
    expect(reads.some((p) => p.startsWith("/data/ps5upload/ava/"))).toBe(false);
    expect(reads.some((p) => p.endsWith("/identity") || p.endsWith("/peers"))).toBe(false);
    const names = payload_logs.map((f) => f.name);
    expect(names).toContain("ava_events.log");
    expect(names).toContain("ava_events_old.log");
    expect(names.some((n) => n.startsWith("tx_") || n.startsWith("shards_"))).toBe(false);
  });

  /* #986: the USB adapter daemon's log says where an upload's time went in it after each busy
   * stretch; it comes with its earlier part, and the daemon's key file never does. */
  it("collects the USB adapter daemon's log, never its key", async () => {
    const reads = consoleWith({
      "/data/ps5upload/usbnet": ["usbnet.log", "usbnet.log.old", "daemon.key", "usbnet.pid", "settings"],
    });
    const { payload_logs } = await buildPs5Snapshot({ redact: true });
    expect(reads).toContain("/data/ps5upload/usbnet/usbnet.log");
    expect(reads).toContain("/data/ps5upload/usbnet/usbnet.log.old");
    expect(reads.some((p) => p.endsWith("/daemon.key"))).toBe(false);
    const names = payload_logs.map((f) => f.name);
    expect(names).toContain("usbnet.log");
    expect(names).toContain("usbnet_old.log");
  });

  /* #986: why the console's AVA1 server ended each of its last sessions and lanes. */
  it("collects the AVA1 connection-end ring", async () => {
    const reads = consoleWith({ "/data/ps5upload": ["stderr.log", "ava1_ends.log"] });
    const { payload_logs } = await buildPs5Snapshot({ redact: true });
    expect(reads).toContain("/data/ps5upload/ava1_ends.log");
    expect(payload_logs.map((f) => f.name)).toContain("ava1_ends.log");
  });

  /* The installer daemon writes a log of its own on the PS5; no report held it until 14.0.21. */
  it("takes the installer daemon's log and its earlier part", async () => {
    const reads = consoleWith({ "/data/ps5upload": ["installer.log", "installer.log.old"] });
    const { payload_logs } = await buildPs5Snapshot({ redact: true });
    expect(reads).toContain("/data/ps5upload/installer.log");
    expect(payload_logs.map((f) => f.name)).toEqual(expect.arrayContaining(["installer.log", "installer_old.log"]));
  });

  /* Reads go through the engine's ranged fs.read (48 KiB pages joined behind one call), capped
   * at 256 KiB. A log longer than the cap is read from its END with an offset. */
  it("bundle_reads_logs_through_fs_read_pages: a short log from 0, a long one as its tail", async () => {
    const reads = consoleWith({
      "/data/ps5upload": [
        ["stderr.log", 100_000],
        ["smbd.log", 600_000],
      ],
    });
    const { payload_logs } = await buildPs5Snapshot({ redact: true });
    const short = reads.calls.find((c) => c.path === "/data/ps5upload/stderr.log")!;
    expect(short.offset).toBeNull(); // from the start, default cap
    const long = reads.calls.find((c) => c.path === "/data/ps5upload/smbd.log")!;
    expect(long.maxBytes).toBe(256 * 1024);
    expect(long.offset).toBe(600_000 - 256 * 1024);
    const text = payload_logs.find((f) => f.name === "smbd.log")!.text;
    expect(text.startsWith("[earlier 337856 bytes omitted")).toBe(true);
    expect(text.endsWith("log line")).toBe(true);
  });

  /* 83% of a real helper log was one line about folders that are not there: it is read further
   * back, newest piece first, and its repeats are counted. */
  const K = 256 * 1024;
  const miss = "[ava1] rpc method 33 -> status 12, 27 byte cause: fs_list_dir_opendir_errno_2\n";

  it("reads the helper's log further back and counts its repeats", async () => {
    const reads = consoleWith({ "/data/ps5upload": [["stderr.log", 5 * K]] });
    const inner = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      const r = await inner(cmd, args as never);
      const at = (args as Args | undefined)?.offset;
      return cmd === "fs_read_preview" ? { base64: btoa(`piece at ${(at ?? 0) / K}\n${miss.repeat(3)}`) } : r;
    });
    const { payload_logs } = await buildPs5Snapshot({ redact: true });
    expect(reads.calls.map((c) => (c.offset ?? 0) / K)).toEqual([4, 3, 2, 1]);
    const text = payload_logs.find((f) => f.name === "stderr.log")!.text;
    expect(text.startsWith(`[the log is ${5 * K} bytes`)).toBe(true);
    expect(text.match(/piece at \d/g)).toEqual(["piece at 1", "piece at 2", "piece at 3", "piece at 4"]);
    expect(text.match(/the same 2 more times/g)).toHaveLength(4);
  });

  it("keeps the newest piece when the helper goes away while its log is read", async () => {
    consoleWith({ "/data/ps5upload": [["stderr.log", 3 * K]] });
    const inner = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      const at = (args as Args | undefined)?.offset;
      if (cmd === "fs_read_preview" && at !== 2 * K) throw new Error("connection lost");
      return cmd === "fs_read_preview" ? { base64: btoa("last words") } : inner(cmd, args as never);
    });
    const { payload_logs } = await buildPs5Snapshot({ redact: true });
    expect(payload_logs.find((f) => f.name === "stderr.log")!.text).toContain("last words");
  });
});
