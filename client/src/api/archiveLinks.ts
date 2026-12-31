// The lists of download links the engine works through by itself (`/api/archive-links`,
// engine archive_links.rs): downloads, then unpacks and installs. They belong to the engine, so
// every window, phone and tab sees the same ones, and a reload loses nothing.

import { consoleAddr } from "../lib/addr";
import { ENGINE_TIMEOUT_MS, engineFetch } from "../lib/engineFetch";
import { usePkgStorageStore } from "../lib/pkgStorage";
import { getEngineUrl } from "../state/engine";

export type ArchiveLinkStatus =
  | "waiting"
  | "running"
  | "needs_password"
  | "done"
  | "unverified"
  | "failed"
  | "cancelled";

export interface ArchiveLinkItem {
  id: string;
  /** The file's name, known once its download started. The link itself is never sent. */
  name: string | null;
  path: string | null;
  status: ArchiveLinkStatus;
  written: number;
  total: number;
  error: string | null;
}

export interface ArchiveUnit {
  id: string;
  /** The archive; null for packages that came as links of their own. */
  name: string | null;
  status: ArchiveLinkStatus;
  stage: "" | "unpack" | "check" | "install";
  dest: string | null;
  done_bytes: number;
  total_bytes: number;
  packages: { name: string; status: ArchiveLinkStatus; message: string | null }[];
  error: string | null;
  code: string | null;
}

export interface ArchiveLinkList {
  id: string;
  console: string;
  added_at_ms: number;
  install: boolean;
  state: "running" | "waiting_console" | "needs_password" | "failed" | "cancelled" | "done";
  active: boolean;
  code: string | null;
  /** The first part of the first downloaded archive, to open it by hand. */
  first_archive: string | null;
  links: ArchiveLinkItem[];
  units: ArchiveUnit[];
}

/** An engine from before the routes: it answers 404 for them, as for any route it does not have
 *  (since 11.1.0 with the code `not_found`). A list that is gone has a code of its own. */
export class NoArchiveLinks extends Error {}

async function ask(path: string, body?: unknown): Promise<unknown> {
  const res = await engineFetch(`${getEngineUrl()}/api/archive-links${path}`, {
    timeoutMs: ENGINE_TIMEOUT_MS,
    ...(body === undefined
      ? {}
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const answer = (await res.json().catch(() => null)) as { error?: string; code?: string } | null;
  if (res.ok) return answer;
  const said = answer?.error || `HTTP ${res.status}`;
  if (res.status === 404 && answer?.code !== "no_such_list") throw new NoArchiveLinks(said);
  throw new Error(said);
}

export const archiveLinksApi = {
  async lists(): Promise<ArchiveLinkList[]> {
    const answer = (await ask("")) as { lists?: ArchiveLinkList[] } | null;
    return answer?.lists ?? [];
  },
  /** `drive`: the drive of the PS5 that archives are unpacked to. Left out, it is the one this
   *  console keeps its package copies on (Volumes, "Store package copies here"), and without one
   *  internal storage. The engine uses internal storage while that drive is not there. */
  add: (host: string, links: string[], opts: { install: boolean; insecureTls: boolean; drive?: string | null }) => {
    const drive = opts.drive === undefined ? usePkgStorageStore.getState().defaultFor(host) : opts.drive;
    return ask("", {
      console: consoleAddr(host),
      links,
      install: opts.install,
      insecure_tls: opts.insecureTls,
      ...(drive ? { drive } : {}),
    });
  },
  /** One entry of the list, or all of it. */
  cancel: (list: string, item?: string) => ask(`/${list}/cancel`, { item }),
  retry: (list: string, item?: string) => ask(`/${list}/retry`, { item }),
  /** `remember`: the engine also saves the password with the archive passwords (unless the
   *  archive refuses it), and tries it by itself the next time one is needed. */
  password: (list: string, password: string, remember = false) =>
    ask(`/${list}/password`, { password, ...(remember ? { remember: true } : {}) }),
  remove: (list: string) => ask(`/${list}/remove`, {}),
};
