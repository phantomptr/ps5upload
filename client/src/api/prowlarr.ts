// Prowlarr: search, grab, settings and the watch-folder imports (engine prowlarr/).

import { getEngineUrl } from "../state/engine";
import { ENGINE_LONG_TIMEOUT_MS, engineFetch, type EngineFetchInit } from "../lib/engineFetch";

/** What a finished download that is not a `.pkg` does. */
export type ProwlarrNonPkgAction = "ignore" | "send";

export interface ProwlarrSettings {
  url: string;
  /** Whether an API key is saved. The key itself is never sent back by the engine. */
  has_api_key: boolean;
  /** The folders on the engine's computer (or its mounted shares) the download clients save
   *  grabs into, one per line. Prowlarr decides the client and its category; the connection test
   *  shows both. */
  watch_folder: string;
  /** Install a finished `.pkg` on `default_console` by itself. */
  auto_install: boolean;
  default_console: string;
  non_pkg_action: ProwlarrNonPkgAction;
  /** Where `non_pkg_action: send` uploads files on the console. */
  upload_dest: string;
  min_seeders: number;
  /** Delete a `.pkg` from the watch folder once its install finished (off: keep it, for seeding). */
  delete_after_install: boolean;
  /** Delete an archive's unpacked copy under `.extracted` when all its packages are installed. */
  delete_extracted_after_install: boolean;
}

export interface ProwlarrStatus {
  /** A URL and an API key are saved. */
  configured: boolean;
  /** Configured and a watch folder is set. */
  watching: boolean;
  /** The watch folder exists now (the download client creates it at the first grab). */
  folder_exists: boolean;
  last_scan_ms: number;
  last_error: string | null;
}

export interface ProwlarrView {
  settings: ProwlarrSettings;
  status: ProwlarrStatus;
}

/** A partial change: absent fields stay as they are; `api_key: ""` removes the saved key. */
export interface ProwlarrSettingsPatch {
  url?: string;
  api_key?: string;
  watch_folder?: string;
  auto_install?: boolean;
  default_console?: string;
  non_pkg_action?: ProwlarrNonPkgAction;
  upload_dest?: string;
  min_seeders?: number;
  delete_after_install?: boolean;
  delete_extracted_after_install?: boolean;
}

export interface ProwlarrIndexer {
  id: number;
  name: string;
  enable: boolean;
  protocol: string;
}

export interface ProwlarrDownloadClient {
  id: number;
  name: string;
  enable: boolean;
  implementation: string;
  protocol: string;
  category: string | null;
}

export interface ProwlarrTestResult {
  ok: boolean;
  app_name: string;
  version: string;
  indexers: ProwlarrIndexer[];
  download_clients: ProwlarrDownloadClient[];
  /** What would keep a grab from landing in the folder ps5upload watches. */
  warnings: string[];
}

export interface ProwlarrCategory {
  id: number;
  name: string;
}

/** A search result. Prowlarr's proxy links (which carry the API key) are never sent here. */
export interface ProwlarrRelease {
  guid: string;
  title: string;
  indexer_id: number;
  indexer: string;
  size: number;
  seeders: number | null;
  leechers: number | null;
  publish_date: string | null;
  protocol: string;
  categories: ProwlarrCategory[];
  info_url: string | null;
}

export interface ProwlarrSearchResult {
  releases: ProwlarrRelease[];
  /** All matches after the engine's filters, before `offset` and `limit`. */
  total: number;
}

export interface ProwlarrSearchParams {
  query: string;
  /** Comma-separated ids on the wire; arrays here. */
  categories?: number[];
  indexers?: number[];
  limit?: number;
  offset?: number;
}

export type ProwlarrImportKind = "pkg" | "archive" | "other" | "folder";
export type ProwlarrImportStatus =
  | "ready"
  | "queued"
  | "ignored"
  | "done"
  | "failed"
  | "extracting"
  | "extracted";

/** What a `.pkg` says about the game inside it, read by the engine from its header/SFO. */
export interface ProwlarrPackageInfo {
  /** The game's title; may be empty when the package has none. */
  title: string;
  /** `PPSA01234`, `CUSA12345`; may be empty when unknown. */
  title_id: string;
  /** The version this package brings (e.g. `01.04`), when known. */
  app_ver?: string;
  /** `base`, `patch` (an update) or `dlc`. */
  kind?: string;
  /** `ps5`, `ps4`, or absent when the header does not say. */
  platform?: string;
  content_id?: string;
}

