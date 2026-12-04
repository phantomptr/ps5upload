// Is the rooms server working? (The hub in Settings › Play Together: the Rooms list, internet
// invites and the phone link go through it.) The apps ask their engine (GET /api/join/hub-status:
// one cached probe a minute, and what its own hub sockets learnt); the website, and an app whose
// engine is too old for that route, ask the hub itself from the browser (GET /rooms/status, which
// answers our origins' CORS; /health has no CORS headers, so a page can't read it).

import type { HubStatus as EngineHubStatus } from "../../api/generated/engine";
import { hubAsk, type HubOptions, type RoomsSource } from "./hubRooms";

export type HubStatusState = "checking" | "online" | "unreachable" | "update";

export interface HubStatusView {
  state: HubStatusState;
  /** Round trip in ms, when online and measured. */
  ms: number | null;
  /** Whose side an "unreachable" is on, when it could be told: this device's internet or the server. */
  cause: "internet" | "server" | null;
  /** A few plain characters for a bug report ("http 503", "update_app", "timeout"). */
  detail: string | null;
  /** When it was learnt (Unix ms). */
  checkedAt: number | null;
}

export const CHECKING: HubStatusView = { state: "checking", ms: null, cause: null, detail: null, checkedAt: null };

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v.slice(0, 120) : null);

/** The engine's answer, read defensively (a browser may talk to an engine of another version). */
export function readEngineStatus(v: unknown): HubStatusView | null {
  const o = (v ?? {}) as Partial<EngineHubStatus>;
  const state = o.state;
  if (state !== "online" && state !== "unreachable" && state !== "update") return null;
  const cause = o.cause === "internet" || o.cause === "server" ? o.cause : null;
  const ms = num(o.ms);
  return { state, ms: state === "online" && ms != null ? Math.round(ms) : null, cause, detail: str(o.detail), checkedAt: num(o.checked_at) };
}

/** A refusal that an update fixes (the hub's client gate). */
const updateWhy = (why: unknown) => why === "update_app" || why === "unknown_client";

/** Asks the hub itself from this browser (`base`: its https origin). */
export async function probeHubDirect(base: string, o: HubOptions = {}, now: () => number = () => performance.now()): Promise<HubStatusView> {
  const t0 = now();
  const r = await hubAsk(`${base}/rooms/status`, { tries: 1, timeoutMs: 8000, ...o });
  const ms = Math.max(0, Math.round(now() - t0));
  const at = Date.now();
  // Busy (rate limited, after the quiet wait) is still a hub that answers and takes us.
  if (r.fail?.why === "busy") return { state: "online", ms: null, cause: null, detail: "busy", checkedAt: at };
  if (r.fail) {
    // A browser tells no more than "offline" or "no answer": only the first is the device's side.
    return { state: "unreachable", ms: null, cause: r.fail.why === "offline" ? "internet" : null, detail: r.fail.code, checkedAt: at };
  }
  const why = (r.json as { why?: unknown } | null)?.why;
  if (r.status === 200 || r.status === 429) return { state: "online", ms: r.status === 200 ? ms : null, cause: null, detail: r.status === 429 ? "busy" : null, checkedAt: at };
  if (r.status === 403 && updateWhy(why)) return { state: "update", ms: null, cause: null, detail: String(why), checkedAt: at };
  const detail = typeof why === "string" ? why.slice(0, 40) : `http ${r.status}`;
  return { state: "unreachable", ms: null, cause: r.status >= 500 || r.status === 403 ? "server" : null, detail, checkedAt: at };
}

/**
 * The rooms server's status through `src`: the engine's route, or the hub itself. An engine from
 * before the route (404/405), or one that doesn't answer, hands over to the source's fallback
 * (the default hub, asked from here) when it has one.
 */
export async function fetchHubStatus(src: RoomsSource, refresh = false, o: HubOptions = {}): Promise<HubStatusView> {
  if (!src.viaEngine) return probeHubDirect(src.base, o);
  // The engine's probe asks twice (6 s each) and may check our website: give it time.
  const r = await hubAsk(`${src.base}/api/join/hub-status${refresh ? "?refresh=1" : ""}`, { tries: 1, timeoutMs: 20_000, ...o });
  if (!r.fail && r.status === 200) {
    const v = readEngineStatus(r.json);
    if (v) return v;
  }
  if (src.fallback) return probeHubDirect(src.fallback.base, o);
  return { state: "unreachable", ms: null, cause: null, detail: r.fail ? `engine ${r.fail.code}` : `engine http ${r.status}`, checkedAt: Date.now() };
}

type Tr = (key: string, vars: Record<string, string | number> | undefined, fallback: string) => string;

/** The pill's words. */
export function hubStatusLabel(tr: Tr, v: HubStatusView): string {
  switch (v.state) {
    case "checking":
      return tr("hub_status_checking", undefined, "Rooms server: checking…");
    case "online":
      return v.ms != null ? tr("hub_status_online_ms", { ms: v.ms }, `Rooms server: online · ${v.ms} ms`) : tr("hub_status_online", undefined, "Rooms server: online");
    case "update":
      return tr("hub_status_update", undefined, "Update PS5Upload to use internet rooms");
    case "unreachable":
      return tr("hub_status_unreachable", undefined, "Rooms server unreachable");
  }
}

/** The details' sentence: what it means and what to do. */
export function hubStatusExplain(tr: Tr, v: HubStatusView): string {
  switch (v.state) {
    case "checking":
      return tr("hub_status_checking", undefined, "Rooms server: checking…");
    case "online":
      return tr("hub_status_why_online", undefined, "Rooms, internet invites and phone links can reach the rooms server.");
    case "update":
      return tr(
        "hub_status_why_update",
        undefined,
        "The rooms server no longer accepts this version. Update PS5Upload to use internet rooms and invites again. Wi-Fi invites still work.",
      );
    case "unreachable":
      if (v.cause === "internet") return tr("hub_status_why_internet", undefined, "Your internet seems to be down: our website doesn't answer either.");
      if (v.cause === "server")
        return tr("hub_status_why_server", undefined, "Your internet works, but the rooms server isn't answering right now. Try again in a few minutes.");
      return tr("hub_status_why_unknown", undefined, "The rooms server doesn't answer. Check your internet, then try again.");
  }
}
