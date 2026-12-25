// Automations: what the engine does by itself at a set time (engine automations.rs,
// /api/automations). They run with no window open, as long as the engine runs.

import { getEngineUrl } from "../state/engine";
import { hostOf } from "../lib/addr";
import { engineFetch } from "../lib/engineFetch";

export type AutomationStep =
  | { do: "wake" }
  | { do: "install_folder"; path: string }
  | { do: "run_queue" }
  | { do: "back_up_saves" }
  | { do: "rest" };

export interface AutomationWhen {
  /** HH:MM on the clock of `zone`. */
  time: string;
  /** 0 (Sunday) to 6; empty: every day. */
  days: number[];
  /** YYYY-MM-DD: that day only. */
  date?: string;
  /** IANA name, so summer time needs nobody. */
  zone: string;
}

export interface AutomationStepResult {
  step: string;
  ok: boolean;
  code: string;
  detail?: string;
}

export interface AutomationRun {
  started_unix: number;
  ended_unix: number;
  outcome: "done" | "failed" | "stopped" | "missed";
  steps: AutomationStepResult[];
}

export interface Automation {
  id: string;
  name: string;
  enabled: boolean;
  /** The PS5's address. */
  console: string;
  when: AutomationWhen;
  steps: AutomationStep[];
  runs: AutomationRun[];
  next_unix: number | null;
  running: boolean;
}

export interface AutomationInput {
  name?: string;
  enabled?: boolean;
  console?: string;
  when?: AutomationWhen;
  steps?: AutomationStep[];
  /** With `console`: it is the same PS5 at a new address, so what is installed there still is. */
  same_ps5?: boolean;
}

export class AutomationError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

async function ask<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await engineFetch(`${getEngineUrl()}/api/automations${path}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const b = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok)
    throw new AutomationError(
      typeof b.error === "string" ? b.error : `HTTP ${res.status}`,
      typeof b.code === "string" ? b.code : "",
    );
  return b as T;
}

const one = (id: string, what = "") => `/${encodeURIComponent(id)}${what}`;

export async function listAutomations(): Promise<Automation[]> {
  const r = await ask<{ automations?: unknown }>("GET", "");
  return Array.isArray(r.automations) ? (r.automations as Automation[]) : [];
}
export const addAutomation = (a: AutomationInput) => ask<unknown>("POST", "", a);
export const changeAutomation = (id: string, a: AutomationInput) => ask<unknown>("POST", one(id), a);
/** The console at `from` is at `to` now: what is planned for it goes along. An engine without
 *  automations, or one that can't be asked, changes nothing. Resolves to how many moved. */
export async function moveAutomations(from: string, to: string): Promise<number> {
  let moved = 0;
  try {
    for (const a of await listAutomations()) {
      if (hostOf(a.console) !== hostOf(from)) continue;
      await changeAutomation(a.id, { console: hostOf(to), same_ps5: true });
      moved += 1;
    }
  } catch {
    // Settings › Automations shows the address it is still for.
  }
  return moved;
}
export const removeAutomation = (id: string) => ask<unknown>("DELETE", one(id));
export const runAutomation = (id: string) => ask<unknown>("POST", one(id, "/run"), {});
export const stopAutomation = (id: string) => ask<unknown>("POST", one(id, "/stop"), {});

export function thisZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
