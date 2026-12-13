// Play › Another device, the home's side (engine join_self.rs): a short code for the person's own
// device (a car's browser, a laptop, a TV), which opens ps5upload.phantomptr.com/me and types it;
// that device then plays as them, and the engine wakes the PS5 and starts Play for it. Devices it
// remembers come back with no code. The engine holds all of it (GET/POST /api/join/self*); this
// reads and asks, once for the whole app (`useSelfHost`).

import { useEffect } from "react";
import { create } from "zustand";

import { hostOf } from "../../lib/addr";
import { getEngineUrl } from "../../state/engine";

export interface SelfCode {
  code: string;
  display: string;
  /** Seconds left when read; the card counts down from `readAt`. */
  expiresInS: number;
  console: string | null;
  consoleName: string | null;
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

/** Play a device started (`started`: the last one; `ending`: with no device on it now). */
export interface SelfStarted {
  device: string;
  console: string | null;
  consoleName: string | null;
  atUnix: number;
}

export interface SelfPicture {
  height: number;
  fps: number;
  /** Chosen for other devices (else the last one used here). */
  own: boolean;
}

export interface SelfView {
  /** The page to open, as people type it (`ps5upload.phantomptr.com/me`), and the car's. */
  page: string;
  carPage: string | null;
  pageUrl: string | null;
  ready: boolean;
  /** Why codes can't work now: `internet_off`, `no_hub`, `hub_old`, `offline`. */
  why: string | null;
  code: SelfCode | null;
  active: SelfActive | null;
  devices: SelfDeviceRow[];
  host: string | null;
  /** Devices may start Play and wake the PS5. */
  start: boolean;
  /** A device could start Play on the console asked about (null: not asked): false, it isn't
   *  paired for Play here. */
  canStart: boolean | null;
  /** A device's start under way. */
  starting: { device: string; console: string | null; stage: string } | null;
  started: SelfStarted | null;
  ending: (SelfStarted & { inS: number }) | null;
  picture: SelfPicture | null;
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
          consoleName: str(c.console_name),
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
  const obj = (x: unknown) => (x && typeof x === "object" ? (x as Record<string, unknown>) : null);
  const ran = (x: unknown): SelfStarted | null => {
    const r = obj(x);
    return r
      ? { device: str(r.device) ?? "", console: str(r.console), consoleName: str(r.console_name), atUnix: num(r.at_unix) ?? 0 }
      : null;
  };
  const going = obj(o.starting);
  const ending = ran(o.ending);
  const pic = obj(o.picture);
  return {
    page,
    carPage: str(o.car_page),
    pageUrl: str(o.page_url),
    ready: o.ready === true,
    why: str(o.why),
    code,
    active,
    devices,
    host: str(o.host),
    start: o.start !== false,
    canStart: typeof o.can_start === "boolean" ? o.can_start : null,
    starting: going ? { device: str(going.device) ?? "", console: str(going.console), stage: str(going.stage) ?? "starting" } : null,
    started: ran(o.started),
    ending: ending ? { ...ending, inS: Math.max(0, num(obj(o.ending)?.in_s) ?? 0) } : null,
    picture: pic && num(pic.height) && num(pic.fps) ? { height: num(pic.height)!, fps: num(pic.fps)!, own: pic.own === true } : null,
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

const q = (addr: string | null | undefined) => (addr ? `?addr=${encodeURIComponent(addr)}` : "");

export const selfApi = {
  read: (addr?: string | null) => call(`/api/join/self${q(addr)}`),
  code: (addr: string) => call("/api/join/self/code", { addr }),
  end: (addr?: string) => call("/api/join/self/end", addr ? { addr } : {}),
  forget: (id: string) => call("/api/join/self/forget", { id }),
  rename: (id: string, name: string) => call("/api/join/self/rename", { id, name }),
  settings: (b: { start?: boolean; picture?: { height: number; fps: number }; addr?: string }) => call("/api/join/self/settings", b),
};

/** What the engine last said, for every place that shows it; `error`: why the last read failed. */
export const useSelfHost = create<{ view: SelfView | null; error: string | null }>(() => ({ view: null, error: null }));

export function tookSelf(r: SelfReply): void {
  if ("view" in r) useSelfHost.setState({ view: r.view, error: null });
  else useSelfHost.setState({ error: r.error });
}

/** Reads it again every `ms` while the caller shows (`addr`: the console it is about). */
export function useSelfHostPoll(ms: number, addr?: string | null): void {
  useEffect(() => {
    let alive = true;
    let t: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      const r = await selfApi.read(addr);
      if (!alive) return;
      tookSelf(r);
      t = setTimeout(() => void tick(), ms);
    };
    void tick();
    return () => {
      alive = false;
      if (t) clearTimeout(t);
    };
  }, [ms, addr]);
}

/** The device playing now on the console at `host` (any console: no `host`). */
export function deviceOn(v: SelfView | null, host?: string | null): SelfActive | null {
  const a = v?.active;
  if (!a || !a.connected) return null;
  return !host || !a.console || hostOf(a.console) === hostOf(host) ? a : null;
}
