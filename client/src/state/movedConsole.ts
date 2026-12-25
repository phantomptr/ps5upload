// Looking for a console that stopped answering at its address: the same PS5 somewhere else on the
// network (lib/movedConsole). By itself now and then while it is down (useMovedConsoleWatch), and
// at once when someone presses Look for it (the browser too: its engine scans). What it finds is offered, never switched to unasked:
// layout/MovedConsoleBanner has the button.

import { useEffect } from "react";
import { create } from "zustand";

import { sameConsole } from "../api/ava1";
import { moveAutomations } from "../api/automations";
import { moveEngineQueue } from "../api/engineQueue";
import { discoverPs5, type DiscoveredHost } from "../api/ps5";
import { cleanConsoleAddress, hostOf } from "../lib/addr";
import { findMovedConsole, shouldLook } from "../lib/movedConsole";
import { isTauriEnv } from "../lib/tauriEnv";
import { useConnectionStore } from "./connection";
import { selectConsoleByAddress, useRosterStore } from "./roster";
import { useUploadQueueStore } from "./uploadQueue";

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

/** `asleep`, `on`: it answered at the address it is saved at, so it has not moved. */
export type LookOutcome = "found" | "asleep" | "on" | "not-found" | "busy";

/** A saved console is at another address now: its name, keys and settings stay, and what waits for
 *  it in the queues and what is planned for it follow. */
export function moveSavedConsole(id: string, to: string): void {
  const roster = useRosterStore.getState();
  const from = roster.profiles.find((p) => p.id === id)?.host;
  if (!from) return;
  useUploadQueueStore.getState().followMovedConsole(from, to);
  if (hostOf(from) !== hostOf(to)) {
    void moveEngineQueue(hostOf(from), hostOf(to));
    void moveAutomations(from, to);
  }
  roster.updateHost(id, to);
  if (useMovedConsoleStore.getState().offer?.from === hostOf(from)) useMovedConsoleStore.setState({ offer: null });
}

/** The selected console is at `address` now. An address another saved console has selects that one. */
export function moveActiveConsole(address: string): void {
  const to = cleanConsoleAddress(address);
  const { profiles, active_id } = useRosterStore.getState();
  if (to && active_id && !profiles.some((p) => hostOf(p.host) === to)) moveSavedConsole(active_id, to);
  else selectConsoleByAddress(address);
}

/** Looks for the console at `host` now, and offers its new address when it is found. `asked`: the
 *  person pressed Look for it, so the PS5s themselves are asked too, which also finds one that
 *  has no helper running or is asleep. */
export async function lookForConsole(host: string, asked = false): Promise<LookOutcome> {
  if (useMovedConsoleStore.getState().looking) return "busy";
  const from = hostOf(host);
  useMovedConsoleStore.setState((s) => ({ looking: true, lastLookAt: { ...s.lastLookAt, [from]: Date.now() } }));
  try {
    const roster = useRosterStore.getState().profiles.map((p) => p.host);
    let here: DiscoveredHost | undefined;
    const to = await findMovedConsole(host, roster, {
      discover: async () => {
        const { candidates } = await discoverPs5(3, asked);
        here = candidates.find((c) => c.ip === from);
        return candidates;
      },
      sameConsole,
    });
    if (!to) {
      if (here?.power !== "rest") return here?.power === "awake" ? "on" : "not-found";
      useConnectionStore.getState().setHostStatus(host, { power: "rest" });
      return "asleep";
    }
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
