import { create } from "zustand";

import { healthScan, type HealthCheck, type HealthReport } from "../api/ps5";
import { hostOf, mgmtAddr } from "../lib/addr";
import { safeGetItem, safeSetItem } from "../lib/safeStorage";

/**
 * The health scan's result per console, shared by Home (which shows what needs attention)
 * and the Health screen (which shows everything). One scan serves both, and the result is
 * still there when either screen is opened again.
 */
export interface HealthState {
  report: HealthReport | null;
  scannedAtMs: number | null;
  scanning: boolean;
  error: string | null;
}

interface Store {
  byHost: Record<string, HealthState>;
}

/** The last report of each PS5 that answered, kept past a restart of the app (#1382): what it says is
 *  wanted most when the PS5 has crashed since. */
export interface KeptHealth {
  report: HealthReport;
  at: number;
}
export const KEPT_HEALTH_KEY = "ps5upload.health.last.v1";
/** PS5s remembered; the oldest report goes first. */
const KEPT_MAX = 8;

function readKept(): Record<string, KeptHealth> {
  try {
    const all: unknown = JSON.parse(safeGetItem(KEPT_HEALTH_KEY) ?? "{}");
    if (!all || typeof all !== "object") return {};
    return Object.fromEntries(
      Object.entries(all as Record<string, Partial<KeptHealth> | null>).filter(
        ([, k]) =>
          typeof k?.at === "number" &&
          Array.isArray(k.report?.checks) &&
          k.report.checks.every((c: unknown) => !!c && typeof c === "object"),
      ),
    ) as Record<string, KeptHealth>;
  } catch {
    return {};
  }
}

/** Whether the PS5 answered when `report` was made. */
export function answered(report: HealthReport | null): boolean {
  const checks = Array.isArray(report?.checks) ? report.checks : [];
  return checks.some((c) => c.id === "mgmt_reachable" && c.status === "pass");
}

export function keptHealth(host: string): KeptHealth | null {
  return readKept()[hostOf(host)] ?? null;
}

/** The first things a PS5 that went away in the middle does not answer. */
const CUT_OFF = new Set(["readiness_failed", "storage_failed"]);

/** Keeps `report`, unless the PS5 did not answer, or stopped answering on the way: that one must not
 *  take the place of one that says something, or read as "everything looks right". */
function keep(host: string, report: HealthReport, at: number) {
  const checks = Array.isArray(report?.checks) ? report.checks : [];
  if (!answered(report) || checks.some((c) => CUT_OFF.has(c.detail_id ?? ""))) return;
  const all = { ...readKept(), [hostOf(host)]: { report, at } };
  const newest = Object.entries(all).sort(([, a], [, b]) => b.at - a.at);
  safeSetItem(KEPT_HEALTH_KEY, JSON.stringify(Object.fromEntries(newest.slice(0, KEPT_MAX))));
}

export const useHealthStore = create<Store>(() => ({ byHost: {} }));

export function healthFor(s: Store, host: string): HealthState | null {
  return s.byHost[hostOf(host)] ?? null;
}

function put(host: string, patch: Partial<HealthState>) {
  const key = hostOf(host);
  useHealthStore.setState((s) => ({
    byHost: {
      ...s.byHost,
      [key]: {
        ...(s.byHost[key] ?? {
          report: null,
          scannedAtMs: null,
          scanning: false,
          error: null,
        }),
        ...patch,
      },
    },
  }));
}

/** Scans `host` now. A scan already running for it is left to finish. */
export async function scanHealth(
  host: string,
  now: number = Date.now(),
): Promise<void> {
  if (!host.trim()) return;
  if (healthFor(useHealthStore.getState(), host)?.scanning) return;
  put(host, { scanning: true, error: null });
  try {
    const report = await healthScan(mgmtAddr(host.trim()));
    keep(host, report, now);
    put(host, { report, scannedAtMs: now, scanning: false });
  } catch (e) {
    // The last report stays: an engine hiccup is not news about the console.
    put(host, {
      scanning: false,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/** Scans unless a report younger than `maxAgeMs` is already held. */
export async function scanHealthIfStale(
  host: string,
  maxAgeMs: number,
  now: number = Date.now(),
): Promise<void> {
  const cur = healthFor(useHealthStore.getState(), host);
  if (
    cur?.report &&
    cur.scannedAtMs !== null &&
    now - cur.scannedAtMs < maxAgeMs
  )
    return;
  await scanHealth(host, now);
}

/** The checks that need attention: problems first, then warnings. */
export function healthProblems(report: HealthReport | null): HealthCheck[] {
  // A report without its list (an older or failing engine) is no problems, not a crash: Home
  // renders this, and one odd answer must not take the whole app down.
  const checks = Array.isArray(report?.checks) ? report.checks : [];
  return [...checks.filter((c) => c.status === "fail"), ...checks.filter((c) => c.status === "warn")];
}
