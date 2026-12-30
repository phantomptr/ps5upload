// The lists of download links the engine works through by itself (`/api/archive-links`,
// engine archive_links.rs): downloads, then unpacks and installs. They belong to the engine, so
// every window, phone and tab sees the same ones, and a reload loses nothing.

import { consoleAddr } from "../lib/addr";
import { ENGINE_TIMEOUT_MS, engineFetch } from "../lib/engineFetch";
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

/** An engine from before the route. */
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
  if (res.status === 404 && answer?.code !== "not_found") throw new NoArchiveLinks(`HTTP ${res.status}`);
  throw new Error(answer?.error || `HTTP ${res.status}`);
}

export const archiveLinksApi = {
  async lists(): Promise<ArchiveLinkList[]> {
    const answer = (await ask("")) as { lists?: ArchiveLinkList[] } | null;
    return answer?.lists ?? [];
  },
  add: (host: string, links: string[], opts: { install: boolean; insecureTls: boolean }) =>
    ask("", { console: consoleAddr(host), links, install: opts.install, insecure_tls: opts.insecureTls }),
  /** One entry of the list, or all of it. */
  cancel: (list: string, item?: string) => ask(`/${list}/cancel`, { item }),
  retry: (list: string, item?: string) => ask(`/${list}/retry`, { item }),
  password: (list: string, password: string) => ask(`/${list}/password`, { password }),
  remove: (list: string) => ask(`/${list}/remove`, {}),
};
