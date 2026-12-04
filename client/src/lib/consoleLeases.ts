/**
 * The console's lease table as the apps and Minion read it (payload/include/leases.h): who uses
 * what on a PS5, and the words for it. Pure: no state, no fetch, no translator of its own, so the
 * desktop and phone app and the console page share it.
 *
 * Keys: `slot:install`, `title:PPSA01234`, `path:/abs`, `share:smb://host/share/path`,
 * `drive:/mnt/usb0`. Two keys overlap when they are equal, or for paths, drives and shares when
 * one lies inside the other (either way). Paths on /mnt/usbN and /mnt/extN compare without case
 * (exFAT), shares always do.
 */

/** One lease (leases.h "L"). */
export interface Lease {
  id: number;
  key: string;
  /** read | write | change | exclusive */
  mode: string;
  /** minion | app | engine_queue | api | mcp | helper */
  surface: string;
  /** The 64-hex device key, or "console" for Minion and the helper's own work. */
  device: string;
  device_name: string;
  client: string;
  job: string;
  /** What it does, already in the holder's language ("Installing Astro Bot"). */
  label: string;
  implicit: boolean;
  until: number;
  file: boolean;
}

/** A refusal or a warning (leases.h "C" / "W"). */
export interface LeaseHit {
  token: string;
  key: string;
  mode?: string;
  id?: number;
  implicit?: boolean;
  surface?: string;
  device?: string;
  device_name: string;
  label: string;
  /** The plain English text: what to show when nothing better is known. */
  message: string;
}

/** The device name of Minion's and the helper's own work. */
export const CONSOLE_DEVICE = "console";
/** How the helper names the console in its English messages. */
const CONSOLE_NAME_EN = "This PS5";
/** The helper's English stand-ins for a device it has no name for (leases.c "Another device",
 *  mesh.c shown_name "A device"): shown in the user's language instead. */
const UNNAMED_EN = new Set(["Another device", "A device"]);

/** A translator: key and values (the English is in en.ts). */
export type LeaseTr = (key: string, vars: Record<string, string | number>) => string;

/** Whose work is "ours": the device (mesh `you`, or "console" in Minion) and this window. */
export interface LeaseSelf {
  device?: string | null;
  client?: string | null;
}

const CASE_FREE_DRIVE = /^\/mnt\/(usb|ext)\d+(\/|$)/i;

function cleanPath(v: string): string {
  let p = v.replace(/\/{2,}/g, "/");
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return CASE_FREE_DRIVE.test(p) ? p.toLowerCase() : p;
}

/** A key as the helper compares it. */
export function canonLeaseKey(key: string): string {
  const i = key.indexOf(":");
  if (i < 0) return key;
  const kind = key.slice(0, i).toLowerCase();
  const v = key.slice(i + 1);
  switch (kind) {
    case "path":
    case "drive":
      return `${kind}:${cleanPath(v)}`;
    case "share": {
      const m = /^([a-z]+:\/\/)(.*)$/i.exec(v);
      const rest = (m ? m[2] : v).replace(/\/{2,}/g, "/").replace(/\/+$/, "");
      return `share:${((m ? m[1] : "") + rest).toLowerCase()}`;
    }
    case "title":
      return `title:${v.toUpperCase()}`;
    default:
      return `${kind}:${v}`;
  }
}

/** `a` is `b` or lies inside it. */
function within(a: string, b: string): boolean {
  if (a === b) return true;
  return a.startsWith(b.endsWith("/") ? b : `${b}/`);
}

function split(key: string): [string, string] {
  const c = canonLeaseKey(key);
  const i = c.indexOf(":");
  return i < 0 ? [c, ""] : [c.slice(0, i), c.slice(i + 1)];
}

/** Whether two keys name overlapping things (leases.h "Two keys overlap when"). */
export function leaseKeysOverlap(a: string, b: string): boolean {
  const [ka, va] = split(a);
  const [kb, vb] = split(b);
  const onDisk = (k: string) => k === "path" || k === "drive";
  if (onDisk(ka) && onDisk(kb)) {
    if (ka === "drive" && kb === "path") return within(vb, va);
    if (kb === "drive" && ka === "path") return within(va, vb);
    return within(va, vb) || within(vb, va);
  }
  if (ka !== kb) return false;
  if (ka === "share") return within(va, vb) || within(vb, va);
  return va === vb;
}

/** Whether a path or share lease covers `path` itself or something inside it (not a folder above
 *  it): what a badge on that entry means. */
