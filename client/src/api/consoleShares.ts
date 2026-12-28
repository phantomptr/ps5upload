// The console's own saved network shares (#498, engine /api/ps5/console-shares): the list
// PS5Upload Minion browses in Files and scans for its game Library. They live on the console;
// the PC adds, edits and removes them here. The console signs in to a share before it saves it.
// A plain fetch against the engine origin, so the desktop app and the web UI take the same path.

import { getEngineUrl } from "../state/engine";
import { consoleAddr } from "../lib/addr";

/** The kinds of server a console can keep. */
export type ConsoleShareProto = "smb" | "ftp" | "ftps" | "webdav" | "webdavs" | "sftp";
export const CONSOLE_SHARE_PROTOS: readonly ConsoleShareProto[] = ["smb", "ftp", "ftps", "webdav", "webdavs", "sftp"];

export interface ConsoleShare {
  id: string;
  name: string;
  /** "smb" from a helper older than FTP and WebDAV. */
  proto: ConsoleShareProto;
  host: string;
  port: number;
  share: string;
  user: string;
  domain: string;
  start_path: string;
  /** WebDAV: the DAV folder on the server. */
  base: string;
  /** FTP: paths from the server's "/" rather than the folder it signs in to. */
  from_root: boolean;
  /** FTPS / WebDAV over https: the trusted certificate fingerprint; SFTP: the server key's; "" none. */
  host_key: string;
  /** WebDAV: the saved User-Agent ("" = the helper's default ps5upload); absent from an older helper. */
  user_agent?: string;
  has_password: boolean;
  /** SFTP: a private key is saved on the console (never sent back). */
  has_key?: boolean;
}

export interface ConsoleShareInput {
  /** Absent: a new share. */
  id?: string;
  name: string;
  /** Left out for an older helper (SMB only): it must never be sent one. */
  proto?: ConsoleShareProto;
  /** An address as typed: "nas", "192.168.1.10:445", "smb://nas/Share/folder", "ftps://nas/games". */
  server: string;
  /** Overrides a port in the server text. */
  port?: number;
  share: string;
  user: string;
  /** Absent when editing: the console keeps the saved one. */
  password?: string;
  domain: string;
  start_path: string;
  /** FTP / FTPS / SFTP only. */
  from_root?: boolean;
  /** The certificate (SFTP: server key) fingerprint the user trusted (absent when editing: the saved one stays). */
  host_key?: string;
  /** WebDAV only: the trimmed User-Agent to send; "" clears it back to the default (ps5upload). */
  user_agent?: string;
  /** SFTP: a private key's text (absent when editing: the saved one stays). */
  ssh_key?: string;
}

/** The certificate a TLS server showed when it is not the trusted one (409 host_key_*). */
export interface ConsoleHostKey {
  fingerprint: string;
  subject: string;
  issuer: string;
  /** Unix seconds; 0 when not sent. */
  not_after: number;
}

/** A refusal: `reason` is the helper's token (smb_auth, smb_unreachable, unsupported, ...). */
export class ConsoleShareError extends Error {
  readonly reason: string;
  /** With host_key_unknown / host_key_changed: the certificate the server shows. */
  readonly hostKey: ConsoleHostKey | null;
  constructor(message: string, reason: string, hostKey: ConsoleHostKey | null = null) {
    super(message);
    this.name = "ConsoleShareError";
    this.reason = reason;
    this.hostKey = hostKey;
  }
}

function hostKeyOf(body: Record<string, unknown>): ConsoleHostKey | null {
  if (typeof body.fingerprint !== "string" || !body.fingerprint) return null;
  return {
    fingerprint: body.fingerprint,
    subject: typeof body.subject === "string" ? body.subject : "",
    issuer: typeof body.issuer === "string" ? body.issuer : "",
    not_after: typeof body.not_after === "number" ? body.not_after : 0,
  };
}

/** A save signs in to the server through the console first. */
const SAVE_TIMEOUT_MS = 60_000;

async function engineJson(route: string, init?: RequestInit, timeoutMs = 20_000): Promise<Record<string, unknown>> {
  const res = await fetch(`${getEngineUrl()}${route}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new ConsoleShareError(
      typeof body.error === "string" && body.error ? body.error : `request failed (${res.status})`,
      typeof body.reason === "string" ? body.reason : "failed",
      hostKeyOf(body),
    );
  }
  return body;
}

const post = (route: string, body: object, timeoutMs?: number) =>
  engineJson(
    route,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
    timeoutMs,
  );

function toShare(v: unknown): ConsoleShare | null {
  if (!v || typeof v !== "object") return null;
  const s = v as Record<string, unknown>;
  if (typeof s.id !== "string" || typeof s.host !== "string" || typeof s.share !== "string") return null;
  const proto = CONSOLE_SHARE_PROTOS.includes(s.proto as ConsoleShareProto) ? (s.proto as ConsoleShareProto) : "smb";
  return {
    id: s.id,
    name: typeof s.name === "string" ? s.name : s.share,
    proto,
    host: s.host,
    port: typeof s.port === "number" ? s.port : 445,
    share: s.share,
    user: typeof s.user === "string" ? s.user : "",
    domain: typeof s.domain === "string" ? s.domain : "",
    start_path: typeof s.start_path === "string" ? s.start_path : "",
    base: typeof s.base === "string" ? s.base : "",
    from_root: s.from_root === true,
    host_key: typeof s.host_key === "string" ? s.host_key : "",
    // Only WebDAV uses a User-Agent; an older helper omits it ("" = the default).
    user_agent: proto === "webdav" || proto === "webdavs" ? (typeof s.user_agent === "string" ? s.user_agent : "") : "",
    has_password: s.has_password === true,
    has_key: s.has_key === true,
  };
}

export interface ConsoleSharesInfo {
  shares: ConsoleShare[];
  /** The kinds the console's helper can save; null for a helper older than FTP and WebDAV (SMB only). */
  protocols: ConsoleShareProto[] | null;
}

/** The console's servers and the kinds it can save; null when its helper is older than this feature. */
export async function listConsoleSharesInfo(host: string): Promise<ConsoleSharesInfo | null> {
  try {
    const b = await engineJson(`/api/ps5/console-shares?addr=${encodeURIComponent(consoleAddr(host))}`);
    const shares = Array.isArray(b.shares) ? b.shares.map(toShare).filter((s): s is ConsoleShare => s !== null) : [];
    const listed = b.protocols;
    const protocols = Array.isArray(listed) ? CONSOLE_SHARE_PROTOS.filter((p) => (listed as unknown[]).includes(p)) : null;
    return { shares, protocols };
  } catch (e) {
    if (e instanceof ConsoleShareError && e.reason === "unsupported") return null;
    throw e;
  }
}

/** The console's shares; null when its helper is older than this feature. */
export async function listConsoleShares(host: string): Promise<ConsoleShare[] | null> {
  return (await listConsoleSharesInfo(host))?.shares ?? null;
}

export async function saveConsoleShare(host: string, input: ConsoleShareInput): Promise<ConsoleShare> {
  const b = await post("/api/ps5/console-shares/save", { addr: consoleAddr(host), ...input }, SAVE_TIMEOUT_MS);
  const s = toShare(b.share);
  if (!s) throw new ConsoleShareError("Invalid reply from the console", "bad_reply");
  return s;
}

export async function removeConsoleShare(host: string, id: string): Promise<void> {
  await post("/api/ps5/console-shares/remove", { addr: consoleAddr(host), id });
}
