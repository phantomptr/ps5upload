// The engine's /api/remote/* routes: saved servers and what is on them. Called with fetch
// against the engine URL, so the desktop app, Android and the web build share one path.

import { getEngineUrl } from "../state/engine";
import { ENGINE_TIMEOUT_MS, engineFetch } from "../lib/engineFetch";

/** The cloud drives, all read only. */
export type CloudProtocol = "gdrive" | "onedrive" | "baidu" | "dropbox";

export type Protocol = "smb" | "ftp" | "ftps" | "sftp" | "webdav" | "webdavs" | "nfs" | CloudProtocol;

/** One cloud drive this engine knows (`GET /api/remote/cloud`). */
export interface CloudService {
  id: CloudProtocol;
  /** The service's own name, the same in every language. */
  name: string;
  /** false: not offered in this version (Dropbox until PS5Upload has an app there). */
  available: boolean;
  /** What the person brings from the service's console: nothing, an ID, or an ID and a secret. */
  key: "none" | "id" | "id_and_secret";
  /** browser: opens a page that comes back by itself, or its address is pasted; code: a code to type
   *  on a page; qr: the same with a QR code that already holds the code; paste: the page shows a
   *  code to paste here. */
  sign_in: "browser" | "code" | "qr" | "paste";
  /** Baidu: only the app's own folder can be opened, so the app's name goes in `share`. */
  app_folder: boolean;
}

/** A cloud connection's sign-in. */
export interface CloudState {
  /** none: never signed in, or signed out here; again: it expired or was withdrawn. */
  sign_in: "none" | "ok" | "again";
  /** Whom it is signed in as, when the service told. */
  account: string | null;
}

/** A sign-in under way (`/api/remote/connections/{id}/sign-in`). */
export type SignIn =
  | { status: "none" }
  | {
      status: "waiting";
      kind: CloudService["sign_in"];
      /** The page to open. */
      url: string;
      /** What to type there; empty for browser and paste. */
      user_code: string;
      /** What a QR code should hold; empty for browser and paste. */
      qr: string;
      /** Whether `finishSignIn` takes something pasted. */
      paste: boolean;
      /** Seconds left. */
      expires_in: number;
    }
  | { status: "done"; account: string | null }
  | {
      status: "denied" | "expired" | "failed";
      code: RemoteErrorCode;
      error: string;
      /** What to do about it, where the engine has a word on that. Missing from an older engine. */
      hint?: string | null;
    };

/** What went wrong, for the UI's own words; `error` says the same in English. */
export type RemoteErrorCode =
  // every kind of server
  | "auth_failed"
  | "host_key"
  | "not_reachable"
  | "not_found"
  | "exists"
  | "bad_path"
  | "unsupported"
  | "unknown_connection"
  | "io"
  // cloud drives
  | "not_signed_in"
  | "signed_out"
  | "denied"
  | "expired"
  | "wrong_address"
  | "code_used"
  | "permission_missing"
  | "key_missing"
  | "bad_key"
  | "redirect_mismatch"
  | "public_client_off"
  | "account_types"
  | "api_off"
  | "rate_limited"
  | "quota"
  | "app_users"
  | "app_folder_missing"
  | "outside_app_folder"
  | "no_download"
  | "harmful"
  | "service_trouble"
  | "refused"
  | "read_only"
  | "unavailable";

export interface Connection {
  id: string;
  name: string;
  protocol: Protocol;
  host: string;
  port: number;
  share: string;
  user: string;
  start_path: string;
  /** SFTP/FTP: paths are the server's own, from its "/"; without it (saved before 9.11) they are
   *  under the folder the server signs in to. */
  from_root?: boolean;
  host_key: string | null;
  /** WebDAV over HTTPS: the server's self-signed certificate is accepted unverified. */
  insecure_tls?: boolean;
  /** WebDAV: User-Agent for every request on this connection; absent/blank uses ps5upload. */
  user_agent?: string;
  has_secret: boolean;
  /** Cloud drives only. There `user` is the person's client ID (empty where none is needed), `share`
   *  Baidu's app name, and `host` empty. */
  cloud?: CloudState;
}

export interface ConnectionInput {
  name: string;
  protocol: Protocol;
  /** The server's address. A cloud drive has none: empty, or left out. */
  host: string;
  port: number;
  share?: string;
  user?: string;
  start_path?: string;
  from_root?: boolean;
  insecure_tls?: boolean;
  /** WebDAV only. An explicit empty string resets a saved connection to its default. */
  user_agent?: string;
}

export interface SecretInput {
  password?: string;
  key_pem?: string;
  key_passphrase?: string;
  /** Cloud drives whose `key` is id_and_secret. Left out on an edit, the saved one stays. */
  client_secret?: string;
}

export interface RemoteEntry {
  name: string;
  is_dir: boolean;
  size: number;
  mtime: number | null;
}

export interface RemoteFailure {
  error: string;
  /** Missing from an older engine. */
  code?: RemoteErrorCode;
  hint?: string | null;
  host_key?: string | null;
}

