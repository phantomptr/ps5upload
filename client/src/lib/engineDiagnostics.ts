import { getEngineUrl } from "../state/engine";
import { hostOf } from "./addr";
import { redactHost } from "./diagnosticBundle";

/**
 * Host-side (engine) state for the bug-report bundle.
 *
 * These are NOT PS5 probes — they read the engine's own in-memory state over
 * loopback and answer immediately, so they are safe to collect even when the
 * console is off. They cover the two questions a transfer/install report
 * always raises and that the bundle previously could not answer:
 *
 *  - `jobs`     — why a transfer ended, with the structured `error_reason` /
 *                 `error_detail` the UI shows. The bundle used to carry only
 *                 the renderer's `recent_activity` labels ("Installing X",
 *                 outcome "failed"), which name the failure but never explain
 *                 it.
 *  - `sessions` — what the console said about an install. `install/status`
 *                 requires a session id, so once the user navigated away the
 *                 err_code and phase were unrecoverable.
 *  - `job_summaries` — the last 20 per-job telemetry records (where each transfer's
 *                 time went, how it ended, the console's own end-of-job line). The
 *                 engine writes them locally; they hold no address or path.
 *  - `install_history` — the unified install endpoint's persisted per-console
 *                 history (verdict, Sony code, route, metrics). Engine-side
 *                 disk, so a failure from before this session still rides
 *                 along. An array, not a host-keyed map: redaction turns every
 *                 IPv4 into the same `<IPv4>`, which would collapse consoles.
 *  - `features` — what the engine's features are doing (`/api/diag/features`):
 *                 Remote Play (the running session and the last one's start,
 *                 stages and end, e.g. a refused 80108b26), Play Together
 *                 (open, guests' stages, rtt, skipped pictures), phone
 *                 controllers and the watch party (counts; whether a Tailscale
 *                 address exists), Go live (service + server host per
 *                 destination), saved remote connections (protocol, server,
 *                 share), the mesh, and whether Detailed logs are on. The
 *                 engine builds it without keys, codes, tokens, names,
 *                 passwords or stream URLs. `play_sessions`: per PS5, how many
 *                 finished game sessions are kept for the play time card, with
 *                 the first and last day and counts of games and users (never
 *                 which game, who, or a session).
 *  - `link_history` — per console, how its connection has been holding up
 *                 (`/api/ps5/link-history`, engine link_drops.rs): drops
 *                 (timeout / refused), recoveries, helper restarts, USB drives
 *                 appearing, the console's network type (cable or Wi-Fi: asked
 *                 of the helper here when not known yet) and the "keeps
 *                 dropping" hint. Times and kinds only, no addresses.
 */

/** Per-request budget. The engine is loopback and answers from memory; a
 *  wedged accept loop must not hang bundle generation, which is the one
 *  action a user takes precisely because things are already broken. */
const TIMEOUT_MS = 2000;

/** The link history may ask the console's helper for its network type: a little longer. */
const LINK_TIMEOUT_MS = 6000;

async function getJsonBounded<T>(path: string, ms = TIMEOUT_MS): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const res = await fetch(`${getEngineUrl()}${path}`, {
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

/** How many of the newest job summaries ride along in a bug report (review 009 #4). */
export const BUNDLE_JOB_SUMMARIES = 20;

export interface EngineDiagnostics {
  /** Transfer jobs the engine still holds, newest state included. */
  jobs: unknown[] | null;
  /** Live pkg-install sessions. */
  install_sessions: unknown[] | null;
  /** Recent unified installs per known console, newest first. `entries` is
   *  null when that console's history could not be read. */
  install_history: { console: string; entries: unknown[] | null }[];
  /** The newest per-job telemetry records, newest first: where each job's time went and how it
   *  ended. Local to the engine, holding no address or path (a hash names the console). */
  job_summaries: unknown[] | null;
  /** The engine's feature summary (see above); null when it could not be read (an older
   *  engine answers 404, named in `errors`). */
  features: Record<string, unknown> | null;
  /** How each console's connection has been holding up, with its network type (see above).
   *  `record` is null when it could not be read (an older engine answers 404). */
  link_history: { console: string; record: unknown }[];
  /** Per-probe failures, so "not collected" is never read as "nothing there". */
  errors: Record<string, string>;
}

export async function collectEngineDiagnostics(
  opts: { consoles?: string[]; redact?: boolean } = {},
): Promise<EngineDiagnostics> {
  const errors: Record<string, string> = {};
  async function probe<T>(name: string, path: string, ms?: number): Promise<T | null> {
    try {
      return await getJsonBounded<T>(path, ms);
    } catch (e) {
      errors[name] = e instanceof Error ? e.message : String(e);
      return null;
    }
  }
  const [jobs, sessions, summaries, features] = await Promise.all([
    probe<unknown[]>("jobs", "/api/jobs"),
    probe<unknown[]>("install_sessions", "/api/pkg/install/sessions"),
    probe<{ summaries?: unknown[] }>(
      "job_summaries",
      `/api/jobs/summaries?limit=${BUNDLE_JOB_SUMMARIES}`,
    ),
    probe<Record<string, unknown>>("features", "/api/diag/features"),
  ]);
  // One probe per distinct console (host:port and bare-host forms are the
  // same console to the engine's history store).
  const hosts = [
    ...new Set((opts.consoles ?? []).map((c) => hostOf(c).trim()).filter(Boolean)),
  ];
  const install_history = await Promise.all(
    hosts.map(async (host) => {
      const label = redactHost(host, opts.redact ?? true);
      const entries = await probe<unknown[]>(
        `install_history:${label}`,
        `/api/pkg/install/history?ps5_addr=${encodeURIComponent(host)}`,
      );
      return { console: label, entries };
    }),
  );
  const link_history = await Promise.all(
    hosts.map(async (host) => {
      const label = redactHost(host, opts.redact ?? true);
      const record = await probe<unknown>(
        `link_history:${label}`,
        `/api/ps5/link-history?addr=${encodeURIComponent(host)}&read_link=1`,
        LINK_TIMEOUT_MS,
      );
      return { console: label, record };
    }),
  );
  return {
    jobs,
    install_sessions: sessions,
    install_history,
    link_history,
    job_summaries: Array.isArray(summaries?.summaries) ? summaries.summaries : null,
    features: features && typeof features === "object" ? features : null,
    errors,
  };
}
