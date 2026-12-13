// "Play from another device" (engine join_self.rs): the host gets a short code for their own
// device (a car's browser, a laptop, a TV), which opens ps5upload.phantomptr.com/me and types it;
// that device then plays as the host. Devices it remembers come back with no code. The engine
// holds all of it (GET/POST /api/join/self*); this reads and asks.

import { getEngineUrl } from "../../state/engine";

export interface SelfCode {
  code: string;
  display: string;
  /** Seconds left when read; the card counts down from `readAt`. */
  expiresInS: number;
  console: string | null;
}

export interface SelfActive {
  name: string;
  device: string | null;
  sinceS: number;
  connected: boolean;
  console: string | null;
}

export interface SelfDeviceRow {
  id: string;
  name: string;
  addedUnix: number | null;
  lastUsedUnix: number | null;
  console: string | null;
}

export interface SelfView {
  /** The page to open, as people type it (`ps5upload.phantomptr.com/me`). */
  page: string;
  pageUrl: string | null;
  ready: boolean;
  /** Why codes can't work now: `internet_off`, `no_hub`, `hub_old`, `offline`. */
  why: string | null;
  code: SelfCode | null;
  active: SelfActive | null;
  devices: SelfDeviceRow[];
  host: string | null;
  /** When this was read (ms), for the code's countdown. */
  readAt: number;
}

const str = (v: unknown): string | null =>
  typeof v === "string" && v.trim() ? v.trim() : null;
const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

/** The engine's view, checked field by field (anything odd reads as not there). */
export function readSelfView(
  v: unknown,
  now: number = Date.now(),
): SelfView | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const page = str(o.page);
  if (!page) return null;
  const c =
    o.code && typeof o.code === "object"
      ? (o.code as Record<string, unknown>)
      : null;
  const code =
    c && str(c.code) && str(c.display)
      ? {
          code: str(c.code)!,
          display: str(c.display)!,
          expiresInS: Math.max(0, num(c.expires_in_s) ?? 0),
          console: str(c.console),
        }
      : null;
  const a =
    o.active && typeof o.active === "object"
      ? (o.active as Record<string, unknown>)
      : null;
  const active = a
    ? {
        name: str(a.name) ?? "",
        device: str(a.device),
        sinceS: Math.max(0, num(a.since_s) ?? 0),
        connected: a.connected === true,
        console: str(a.console),
      }
    : null;
  const devices = (Array.isArray(o.devices) ? o.devices : [])
    .filter(
      (d): d is Record<string, unknown> =>
        !!d &&
        typeof d === "object" &&
        !!str((d as Record<string, unknown>).id),
    )
    .map((d) => ({
      id: str(d.id)!,
      name: str(d.name) ?? "",
      addedUnix: num(d.added_unix),
      lastUsedUnix: num(d.last_used_unix),
      console: str(d.console),
    }));
  return {
    page,
    pageUrl: str(o.page_url),
    ready: o.ready === true,
    why: str(o.why),
    code,
    active,
    devices,
    host: str(o.host),
    readAt: now,
  };
}

/** Seconds left on the code now. */
export function codeLeftS(v: SelfView, now: number = Date.now()): number {
  if (!v.code) return 0;
  return Math.max(0, Math.ceil(v.code.expiresInS - (now - v.readAt) / 1000));
}

/** `9:41`. */
export function mmss(s: number): string {
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

/** What kind of device a remembered name is, for its icon. */
export function deviceKind(
  name: string,
): "car" | "phone" | "tablet" | "tv" | "computer" {
  const n = name.toLowerCase();
  if (/tesla|car\b/.test(n)) return "car";
  if (/iphone|phone/.test(n)) return "phone";
  if (/ipad|tablet/.test(n)) return "tablet";
  if (/\btv\b|tizen|webos|bravia/.test(n)) return "tv";
  return "computer";
}

export type SelfReply = { view: SelfView } | { error: string };

async function call(path: string, body?: object): Promise<SelfReply> {
  try {
    const r = await fetch(`${getEngineUrl()}${path}`, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const json: unknown = await r.json().catch(() => null);
    if (!r.ok) {
      const e = (json as { error?: unknown } | null)?.error;
      return {
        error:
          typeof e === "string" && e
            ? e
            : r.status === 404
              ? "old_engine"
              : "engine",
      };
    }
    const view = readSelfView(json);
    return view ? { view } : { error: "engine" };
  } catch {
    return { error: "engine" };
  }
}

export const selfApi = {
  read: () => call("/api/join/self"),
  code: (addr: string) => call("/api/join/self/code", { addr }),
  end: (addr: string) => call("/api/join/self/end", { addr }),
  forget: (id: string) => call("/api/join/self/forget", { id }),
};
