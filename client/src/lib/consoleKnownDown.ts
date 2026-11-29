// Whether the status poll has settled on "this console does not answer".
//
// A read sent to a console that is switched off costs the engine several seconds before it
// gives up, and the window can only have a few requests to the engine open at once. With a
// dozen saved consoles off, the reads that screens repeat every few seconds (Tailscale, the USB
// adapter, PS5Upload Play, profiles, drives…) held all of them, and the app's own check of the
// engine waited behind them until it gave up: "engine unreachable" over a healthy engine (#1002).
//
// So a repeating read asks here first and stays quiet for a console already known to be
// unreachable. The status poll (AppShell) keeps asking that console, and the moment it answers
// the status changes and the reads start again. "Checking" (no verdict yet) is not "down":
// nothing waits for the first verdict.

import { hostOf } from "./addr";
import { useConnectionStore } from "../state/connection";

type Runtime = Record<string, { payloadStatus?: string } | undefined>;

/** Pure form, for tests and selectors. */
export function knownDownIn(runtimeByHost: Runtime, host: string | null | undefined): boolean {
  const key = hostOf(host ?? "");
  return !!key && runtimeByHost[key]?.payloadStatus === "down";
}

/** As of now, outside React. */
export function consoleKnownDown(host: string | null | undefined): boolean {
  return knownDownIn(useConnectionStore.getState().runtimeByHost, host);
}

/** As a hook: re-renders when the console is found unreachable, and when it answers again. */
export function useConsoleKnownDown(host: string | null | undefined): boolean {
  return useConnectionStore((s) => knownDownIn(s.runtimeByHost, host));
}
