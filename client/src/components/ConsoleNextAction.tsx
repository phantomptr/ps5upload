import { useNavigate } from "react-router";
import { KeyRound, Power } from "lucide-react";

import type { ConsoleNext } from "../lib/consoleNext";
import { useConsoleWake } from "../lib/useConsoleWake";
import { useConnectionStore } from "../state/connection";
import { useTr } from "../state/lang";
import { usePairingStore } from "../state/pairing";
import { Button } from "./Button";
import { LookForConsole } from "./LookForConsole";
import { SendHelperButton } from "./SendHelperButton";

/** The button for what the selected console needs next (lib/consoleNext): Add, Wake, Look for
 *  it, Send helper or Pair. Nothing when there is nothing to press. */
export function ConsoleNextAction({ next, wide = false }: { next: ConsoleNext; wide?: boolean }) {
  const tr = useTr();
  const navigate = useNavigate();
  const host = useConnectionStore((s) => s.host);
  const openPairing = usePairingStore((s) => s.openFor);
  const cls = wide ? "w-full" : undefined;
  switch (next.action) {
    case "add":
      return (
        <Button variant="primary" className={cls} onClick={() => navigate("/connection")}>
          {tr("cs_add_title", undefined, "Add a PS5")}
        </Button>
      );
    case "wake":
      if (next.state !== "away") return <WakeButton host={host} wide={wide} />;
      return (
        <div className={`flex flex-wrap items-start justify-center gap-2 ${wide ? "w-full" : ""}`}>
          <WakeButton host={host} wide={wide} />
          <LookForConsole host={host} wide={wide} />
        </div>
      );
    case "find":
      return <LookForConsole host={host} variant="primary" wide={wide} />;
    case "send":
      return <SendHelperButton wide={wide} />;
    case "pair":
      return (
        <Button
          variant="primary"
          className={cls}
          leftIcon={<KeyRound size={14} />}
          onClick={() => void openPairing(host)}
          data-testid="console-next-pair"
        >
          {tr("session_pair_button", undefined, "Pair…")}
        </Button>
      );
    default:
      return null;
  }
}

/** Wake (or Wake & sign in) for one console, with what went wrong under it. */
function WakeButton({ host, wide }: { host: string; wide: boolean }) {
  const tr = useTr();
  const wake = useConsoleWake(host);
  return (
    <div className={wide ? "w-full" : undefined}>
      <Button
        variant="primary"
        className={wide ? "w-full" : undefined}
        leftIcon={<Power size={14} />}
        loading={wake.busy}
        onClick={() => void wake.wake()}
        data-testid="console-next-wake"
      >
        {wake.busy && wake.canSignIn
          ? tr("power_action_wake_signin_busy", undefined, "Waking & signing in…")
          : wake.canSignIn
            ? tr("power_action_wake_signin", undefined, "Wake & sign in")
            : tr("power_action_wake", undefined, "Wake")}
      </Button>
      {wake.error ? (
        <p role="alert" className="mt-2 text-xs text-[var(--color-bad)]">
          {wake.error}
        </p>
      ) : null}
    </div>
  );
}
