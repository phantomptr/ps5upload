// A downloaded PS5 clip (.webm) saved as an .mp4, by the engine (video_mp4/mod.rs, #1260): with
// ffmpeg on a computer, with the phone's own codecs in the Android app.

import { getEngineUrl } from "../state/engine";
import { engineFetch } from "../lib/engineFetch";
import type { StreamStatus } from "../lib/goLive";

export interface Mp4Status {
  available: boolean;
  by: "ffmpeg" | "phone" | null;
  /** The download a computer needs first; null on a phone. */
  ffmpeg: StreamStatus["ffmpeg"] | null;
}

interface Mp4Job {
  state: "waiting" | "running" | "done" | "stopped" | "failed";
  percent: number | null;
  out: string | null;
  error: string | null;
  message: string | null;
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await engineFetch(`${getEngineUrl()}${path}`, {
    timeoutMs: 15_000,
    ...(body === undefined
      ? {}
      : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

/** Whether the engine can convert, and with what. Null for an engine from before this. */
export async function mp4Status(): Promise<Mp4Status | null> {
  try {
    return await call<Mp4Status>("/api/video/mp4");
  } catch {
    return null;
  }
}

/** A clip the conversion is for: the PS5 also keeps .mp4 ones, which need none. */
export function isWebm(path: string): boolean {
  return /\.webm$/i.test(path);
}

const POLL_MS = 700;
/** Status reads in a row that may fail (a busy computer) before the conversion counts as lost. */
const MISSES = 20;
/** Status reads in a row with no step forward while it runs (about 3 minutes) before it counts as
 *  stuck: a phone's video chip can hang where the engine can't see it. The .webm is kept. */
const STILL = 260;

/** Converts `path` (on the engine's machine) and removes the .webm once the .mp4 is whole.
 *  Resolves with the .mp4's path; rejects with why not, the .webm then still there. */
export async function convertToMp4(
  path: string,
  onPercent: (percent: number | null) => void,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<string> {
  const { id } = await call<{ id: number }>("/api/video/mp4", { path, remove_source: true });
  let misses = 0;
  let still = 0;
  let last: number | null = null;
  for (;;) {
    await sleep(POLL_MS);
    let job: Mp4Job;
    try {
      job = await call<Mp4Job>(`/api/video/mp4/job?id=${id}`);
      misses = 0;
    } catch (e) {
      if (++misses >= MISSES) throw e;
      continue;
    }
    if (job.state === "done") return job.out ?? "";
    if (job.state === "failed" || job.state === "stopped") throw new Error(job.message || job.error || job.state);
    // One waiting for its turn is not stuck.
    still = job.state === "running" && job.percent === last ? still + 1 : 0;
    last = job.percent;
    if (still >= STILL) {
      void call("/api/video/mp4/stop", { id }).catch(() => undefined);
      throw new Error("no progress");
    }
    onPercent(job.percent);
  }
}
