import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { Gamepad2, KeyRound, Moon, PlugZap, ServerCrash, WifiOff, type LucideIcon } from "lucide-react";

import { useConnectionStore } from "../state/connection";
import { redeployWhyText, useRedeployWhy } from "../state/redeployStatus";
import { useConsoleNext } from "../state/useConsoleNext";
import { useTr } from "../state/lang";
import type { ConsoleNext, ConsoleState } from "../lib/consoleNext";
import { Button } from "./Button";
import { ConsoleNextAction } from "./ConsoleNextAction";
import { EmptyState } from "./EmptyState";
import { ShapesLoader } from "./ShapesLoader";

/**
 * The one shared answer to "can this screen actually talk to a PS5?".
 *
 * Before v3 every console-backed screen handled (or silently failed to
 * handle) connectivity on its own: Hardware rendered four empty cards,
 * Shell accepted commands into the void, InstalledApps/FileSystem showed
 * blank space with no host, and the screens that did show something used
 * five different phrasings for the same situation. Each was a small
 * hand-rolled state machine — and each was a place for bugs to live.
 *
 * ConnectionGate centralizes it, and lib/consoleNext decides what the state is, says it and names
 * the one thing to press, the same as Home, the sidebar and the console's card. In short: the
 * engine is down, no console yet, the first check is running, the console is asleep, away, has no
 * helper or has not let this app in, or it is ready and the children render.
 *
 * Every non-ready state names the actual problem (no more "connect to
 * your PS5 first" covering three different causes) and carries a CTA
 * out of the dead-end.
 */
export function ConnectionGate({
  require = "payload",
  children,
}: {
  /** "host" = screen only needs an address configured (it probes on its
   *  own); "payload" = screen needs the on-PS5 helper answering. */
  require?: "host" | "payload";
  children: React.ReactNode;
}) {
  const next = useConsoleNext();
  const open = require === "host" ? next.state !== "none" && next.state !== "engine" : next.state === "ready";
  if (open) return <>{children}</>;
  if (next.state === "checking") {
    // First probe still in flight — show the signature loader instead
    // of flashing a scary "not reachable" state for half a second.
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <ShapesLoader size={20} label={next.title} />
      </div>
    );
  }
  return <ConsoleNotice next={next} />;
}

const ICONS: Partial<Record<ConsoleState, LucideIcon>> = {
  none: Gamepad2,
  engine: ServerCrash,
  rest: Moon,
  away: WifiOff,
  pairing: KeyRound,
};

/** What a console screen says while the console cannot be used, calmly: most of these are no fault
 *  of the app or the helper. */
export function ConsoleNotice({ next }: { next: ConsoleNext }) {
  const tr = useTr();
  const navigate = useNavigate();
  const host = useConnectionStore((s) => s.host);
  // Add opens the same page already; the engine's own notice at the top has its Restart button.
  const link = next.state !== "none" && next.state !== "engine";
  return (
    <EmptyState
      fill
      icon={ICONS[next.state] ?? PlugZap}
      title={next.title}
      body={
        <>
          <span>{next.next}</span>
          {/* Why the app is not sending it by itself right now (state/redeployStatus). */}
          {next.state === "no-helper" || next.state === "no-loader" ? <RedeployWhyNote host={host} /> : null}
        </>
      }
      action={
        next.action || link ? (
          <div className="flex flex-wrap items-start justify-center gap-2">
            <ConsoleNextAction next={next} />
            {link ? (
              <Button variant="secondary" onClick={() => navigate("/connection")}>
                {tr("gate_send_helper_cta", undefined, "Open Connection")}
              </Button>
            ) : null}
          </div>
        ) : undefined
      }
    />
  );
}

/** The reconnect loop's reason for not sending the helper by itself right now, if it has one. */
function RedeployWhyNote({ host }: { host: string }) {
  const tr = useTr();
  const why = useRedeployWhy(host);
  // The settling countdown reads the clock: render it again each few seconds while it shows.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (why?.kind !== "settling" && why?.kind !== "gave-up") return;
    const id = window.setInterval(() => setTick((n) => n + 1), 5000);
    return () => window.clearInterval(id);
  }, [why?.kind]);
  const text = redeployWhyText(tr, why);
  if (!text) return null;
  return (
    <span className="mt-2 block text-xs text-[var(--color-muted)]" data-testid="gate-redeploy-why">
      {text}
    </span>
  );
}