export interface ProwlarrImportItem {
  id: string;
  name: string;
  group: string;
  path: string;
  kind: ProwlarrImportKind;
  size: number;
  modified_ms: number;
  detected_ms: number;
  status: ProwlarrImportStatus;
  console?: string;
  queue_item?: string;
  error?: string;
  /** For a `.pkg`: the game inside it, when the engine could read the header and SFO. */
  package?: ProwlarrPackageInfo;
  /** For an unpacked archive: the folder under `<watch>/.extracted/` it was unpacked into. */
  extracted_to?: string;
  /** While an archive is unpacking: bytes unpacked so far and the unpacked size. */
  progress_done?: number;
  progress_total?: number;
}

/** A release sent to Prowlarr's download client, shown until an import follows it (or a day). */
export interface ProwlarrGrab {
  id: string;
  title: string;
  indexer: string;
  size: number;
  protocol: string;
  guid: string;
  grabbed_ms: number;
}

export interface ProwlarrImports {
  items: ProwlarrImportItem[];
  /** Grabs the download client is still working on (no import has shown up for them yet). */
  grabs?: ProwlarrGrab[];
}

/** Search across indexers and a grab can take a while; the engine waits for Prowlarr. */
const LONG = { timeoutMs: ENGINE_LONG_TIMEOUT_MS };

async function call<T>(path: string, init?: EngineFetchInit): Promise<T> {
  const res = await engineFetch(`${getEngineUrl()}/api/prowlarr${path}`, {
    ...init,
    headers: init?.body ? { "content-type": "application/json" } : undefined,
  });
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    throw new Error((body as { error?: string } | null)?.error ?? `HTTP ${res.status}`);
  }
  return body as T;
}

export const prowlarrApi = {
  settings: () => call<ProwlarrView>("/settings"),
  setSettings: (patch: ProwlarrSettingsPatch) =>
    call<ProwlarrView>("/settings", { method: "PUT", body: JSON.stringify(patch) }),
  /** Test the connection with the saved settings, or with values typed but not saved yet. */
  test: (unsaved?: { url?: string; api_key?: string }) =>
    call<ProwlarrTestResult>("/test", { ...LONG, method: "POST", body: JSON.stringify(unsaved ?? {}) }),
  search: (params: ProwlarrSearchParams) => {
    const qs = new URLSearchParams();
    qs.set("query", params.query);
    if (params.categories && params.categories.length > 0) qs.set("categories", params.categories.join(","));
    if (params.indexers && params.indexers.length > 0) qs.set("indexers", params.indexers.join(","));
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.offset !== undefined) qs.set("offset", String(params.offset));
    return call<ProwlarrSearchResult>(`/search?${qs.toString()}`, LONG);
  },
  grab: (release: Pick<ProwlarrRelease, "indexer_id" | "guid" | "title" | "indexer" | "size" | "protocol">) =>
    call<{ ok: boolean }>("/grab", {
      ...LONG,
      method: "POST",
      body: JSON.stringify({
        indexer_id: release.indexer_id,
        guid: release.guid,
        title: release.title,
        indexer: release.indexer,
        size: release.size,
        protocol: release.protocol,
      }),
    }),
  imports: () => call<ProwlarrImports>("/imports"),
  scan: () => call<ProwlarrImports>("/imports/scan", { ...LONG, method: "POST" }),
  runImport: (id: string, options?: { console?: string; dest?: string; password?: string }) =>
    call<{ ok: boolean; item: ProwlarrImportItem }>(
      `/imports/${encodeURIComponent(id)}/run`,
      { ...LONG, method: "POST", body: JSON.stringify(options ?? {}) },
    ),
  /** Forget an import, optionally deleting its file or folder inside the watch folder too. */
  removeImport: (id: string, deleteFiles: boolean) =>
    call<{ ok: boolean; id: string }>(
      `/imports/${encodeURIComponent(id)}/remove`,
      { ...LONG, method: "POST", body: JSON.stringify({ delete_files: deleteFiles }) },
    ),
  /** Delete the unpacked .extracted copies of archives whose packages are all finished. */
  cleanupUnpacked: () =>
    call<{ ok: boolean; removed: number }>("/cleanup", { ...LONG, method: "POST" }),
};
