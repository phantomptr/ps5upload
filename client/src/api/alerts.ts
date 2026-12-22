// Alerts sent to the person's phone (engine alerts.rs, /api/alerts). The engine keeps them and
// sends them with no window open; where they go is a secret it never gives back.

import { getEngineUrl } from "../state/engine";
import { engineFetch } from "../lib/engineFetch";

export const ALERT_EVENTS = [
  "install_done",
  "install_failed",
  "transfer_done",
  "transfer_failed",
  "backup_done",
  "backup_failed",
  "too_hot",
  "automation_done",
  "automation_failed",
  "friend_asks",
] as const;
export type AlertEvent = (typeof ALERT_EVENTS)[number];

export const ALERT_KINDS = ["ntfy", "discord", "telegram", "webhook"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

/** Minutes since midnight where the person is. */
export interface QuietHours {
  from_min: number;
  to_min: number;
  utc_offset_min: number;
  /** IANA name, so the hours stay right after the clocks change. */
  zone?: string;
}

export interface AlertTarget {
  id: string;
  kind: AlertKind;
  name: string;
  enabled: boolean;
  events: AlertEvent[];
  quiet?: QuietHours;
}

export interface AlertInput {
  kind?: AlertKind;
  name?: string;
  enabled?: boolean;
  events?: AlertEvent[];
  /** The messages in the app's language, with {name}, {ps5} and {why}; the engine fills them in. */
  texts?: Record<string, string>;
  quiet?: QuietHours | null;
  url?: string;
  token?: string;
  chat?: string;
}

export class AlertError extends Error {
  constructor(
    message: string,
    /** What was wrong, for the screen's own words ("url", "discord", "token", "not_sent"…). */
    readonly code: string,
  ) {
    super(message);
  }
}

async function ask<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await engineFetch(`${getEngineUrl()}/api/alerts${path}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const b = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok)
    throw new AlertError(
      typeof b.error === "string" ? b.error : `HTTP ${res.status}`,
      typeof b.code === "string" ? b.code : "",
    );
  return b as T;
}

const one = (id: string) => `/${encodeURIComponent(id)}`;

export async function listAlerts(): Promise<AlertTarget[]> {
  const r = await ask<{ targets?: unknown }>("GET", "");
  return Array.isArray(r.targets) ? (r.targets as AlertTarget[]) : [];
}
export const addAlert = (a: AlertInput) => ask<AlertTarget>("POST", "", a);
export const changeAlert = (id: string, a: AlertInput) => ask<AlertTarget>("POST", one(id), a);
export const removeAlert = (id: string) => ask<unknown>("DELETE", one(id));
export const testAlert = (id: string) => ask<unknown>("POST", `${one(id)}/test`, {});

/** "22:30" → 1350; null for anything else. */
export function minutesOf(hhmm: string): number | null {
  const m = /^(\d\d):(\d\d)$/.exec(hhmm);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}
export function hhmmOf(min: number): string {
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}