export type TestResult = { ok: true } | ({ ok: false } & RemoteFailure);

/** An unsaved form; `id` (editing) lets the engine borrow the saved secret when none is typed. */
export type FormBody = { id?: string; connection: ConnectionInput } & SecretInput;

/** A failed call, carrying the engine's plain-language hint when it has one. */
export class RemoteApiError extends Error {
  hint?: string;
  hostKey?: string;
  code?: RemoteErrorCode;
  constructor(message: string, hint?: string | null, hostKey?: string | null, code?: RemoteErrorCode) {
    super(message);
    this.code = code;
    this.hint = hint ?? undefined;
    this.hostKey = hostKey ?? undefined;
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  // A NAS can take its time to answer, and the engine retries a connection before it gives up.
  const res = await engineFetch(`${getEngineUrl()}/api/remote${path}`, {
    timeoutMs: 2 * ENGINE_TIMEOUT_MS,
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* a non-JSON error body is reported by its text below */
  }
  if (!res.ok) {
    const f = (json ?? {}) as Partial<RemoteFailure>;
    throw new RemoteApiError(f.error ?? (text || `HTTP ${res.status}`), f.hint, f.host_key, f.code);
  }
  return json as T;
}

const idPath = (id: string) => `/connections/${encodeURIComponent(id)}`;

export const remoteApi = {
  async list(): Promise<Connection[]> {
    return (await call<{ connections?: Connection[] }>("GET", "/connections")).connections ?? [];
  },
  add(c: ConnectionInput, s: SecretInput = {}): Promise<Connection> {
    return call("POST", "/connections", { connection: c, ...s });
  },
  update(id: string, c: ConnectionInput, s: SecretInput = {}): Promise<Connection> {
    return call("PUT", idPath(id), { connection: c, ...s });
  },
  async remove(id: string): Promise<void> {
    await call("DELETE", idPath(id));
  },
  test(idOrForm: string | FormBody): Promise<TestResult> {
    return typeof idOrForm === "string"
      ? call("POST", `${idPath(idOrForm)}/test`)
      : call("POST", "/test", idOrForm);
  },
  async shares(idOrForm: string | FormBody): Promise<{ name: string; comment: string }[]> {
    const r =
      typeof idOrForm === "string"
        ? await call<{ shares: { name: string; comment: string }[] }>("GET", `${idPath(idOrForm)}/shares`)
        : await call<{ shares: { name: string; comment: string }[] }>("POST", "/shares", idOrForm);
    return r.shares;
  },
  /** `refresh`: Baidu's listings are kept for 10 minutes (it allows few requests); this asks anew. */
  listDir(
    path: string,
    cursor?: string,
    refresh?: boolean,
  ): Promise<{ entries: RemoteEntry[]; next_cursor: string | null }> {
    return call("POST", "/list", { path, cursor: cursor ?? null, ...(refresh ? { refresh } : {}) });
  },
  async cloudServices(): Promise<CloudService[]> {
    return (await call<{ services?: CloudService[] }>("GET", "/cloud")).services ?? [];
  },
  /** Starts a sign-in on a saved cloud connection, in the place of one under way. `doneText` is what
   *  the browser's tab says at the end, `failedText` what it says when the sign-in was not completed. */
  startSignIn(id: string, doneText?: string, failedText?: string): Promise<SignIn> {
    return call("POST", `${idPath(id)}/sign-in`, { done_text: doneText ?? "", failed_text: failedText ?? "" });
  },
  signInStatus(id: string): Promise<SignIn> {
    return call("GET", `${idPath(id)}/sign-in`);
  },
  async cancelSignIn(id: string): Promise<void> {
    await call("DELETE", `${idPath(id)}/sign-in`);
  },
  /** The address the browser stopped at, or the code the page shows. */
  finishSignIn(id: string, pasted: string): Promise<SignIn> {
    return call("POST", `${idPath(id)}/sign-in/finish`, { pasted });
  },
  signOut(id: string): Promise<Connection> {
    return call("POST", `${idPath(id)}/sign-out`);
  },
  fetch(path: string, destDir?: string): Promise<{ job_id: string }> {
    return call("POST", "/fetch", { path, dest_dir: destDir ?? null });
  },
  async cleanupFetched(dest: string): Promise<void> {
    await call("POST", "/fetch/cleanup", { dest });
  },
  /** What a game folder on a server is, read from its metadata files only. */
  async inspectFolder(
    path: string,
  ): Promise<import("./ps5").FolderInspection> {
    const r = await call<
      { ok: boolean } & Partial<RemoteFailure> & import("./ps5").FolderInspection
    >(
      "POST",
      "/inspect-folder",
      { path },
    );
    if (!r.ok) throw new RemoteApiError(r.error ?? "Could not read that folder.", r.hint, r.host_key, r.code);
    return { result: r.result, wrapped_hint: r.wrapped_hint };
  },
  async acceptHostKey(id: string, fingerprint: string): Promise<void> {
    await call("POST", `${idPath(id)}/host-key`, { fingerprint });
  },
};
