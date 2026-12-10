// The catalogue's payloads: their releases, and downloading one, through the engine's
// /api/payloads/{id} routes (core payload_library/downloads.rs). Plain fetches against the engine,
// so the desktop app, the phones and the browser build take the same path.

import { isTauriEnv } from "../lib/tauriEnv";
import { engineIsOnThisDevice } from "../state/engine";
import { payloadCall } from "./payloadSources";

export interface PayloadVersion {
  tag: string;
  name: string;
  published_at: string;
  html_url: string;
  prerelease: boolean;
  /** Its payload files, the usual one first. */
  files: Array<{ name: string; size: number }>;
}

export interface DownloadedPayload {
  version: string;
  path: string;
  file_name: string;
  sha256: string;
  /** "matched" (against the release's checksum file) or "none". */
  checksum: string;
  /** The version it replaced here; "" for a first download. */
  replaced: string;
}

/** Whether a download lands where this app reads its payloads: not in the desktop or phone app set
 *  to another computer's engine, which lists and sends this device's own. */
export const downloadsHere = (): boolean => !isTauriEnv() || engineIsOnThisDevice();

const at = (id: string) => `/api/payloads/${encodeURIComponent(id)}`;

/** The newest 30 releases with a payload file, pre-releases included, newest first. The engine
 *  keeps the list an hour. */
export async function payloadVersions(id: string): Promise<PayloadVersion[]> {
  const list = await payloadCall<PayloadVersion[]>("GET", `${at(id)}/releases`);
  return (Array.isArray(list) ? list : []).filter((r) => Array.isArray(r?.files) && r.files.length > 0);
}

/** Downloads a release (the newest one without `tag`) onto the engine's computer. */
export function downloadPayload(id: string, tag?: string, file?: string): Promise<DownloadedPayload> {
  return payloadCall("POST", `${at(id)}/download`, { tag, file }, 10 * 60_000);
}

/** Deletes the payload's copies on the engine's computer. */
export function removeDownload(id: string): Promise<{ removed: boolean }> {
  return payloadCall("DELETE", `${at(id)}/download`);
}