export function leaseInside(leaseKey: string, path: string): boolean {
  const [kl, vl] = split(leaseKey);
  const [kp, vp] = split(pathLeaseKey(path));
  if (kl !== kp) return false;
  return within(vl, vp);
}

/** The key of a console path (or of a share path, `smb://...`). */
export function pathLeaseKey(path: string): string {
  return /^[a-z]+:\/\//i.test(path) ? `share:${path}` : `path:${path}`;
}

/** Someone else's lease: another device, or (without a device to compare) another window. Work the
 *  helper derives by itself counts as another holder only when it is another device's. */
export function heldByOther(l: Pick<Lease, "device" | "client">, self: LeaseSelf): boolean {
  if (self.device) return l.device.toLowerCase() !== self.device.toLowerCase();
  if (self.client && l.client) return l.client !== self.client;
  return true;
}

/** The other holders' leases that touch `path` (the path itself, a folder above it, or something
 *  inside it). */
export function leasesTouching(leases: readonly Lease[], path: string, self: LeaseSelf): Lease[] {
  if (!path) return [];
  const key = pathLeaseKey(path);
  return leases.filter((l) => heldByOther(l, self) && leaseKeysOverlap(l.key, key));
}

/** Who else holds the install slot, if anyone. */
export function installSlotHolder(leases: readonly Lease[], self: LeaseSelf): Lease | null {
  return leases.find((l) => canonLeaseKey(l.key) === "slot:install" && heldByOther(l, self)) ?? null;
}

/** Title id (upper case) -> the lease on it, for every title someone else is installing or changing. */
export function titleHolders(leases: readonly Lease[], self: LeaseSelf): Map<string, Lease> {
  const out = new Map<string, Lease>();
  for (const l of leases) {
    const [k, v] = split(l.key);
    if (k === "title" && v && heldByOther(l, self) && !out.has(v)) out.set(v, l);
  }
  return out;
}

/** The name a person reads: "This PS5" for the console's own work, else the device's name. */
export function leaseDeviceName(x: { device?: string; device_name?: string }, tr: LeaseTr): string {
  const name = (x.device_name ?? "").trim();
  if (x.device === CONSOLE_DEVICE || (!x.device && name === CONSOLE_NAME_EN)) return tr("cw_lease_this_ps5", {});
  if (!name || UNNAMED_EN.has(name)) return tr("cw_lease_another_device", {});
  return name;
}

/** A device name the helper sent on its own (install lock holder, a job's device, "busy_by"), in
 *  the user's words: "This PS5", "Another device", or the name as it is. */
export function deviceNameText(name: string, tr: LeaseTr): string {
  return leaseDeviceName({ device_name: name }, tr);
}

/** Who holds something, as the desktop and phone apps name them: "The PS5's own page" for
 *  Minion, "This PS5" for the console's own work, "PS5Upload on <device>" for an app, engine,
 *  queue, API or MCP on another device. */
export function leaseHolderName(x: { surface?: string; device?: string; device_name?: string }, tr: LeaseTr): string {
  const surface = (x.surface ?? "").trim();
  if (surface === "minion") return tr("lease_who_page", {});
  const name = (x.device_name ?? "").trim();
  if (x.device === CONSOLE_DEVICE || (!x.device && name === CONSOLE_NAME_EN)) return tr("cw_lease_this_ps5", {});
  if (!name || UNNAMED_EN.has(name)) return tr("lease_who_app_unnamed", {});
  return tr("lease_who_app", { device: name });
}

/** Why an install was refused because someone else holds the console's installer or the game
 *  (`install_busy`, `title_busy`), naming them in the user's words. */
export function installBusyText(hit: LeaseHit, tr: LeaseTr): string {
  const who = leaseHolderName(hit, tr);
  const what = (hit.label ?? "").trim();
  if (hit.token === "title_busy") return tr("pkg.reason.title_busy_by", { who });
  return what ? tr("pkg.reason.busy_by_doing", { who, what }) : tr("pkg.reason.busy_by", { who });
}

/** The last part of a key's path ("path:/data/games/X/" -> "X"). */
export function leaseKeyName(key: string): string {
  const i = key.indexOf(":");
  const v = (i < 0 ? key : key.slice(i + 1)).replace(/\/+$/, "");
  return v.split("/").pop() || v;
}

/** Token -> its words (en.ts holds the English). */
const HIT_WORDS: Record<string, string> = {
  install_busy: "cw_lease_install_busy",
  title_busy: "cw_lease_title_busy",
  path_writing: "cw_lease_path_writing",
  path_reading: "cw_lease_path_reading",
  path_changing: "cw_lease_path_changing",
  drive_busy: "cw_lease_drive_busy",
  also_writing: "cw_lease_also_writing",
  still_arriving: "cw_lease_still_arriving",
  slot_busy: "cw_lease_busy",
  share_busy: "cw_lease_busy",
};

