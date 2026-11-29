import { useEffect, useState } from "react";

import { Button } from "../../components";
import { fetchNetCheck } from "../../lib/room/myNet";
import type { NetCheck } from "../../lib/room/netWhy";
import { checkLines, netTierLabel } from "../../lib/room/netWhyText";
import { getEngineUrl } from "../../state/engine";
import { useTr } from "../../state/lang";

/**
 * Settings › App › Play Room › Connection check: how easily friends on other networks can reach
 * this computer (the engine's GET /api/join/netcheck), in one word with what to do about it, and
 * what the router, IPv6, this computer's firewall and the port said. It shows the last check (one
 * runs by itself when a room opens) and runs a new one on the button. Nothing is changed on the
 * router or the computer: where something has to be allowed, it says what.
 */
export function ConnectionCheck({ port, fetchImpl }: { port: number | null; fetchImpl?: typeof fetch }) {
  const tr = useTr();
  const [check, setCheck] = useState<NetCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    void fetchNetCheck(getEngineUrl(), false, fetchImpl).then((c) => {
      if (alive && c) setCheck(c);
    });
    return () => {
      alive = false;
    };
  }, [fetchImpl]);

  const run = async () => {
    setBusy(true);
    setFailed(false);
    const c = await fetchNetCheck(getEngineUrl(), true, fetchImpl);
    setBusy(false);
    if (c) setCheck(c);
    else setFailed(true);
  };

  const lines = check ? checkLines(tr, check, port) : null;
  const tone = check?.tier === "open" ? "text-[var(--color-good)]" : check?.tier === "strict" ? "text-[var(--color-warn)]" : "";

  return (
    <div className="space-y-1.5" data-testid="pt-check">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-medium">{tr("pt_check_title", undefined, "Connection check")}</p>
        {check && (
          <span className={`text-sm font-semibold ${tone}`} data-testid="pt-check-tier" data-tier={check.tier}>
            {netTierLabel(tr, check.tier)}
          </span>
        )}
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run()} data-testid="pt-check-run">
          {busy ? tr("pt_check_running", undefined, "Checking…") : tr("pt_check_run", undefined, "Check my connection")}
        </Button>
      </div>
      {lines ? (
        <>
          <p className="text-xs" data-testid="pt-check-body">
            {lines.body}
          </p>
          <ul className="space-y-0.5 text-xs" data-testid="pt-check-notes">
            {lines.notes.map((n) => (
              <li key={n.id} className={n.warn ? "text-[var(--color-warn)]" : "text-[var(--color-muted)]"} data-testid={`pt-check-${n.id}`}>
                {n.text}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="text-xs text-[var(--color-muted)]" data-testid="pt-check-hint">
          {tr("pt_check_hint", undefined, "Tests how easily friends on other networks can reach this computer. It changes nothing on your router or this computer.")}
        </p>
      )}
      {failed && (
        <p className="text-xs text-[var(--color-warn)]" data-testid="pt-check-failed">
          {tr("pt_check_failed", undefined, "The check couldn't run. Make sure PS5Upload is up to date, then try again.")}
        </p>
      )}
    </div>
  );
}
