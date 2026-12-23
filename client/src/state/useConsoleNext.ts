import { useMemo } from "react";

import { consoleNext, type ConsoleNext } from "../lib/consoleNext";
import { isTauriEnv } from "../lib/tauriEnv";
import { wakeCredentialsFor } from "../lib/useConsoleWake";
import { useConnectionStore } from "./connection";
import { useConsoleSettingForHost } from "./consoleSettings";
import { useHelperStopped } from "./helperStopped";
import { useTr } from "./lang";
import { useRosterStore } from "./roster";

/** What the selected console needs next (lib/consoleNext), from the status poller's own fields. */
export function useConsoleNext(): ConsoleNext {
  const tr = useTr();
  const host = useConnectionStore((s) => s.host);
  const engineStatus = useConnectionStore((s) => s.engineStatus);
  const payloadStatus = useConnectionStore((s) => s.payloadStatus);
  const power = useConnectionStore((s) => s.power);
  const session = useConnectionStore((s) => s.session);
  const helperTooOld = useConnectionStore((s) => s.helperTooOld);
  const loader = useConnectionStore((s) => s.loader);
  const stopped = useHelperStopped(host);
  const canWake = useRosterStore((s) => wakeCredentialsFor(s.profiles, host).canWake);
  // Desktop and phone apps with "send the helper again after a wake" on: it comes back unasked.
  const autoRedeploy = useConsoleSettingForHost(host, "auto_redeploy_on_wake");
  return useMemo(
    () =>
      consoleNext(
        {
          host,
          engineStatus,
          payloadStatus,
          power,
          session,
          helperTooOld,
          loader,
          stopped,
          canWake,
          helperReturns: isTauriEnv() && autoRedeploy,
        },
        tr,
      ),
    [host, engineStatus, payloadStatus, power, session, helperTooOld, loader, stopped, canWake, autoRedeploy, tr],
  );
}
