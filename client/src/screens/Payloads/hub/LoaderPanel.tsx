// The payload loader's card: PS5Upload's own build of it in place of the running one, when the person
// presses for it. The app used to do this by itself after every helper start (#903, #1312).

import { useState } from "react";

import { Button } from "../../../components";
import { humanizeCaught } from "../../../lib/humanizeError";
import { swapElfldr } from "../../../lib/elfldrGuard";
import { useTr } from "../../../state/lang";

export function LoaderPanel({ host, onDone }: { host: string; onDone: () => void }) {
  const tr = useTr();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const swap = async () => {
    setBusy(true);
    setSaid(null);
    try {
      const r = await swapElfldr(host);
      setSaid(
        r === "ours"
          ? tr("hub_loader_swap_done", undefined, "PS5Upload's loader is running.")
          : tr(
              "hub_loader_swap_left",
              undefined,
              "The loader was left as it is: a game is open, the PS5 is busy or has just woken up, or its firmware isn't supported.",
            ),
      );
    } catch (e) {
      setSaid(humanizeCaught(e));
    } finally {
      setBusy(false);
      onDone();
    }
  };
  return (
    <div className="grid gap-2 text-sm">
      <p className="text-[var(--color-muted)]">
        {tr(
          "hub_loader_swap_hint",
          undefined,
          "The usual loader can get stuck when a connection drops in the middle of a send. PS5Upload's own build recovers by itself. Switch with no game open; if payloads stop working afterwards, restart the PS5.",
        )}
      </p>
      <div>
        <Button variant="secondary" size="sm" loading={busy} disabled={busy} onClick={() => void swap()}>
          {tr("hub_loader_swap", undefined, "Use PS5Upload's loader")}
        </Button>
      </div>
      {said && (
        <p role="status" className="text-xs">
          {said}
        </p>
      )}
    </div>
  );
}
