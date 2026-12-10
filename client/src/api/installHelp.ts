// "Install for the PS5 page" (#1170): whether this engine installs packages the console's own page
// asks for (engine /api/ps5/install-help). Off unless turned on, per console.

import { getEngineUrl } from "../state/engine";
import { consoleAddr } from "../lib/addr";

export interface InstallHelpSetting {
  on: boolean;
  /** What the engine last found: "ok", "unsupported" (an older helper), "away", "unreachable", or ""
   *  before its first look. */
  state: string;
  /** How many of the console's saved shares the engine has saved too, of how many. */
  shares: number;
  sharesTotal: number;
}

async function ask(path: string, init?: RequestInit): Promise<InstallHelpSetting> {
  const res = await fetch(`${getEngineUrl()}${path}`, init);
  const b = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof b.on !== "boolean")
    throw new Error(typeof b.error === "string" ? b.error : `HTTP ${res.status}`);
  const num = (v: unknown) => (typeof v === "number" ? v : 0);
  return {
    on: b.on,
    state: typeof b.state === "string" ? b.state : "",
    shares: num(b.shares),
    sharesTotal: num(b.shares_total),
  };
}

export function installHelpGet(host: string): Promise<InstallHelpSetting> {
  return ask(`/api/ps5/install-help?addr=${encodeURIComponent(consoleAddr(host))}`);
}

export function installHelpSet(host: string, on: boolean): Promise<InstallHelpSetting> {
  return ask("/api/ps5/install-help", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ addr: consoleAddr(host), on }),
  });
}
