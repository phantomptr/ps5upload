import { useState } from "react";
import { Search } from "lucide-react";

import { useMovedConsoleStore, lookForConsole, type LookOutcome } from "../state/movedConsole";
import { useTr } from "../state/lang";
import { Button } from "./Button";

/** Looks on the network for a PS5 that stopped answering at its address. A find is offered at the
 *  top of the window (MovedConsoleBanner); anything else is said here. */
export function LookForConsole({
  host,
  variant = "secondary",
  size = "md",
  wide = false,
}: {
  host: string;
  variant?: "primary" | "secondary";
  size?: "sm" | "md";
  wide?: boolean;
}) {
  const tr = useTr();
  const looking = useMovedConsoleStore((s) => s.looking);
  const [outcome, setOutcome] = useState<LookOutcome | "failed" | null>(null);
  const look = async () => {
    setOutcome(null);
    setOutcome(await lookForConsole(host, true).catch(() => "failed" as const));
  };
  return (
    <div className={wide ? "w-full" : undefined}>
      <Button
        variant={variant}
        size={size}
        className={wide ? "w-full" : undefined}
        leftIcon={<Search size={size === "sm" ? 13 : 14} />}
        loading={looking}
        onClick={() => void look()}
        data-testid="look-for-console"
      >
        {looking
          ? tr("look_for_console_busy", undefined, "Looking…")
          : tr("look_for_console", undefined, "Look for it")}
      </Button>
      {outcome && outcome !== "busy" && !looking ? (
        <p role="status" className="mt-2 max-w-xs text-xs text-[var(--color-muted)]" data-testid="look-for-console-result">
          {outcome === "found"
            ? tr("look_for_console_found", undefined, "Found it at a new address: switch to it at the top.")
            : outcome === "asleep"
              ? tr("look_for_console_asleep", undefined, "It is at its address, in rest mode.")
              : outcome === "on"
                ? tr("look_for_console_on", undefined, "It is on, at its address. Its helper isn't running, or isn't reached yet.")
                : tr(
                "look_for_console_none",
                undefined,
                "Not found on this network. Check that the PS5 is on, and on the same network as this device.",
              )}
        </p>
      ) : null}
    </div>
  );
}
