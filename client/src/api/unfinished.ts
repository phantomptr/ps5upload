// Unfinished uploads on a PS5 (#1120): uploads this computer started there that stopped and are no
// longer in the queue. Read from the console only when the user opens the list; nothing in a normal
// upload calls these. Plain fetches against the engine, shared by the desktop app and the browser.

import { getEngineUrl } from "../state/engine";
import { consoleAddr } from "../lib/addr";
import { fetchStart } from "../lib/startRequestTimeout";

/** One unfinished upload, as the console keeps it for this computer. */
export interface UnfinishedUpload {
  /** The upload's id: resuming sends it again. */
  txId: string;
  /** Where it was going on the PS5. */
  dest: string;
  singleFile: boolean;
  /** A transfer is sending it right now. */
  running: boolean;
  filesDone: number;
  filesTotal: number;
  bytesDone: number;
  bytesTotal: number;
  /** When the PS5 last wrote any of it (ms since the epoch). */
  lastWriteMs: number;
}

/** The list, or `supported: false` when the PS5's helper is too old to keep one. */
export interface UnfinishedList {
  supported: boolean;
  jobs: UnfinishedUpload[];
}

interface Wire {
  tx_id?: string;
  dest?: string;
  single_file?: boolean;
  running?: boolean;
  files_done?: number;
  files_total?: number;
  bytes_done?: number;
  bytes_total?: number;
  last_write_ms?: number;
}

export function fromWire(w: Wire): UnfinishedUpload | null {
  if (!w.tx_id || !/^[0-9a-f]{32}$/.test(w.tx_id) || !w.dest) return null;
  return {
    txId: w.tx_id,
    dest: w.dest,
    singleFile: w.single_file === true,
    running: w.running === true,
    filesDone: w.files_done ?? 0,
    filesTotal: w.files_total ?? 0,
    bytesDone: w.bytes_done ?? 0,
    bytesTotal: w.bytes_total ?? 0,
    lastWriteMs: w.last_write_ms ?? 0,
  };
}

async function errorOf(res: Response, what: string): Promise<{ message: string; reason: string | null }> {
  const body = (await res.json().catch(() => ({}))) as { error?: string; reason?: string };
  return { message: body.error || `${what} failed (${res.status})`, reason: body.reason ?? null };
}

/** This computer's unfinished uploads on `host`, newest first. */
export async function listUnfinished(
  host: string,
  fetchImpl: typeof fetch = (i, o) => fetch(i, o),
): Promise<UnfinishedList> {
  const url = `${getEngineUrl()}/api/transfer/unfinished?addr=${encodeURIComponent(consoleAddr(host))}`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error((await errorOf(res, "Reading unfinished uploads")).message);
  const body = (await res.json().catch(() => ({}))) as { supported?: boolean; jobs?: Wire[] };
  const jobs = (body.jobs ?? []).map(fromWire).filter((j): j is UnfinishedUpload => j !== null);
  return { supported: body.supported === true, jobs };
}

/** A refused discard: `reason` is `not_found`, `running`, `unsupported` or `console`. */
export class DiscardRefused extends Error {
  constructor(
    message: string,
    readonly reason: string | null,
  ) {
    super(message);
  }
}

/** Deletes one unfinished upload on `host`, with what it already wrote there. */
export async function discardUnfinished(
  host: string,
  txId: string,
  fetchImpl: typeof fetch = (i, o) => fetch(i, o),
): Promise<void> {
  const res = await fetchImpl(`${getEngineUrl()}/api/transfer/unfinished/discard`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ addr: consoleAddr(host), tx_id: txId }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    const e = await errorOf(res, "Discarding the upload");
    throw new DiscardRefused(e.message, e.reason);
  }
}

/** Starts taking up unfinished upload `txId` from `srcDir` (which may be another folder): the
 *  engine checks the files have the same names and sizes, hashes them, and the PS5 keeps only
 *  what matches. Returns the engine job id, followed like any folder upload. */
export async function startTransferDirRecover(
  srcDir: string,
  destRoot: string,
  addr: string,
  txId: string,
  excludes?: string[],
  bandwidthCapMbps?: number,
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response> = (i, o) => fetch(i, o),
): Promise<string> {
  const res = await fetchStart(
    "the resumed upload",
    `${getEngineUrl()}/api/transfer/dir`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        src_dir: srcDir,
        dest_root: destRoot,
        addr: consoleAddr(addr),
        tx_id: txId,
        excludes: excludes ?? [],
        bandwidth_cap_mbps: bandwidthCapMbps && bandwidthCapMbps > 0 ? bandwidthCapMbps : null,
        recover: true,
      }),
    },
    fetchImpl,
  );
  const body = (await res.json().catch(() => ({}))) as { job_id?: string; error?: string };
  if (!res.ok || !body.job_id) {
    throw new Error(body.error || `The resumed upload failed to start (${res.status})`);
  }
  return body.job_id;
}