/** The words for a refusal or a warning, in the user's language. `name` names the item the user
 *  acted on (else the last part of the key). A token this app does not know: the helper's own
 *  English message. */
export function leaseHitText(hit: LeaseHit, tr: LeaseTr, name?: string): string {
  const device = leaseDeviceName(hit, tr);
  const what = (hit.label ?? "").trim();
  const vars = { device, name: name || leaseKeyName(hit.key), what };
  if (hit.token === "install_busy" && what) return tr("cw_lease_install_busy_doing", vars);
  const key = HIT_WORDS[hit.token];
  return key ? tr(key, vars) : hit.message || tr("cw_lease_busy", vars);
}

const REFUSAL_TOKENS = [
  "install_busy",
  "title_busy",
  "path_writing",
  "path_reading",
  "path_changing",
  "slot_busy",
  "drive_busy",
  "share_busy",
] as const;

const REFUSAL_RE = new RegExp(`\\b(${REFUSAL_TOKENS.join("|")}): ([^\\n]+)`);

/** What the helper's English message says, read back (payload src/leases.c lease_message). */
const MESSAGE_SHAPES: Record<string, { re: RegExp; device: number; name?: number; label?: number }> = {
  install_busy: { re: /^(.+?) is installing on this PS5(?: \((.*)\))?\. Try again when it's done\./, device: 1, label: 2 },
  title_busy: { re: /^This game is already being installed or changed \(by (.+?)(?:: (.*))?\)\./, device: 1, label: 2 },
  path_writing: { re: /^(.*) is still being copied to the PS5 from (.+?)\. Stop that copy first/, device: 2, name: 1 },
  path_reading: { re: /^(.+?) is using (.+?) right now(?:: (.*))?\. You can move or delete it after that\./, device: 1, name: 2, label: 3 },
  path_changing: { re: /^(.+?) is moving or deleting (.+) right now\./, device: 1, name: 2 },
  drive_busy: { re: /^(.+?) is using this drive right now(?:: (.*))?\./, device: 1, label: 2 },
  slot_busy: { re: /^(.+?) is using this right now(?:: (.*))?\./, device: 1, label: 2 },
  share_busy: { re: /^(.+?) is using this right now(?:: (.*))?\./, device: 1, label: 2 },
};

/** A refusal the helper sent as an error text ("path_writing: X is still being copied ..."),
 *  wherever it sits in a longer error; null when the text is no such refusal. */
export function parseLeaseRefusal(raw: string): (LeaseHit & { name: string }) | null {
  const m = REFUSAL_RE.exec(raw ?? "");
  if (!m) return null;
  const token = m[1];
  const message = m[2].trim();
  const shape = MESSAGE_SHAPES[token];
  const s = shape?.re.exec(message);
  const device_name = s?.[shape.device]?.trim() ?? "";
  return {
    token,
    key: "",
    message,
    device_name,
    ...(device_name === CONSOLE_NAME_EN ? { device: CONSOLE_DEVICE } : {}),
    label: (shape?.label ? s?.[shape.label] : "")?.trim() ?? "",
    name: (shape?.name ? s?.[shape.name] : "")?.trim() ?? "",
  };
}

/** A refusal error text in the user's language: the localized words when the message could be read
 *  back, the helper's English message otherwise; null when `raw` is no refusal. */
export function leaseRefusalText(raw: string, tr: LeaseTr): string | null {
  const hit = parseLeaseRefusal(raw);
  if (!hit) return null;
  if (!hit.device_name) return hit.message;
  return leaseHitText(hit, tr, hit.name || undefined);
}

/** Reads a lease list however odd: anything not shaped like a lease is left out. */
export function parseLeases(v: unknown): Lease[] {
  if (!Array.isArray(v)) return [];
  const str = (x: unknown) => (typeof x === "string" ? x : "");
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
  return v
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof (x as { key?: unknown }).key === "string")
    .map((x) => ({
      id: num(x.id),
      key: str(x.key),
      mode: str(x.mode),
      surface: str(x.surface),
      device: str(x.device),
      device_name: str(x.device_name),
      client: str(x.client),
      job: str(x.job),
      label: str(x.label),
      implicit: x.implicit === true,
      until: num(x.until),
      file: x.file === true,
    }));
}
