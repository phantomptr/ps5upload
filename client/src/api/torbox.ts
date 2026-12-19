// TorBox, through the engine on this computer (`/api/torbox/*`). The engine keeps the key;
// the app only sees the sign-in code, the library and a direct link for one file.

import { getEngineUrl } from "../state/engine";

export type TorboxKind = "torrents" | "webdl" | "usenet";

export interface TorboxSignIn {
  user_code: string;
  verify_url: string;
  expires_in: number;
  interval: number;
}

export type TorboxPoll = "pending" | "slow_down" | "expired" | "denied" | "signed_in";

export interface TorboxFile {
  id: number;
  name: string;
  size: number;
}

export interface TorboxItem {
  id: number;
  name: string;
  size: number;
  finished: boolean;
  files: TorboxFile[];
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** The engine's sentence for a failed call, or a plain one when it sent none. */
async function failure(res: Response): Promise<Error> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  const message = typeof body?.error === "string" && body.error ? body.error : `HTTP ${res.status}`;
  return new Error(message);
}

async function call<T>(
  path: string,
  init: RequestInit = {},
  fetchImpl: Fetch = (i, o) => fetch(i, o),
): Promise<T> {
  const res = await fetchImpl(`${getEngineUrl()}/api/torbox${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  if (!res.ok) throw await failure(res);
  return (await res.json()) as T;
}

export const torboxStatus = (f?: Fetch) => call<{ signed_in: boolean }>("/status", {}, f);

export const torboxSignInStart = (f?: Fetch) =>
  call<TorboxSignIn>("/signin/start", { method: "POST" }, f);

export const torboxSignInPoll = (f?: Fetch) =>
  call<{ status: TorboxPoll }>("/signin/poll", { method: "POST" }, f);

export const torboxSignOut = (f?: Fetch) => call<{ signed_in: boolean }>("/signout", { method: "POST" }, f);

export const torboxLibrary = (kind: TorboxKind, offset = 0, f?: Fetch) =>
  call<{ items: TorboxItem[] }>(`/library?kind=${kind}&offset=${offset}`, {}, f).then((r) => r.items);

export const torboxLink = (
  kind: TorboxKind,
  itemId: number,
  fileId: number,
  f?: Fetch,
) =>
  call<{ url: string }>(
    "/link",
    { method: "POST", body: JSON.stringify({ kind, item_id: itemId, file_id: fileId }) },
    f,
  ).then((r) => r.url);

/** Only a package installs on the console from a link; other files are listed but not sent. */
export function isPackageFile(name: string): boolean {
  return name.toLowerCase().endsWith(".pkg");
}
