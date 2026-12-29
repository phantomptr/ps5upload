// A USB Ethernet adapter on the PS5 (EXPERIMENTAL): engine /api/ps5/usbnet, helper method
// `usbnet`. The helper drives the adapter and gives it its own address; the engine sends transfers
// to that address when this computer can reach it, else through the console's own network. The
// helper's answer is written down in payload/include/usbnet.h. A plain fetch against the engine
// origin, so the desktop app and the web UI take the same path (as api/tailnet.ts).

import { getEngineUrl } from "../state/engine";
import { consoleAddr } from "../lib/addr";

export { linkLong, linkShort } from "../lib/linkSpeed";

export type UsbNetState =
  | "off"
  | "none"
  | "paused"
  | "starting"
  | "no_link"
  | "no_address"
  | "ready"
  | "failed"
  | "unsupported";

export interface UsbNetAdapter {
  /** "vvvv:pppp" */
  usb_id: string;
  /** "RTL8156B", "RTL8157", "RTL8159" */
  chip: string;
  /** The chip's top speed (2500, 5000, 10000). */
  max_mbps: number;
}

/** Whether this computer reaches the adapter's address, as the engine last checked. */
export interface UsbNetRoute {
  reachable: boolean;
  /** Transfers to this console go to the adapter's address. */
  preferred: boolean;
  /** null: not checked yet. */
  checked_ms_ago: number | null;
}

export interface UsbNetStatus {
  ok: boolean;
  experimental: boolean;
  enabled: boolean;
  state: UsbNetState;
  error: string;
  adapter: UsbNetAdapter | null;
  link_mbps: number;
  ip: string;
  mask: string;
  gateway: string;
  /** How the address was got: "dhcp", "link-local", "static", or "" (none yet). */
  source: "dhcp" | "link-local" | "static" | "";
  /** The static address set, "" for DHCP. */
  static_ip: string;
  port: number;
  /** Minion answers on the adapter's address too. */
  minion: boolean;
  rx_bytes: number;
  tx_bytes: number;
  rx_frames: number;
  tx_frames: number;
  errors: number;
  link_changes: number;
  uptime_s: number;
  restarts: number;
  /** Large packets (experimental, off unless turned on): the setting. Absent from a helper older
   *  than the setting, like the six fields below. */
  large_packets?: boolean;
  /** The running adapter uses them. */
  large_active?: boolean;
  /** The adapter's packet size: 1500, or 9000 with large packets; 0 while it is not running. */
  mtu?: number;
  /** Why large packets are not in use although turned on ("" otherwise). */
  large_error?: string;
  /** Received packets dropped for being larger than the packet size allows. */
  rx_too_large?: number;
  /** Received packets whose checksum the adapter's chip had checked. */
  rx_csum_chip?: number;
  /** Received packets the PS5 verified itself. */
  rx_csum_soft?: number;
  /** Receive tuning (experimental, #986): the setting. Absent from a helper older than it, like
   *  the fields below. */
  tuning?: UsbNetTuning;
  /** The running adapter's receive path: "pipelined" (the default), "classic" (as before), or ""
   *  while it is not running. */
  rx_mode?: string;
  /** Its USB receive transfer size in KiB (0 while it is not running). */
  rx_kib?: number;
  /** Whether it runs with "Maximum speed", and how many receive transfers it keeps waiting. */
  rx_deep?: boolean;
  rx_depth?: number;
  /** Why a size chosen in `tuning` is not in use ("" otherwise). */
  rx_why?: string;
  mtu_why?: string;
  /** Where the adapter's last busy stretch spent its time (numbers only; null before one). */
  perf?: UsbNetPerf | null;
  /** What the adapter's chip counted in its last run that has ended: packets received, and those it
   *  had no room for. null or absent: not known. */
  last_run?: { rx: number; missed: number } | null;
  /** The other USB devices' vendor:product IDs (hubs left out). */
  seen: string[];
  /** The engine's own look (absent from the helper's answer, e.g. on the console page). */
  route?: UsbNetRoute;
}

/** The helper predates USB adapter support (the engine answers 501/404 `unsupported`). */
export class UsbNetUnsupportedError extends Error {
  constructor() {
    super("unsupported");
    this.name = "UsbNetUnsupportedError";
  }
}

async function call(route: string, init?: RequestInit): Promise<UsbNetStatus> {
  const res = await fetch(`${getEngineUrl()}${route}`, { ...init, signal: AbortSignal.timeout(20_000) });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.status === 501 || res.status === 404 || body.reason === "unsupported") throw new UsbNetUnsupportedError();
  if (!res.ok) {
    throw new Error(typeof body.error === "string" && body.error ? body.error : `request failed (${res.status})`);
  }
  return body as unknown as UsbNetStatus;
}

/** Whether the chip missed so many packets that it slows transfers down: 2 in 1000, over enough of
 *  them to say (a loss makes the sender slow down each time). */
export function missedMany(run: UsbNetStatus["last_run"]): run is { rx: number; missed: number } {
  return !!run && run.rx >= 100_000 && run.missed * 500 >= run.rx;
}

export function usbNetStatus(host: string): Promise<UsbNetStatus> {
  return call(`/api/ps5/usbnet?addr=${encodeURIComponent(consoleAddr(host))}`);
}

/** Receive tuning (experimental, #986), kept on the console. */
export interface UsbNetTuning {
  /** Large packets at 16K instead of 9000 (RTL8157 and RTL8159). */
  mtu16k: boolean;
  /** The receive method as up to 13.0.19 (the kill switch). */
  classic: boolean;
  /** USB receive transfer size in KiB: 0 (automatic: 128 on the RTL8157/8159 since 13.0.22),
   *  48 (the old size), 64, 96 or 128. */
  rx_kib: number;
  /** "Maximum speed" (#986): more receive buffers, 16 transfers waiting. Absent from older helpers. */
  deep?: boolean;
}

/** The figures of the adapter's last busy stretch that the app reads. */
export interface UsbNetPerf {
  rx_mb_s?: number;
  /** Average size of the frames the PS5 received. */
  frame_avg?: number;
  /** 1: large packets are on but this computer sends small frames. */
  small_frames?: number;
  [key: string]: number | undefined;
}

/** "large_on" / "large_off": large packets; the tuning ops: receive tuning. The adapter's
 *  connection restarts for each. */
export type UsbNetOp =
  | "enable"
  | "disable"
  | "address"
  | "large_on"
  | "large_off"
  | "mtu_16k"
  | "mtu_9000"
  | "rx_classic"
  | "rx_pipelined"
  | "rx_kib_0"
  | "rx_kib_48"
  | "rx_kib_64"
  | "rx_kib_96"
  | "rx_kib_128"
  | "rx_deep"
  | "rx_normal";

/** op "address": a static address, or `ip: ""` for DHCP. */
export interface UsbNetAddress {
  ip?: string;
  mask?: string;
  gateway?: string;
}

export function usbNetOp(host: string, op: UsbNetOp, opts: UsbNetAddress = {}): Promise<UsbNetStatus> {
  return call("/api/ps5/usbnet", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ addr: consoleAddr(host), op, ...opts }),
  });
}

/** A dotted IPv4 address ("192.168.1.50"). */
export function isIpv4(s: string): boolean {
  const parts = s.trim().split(".");
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}
