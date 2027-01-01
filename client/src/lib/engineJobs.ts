import { getEngineUrl } from "../state/engine";
import { discardBody } from "./discardBody";
import { savingHere, type SavingHere } from "./savingHere";
import { engineRequest } from "./engineUnreachable";

/**
 * The engine's own list of running jobs (`GET /api/jobs`): its transfers, and payloads that wait for
 * an install (`kind: "payload"`). An install (`kind: "install"`) has its own place in the app and its
 * id is not a transfer's.
 *
 * In the self-hosted web UI the engine outlives the browser tab: a transfer keeps running
 * after the tab closes (R15, #372). A reopened tab has no memory of it, so this list is how
 * the UI finds what is still going and shows its progress. Read over the engine's HTTP API
 * directly, so it needs no Tauri command.
 */

export interface RunningEngineJob {
  jobId: string;
  bytesSent: number;
  totalBytes: number;
  /** Files the console has made permanent so far, and the total (0 when not reported). */
  filesFinalized: number;
  filesFinalizingTotal: number;
  /** A download whose files this computer is still making permanent. */
  saving?: SavingHere;
  startedAtMs: number;
  /** The file's name, when this is a payload that waits to be sent and not a transfer. */
  payload?: string;
}

interface RawJob {
  job_id?: unknown;
  /** `install`, `payload`, or absent/`transfer`. */
  kind?: unknown;
  status?: unknown;
  job?: Record<string, unknown> | null;
}

const num = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;

/** The running jobs in a `/api/jobs` reply; anything else (finished, malformed) is dropped. */
export function parseRunningJobs(raw: unknown): RunningEngineJob[] {
  if (!Array.isArray(raw)) return [];
  const out: RunningEngineJob[] = [];
  for (const r of raw as RawJob[]) {
    if (!r || r.status !== "running" || typeof r.job_id !== "string") continue;
    if (r.kind === "install") continue;
    const j = r.job ?? {};
    out.push({
      jobId: r.job_id,
      bytesSent: num(j.bytes_sent),
      totalBytes: num(j.total_bytes),
      filesFinalized: num(j.files_finalized),
      filesFinalizingTotal: num(j.files_finalizing_total),
      startedAtMs: num(j.started_at_ms),
      saving: savingHere(j),
      ...(r.kind === "payload" ? { payload: String(j.payload ?? "") } : {}),
    });
  }
  return out;
}

/** The jobs nothing in this tab is watching: running on the engine, but not in `claimed`. */
export function unclaimedJobs(
  jobs: RunningEngineJob[],
  claimed: ReadonlySet<string>,
): RunningEngineJob[] {
  return jobs.filter((j) => !claimed.has(j.jobId));
}

/** The engine's running jobs, or [] when it cannot be reached. */
export async function fetchRunningJobs(): Promise<RunningEngineJob[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await engineRequest(fetch(`${getEngineUrl()}/api/jobs`, { signal: controller.signal }));
    if (!res.ok) {
      await discardBody(res);
      return [];
    }
    return parseRunningJobs(await res.json());
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}
