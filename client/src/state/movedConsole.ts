// Looking for a console that stopped answering at its address: the same PS5 somewhere else on the
// network (lib/movedConsole). By itself now and then while it is down (useMovedConsoleWatch), and
// at once when someone presses Look for it. What it finds is offered, never switched to unasked:
// layout/MovedConsoleBanner has the button.

import { useEffect } from "react";
import { create } from "zustand";

import { sameConsole } from "../api/ava1";
import { discoverPs5 } from "../api/ps5";
import { hostOf } from "../lib/addr";
import { findMovedConsole, shouldLook } from "../lib/movedConsole";
import { isTauriEnv } from "../lib/tauriEnv";
import { useConnectionStore } from "./connection";
import { useRosterStore } from "./roster";

/** The console the app points at stopped answering, and the same console (proved by its
 *  key) answers at `to`. Cleared by Switch, Dismiss, or the app pointing elsewhere. */
interface MovedConsoleState {
  offer: { from: string; to: string } | null;
  /** When each address was last looked for, so a down console is scanned for at most
   *  every few minutes. */
  lastLookAt: Record<string, number>;
  looking: boolean;
}

export const useMovedConsoleStore = create<MovedConsoleState>(() => ({
  offer: null,
  lastLookAt: {},
  looking: false,
}));

export type LookOutcome = "found" | "not-found" | "busy";

/** Looks for the console at `host` now, and offers its new address when it is found. */
export async function lookForConsole(host: string): Promise<LookOutcome> {
  if (useMovedConsoleStore.getState().looking) return "busy";
  const from = hostOf(host);
  useMovedConsoleStore.setState((s) => ({ looking: true, lastLookAt: { ...s.lastLookAt, [from]: Date.now() } }));
  try {
    const roster = useRosterStore.getState().profiles.map((p) => p.host);
    const to = await findMovedConsole(host, roster, {
      discover: async () => (await discoverPs5(3)).candidates,
      sameConsole,
    });
    if (!to) return "not-found";
    // Still pointing at the old address, and still unable to reach it.
    const now = useConnectionStore.getState();
    if (hostOf(now.host) === from && now.runtimeByHost[from]?.payloadStatus !== "up") {
      useMovedConsoleStore.setState({ offer: { from, to } });
    }
    return "found";
  } finally {
    useMovedConsoleStore.setState({ looking: false });
  }
}

/** How often a down console is re-checked against `shouldLook`'s back-off. */
const TICK_MS = 60_000;

/** While the active console is down, look for it at another address (the desktop and phone
 *  apps). Mounted once, in AppShell. */
export function useMovedConsoleWatch() {
  const host = useConnectionStore((s) => s.host);
  const status = useConnectionStore(
    (s) => s.runtimeByHost[hostOf(s.host) || "_"]?.payloadStatus ?? "unknown",
  );
  const power = useConnectionStore((s) => s.runtimeByHost[hostOf(s.host) || "_"]?.power);
  useEffect(() => {
    if (!isTauriEnv() || !host.trim() || status !== "down" || power === "rest") return;
    const look = () => {
      const st = useMovedConsoleStore.getState();
      if (st.looking || !shouldLook(status, st.lastLookAt[hostOf(host)], Date.now(), power)) return;
      void lookForConsole(host);
    };
    look();
    const id = window.setInterval(look, TICK_MS);
    return () => window.clearInterval(id);
  }, [host, status, power]);
}
