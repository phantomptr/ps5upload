// Waking the console from rest mode, on its card beside the ways to reach it: whether it is set up,
// and the set-up itself (the same panel as Home's PS5 power).

import { useState } from "react";
import { ChevronDown, ChevronRight, Power } from "lucide-react";

import { Button } from "../../../components";
import { mgmtAddr } from "../../../lib/addr";
import { useConsoleWake } from "../../../lib/useConsoleWake";
import { wakeUi, type PowerState } from "../../../lib/wakeState";
import { useTr } from "../../../state/lang";
import WakeSetup from "../WakeSetup";
import type { CardPower } from "./model";
import { ReachRow } from "./ReachRow";

const POWER: Record<CardPower, PowerState> = {
  online: "awake",
  rest: "standby",
  offline: "offline",
  unknown: "offline",
};

export function WakeRow({ host, power }: { host: string; power: CardPower }) {
  const tr = useTr();
  const [open, setOpen] = useState(false);
  const { profile, credential, hasSessionKeys, canWake, canSignIn } = useConsoleWake(host);
  const state = POWER[power];
  return (
    <ReachRow
      icon={<Power size={15} />}
      label={tr("cs_wake_label", undefined, "Wake from rest mode")}
      testId="consoles-wake-row"
      value={
        canSignIn ? (
          tr("power_wake_signin_ready", undefined, "Wakes straight into your user")
        ) : canWake ? (
          tr("power_wake_ready_userselect", undefined, "Wake is set up — it stops at the user-select screen")
        ) : (
          <span className="text-[var(--color-muted)]">{tr("cs_reach_ts_off", undefined, "Not set up")}</span>
        )
      }
      note={
        canWake
          ? null
          : state === "awake"
            ? tr("cs_wake_hint", undefined, "Turn the PS5 on from here, also for an upload that waits. Set it up once.")
            : tr("cs_wake_needs_on", undefined, "It can be set up while the PS5 is on.")
      }
      control={
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={open}
          rightIcon={open ? <ChevronDown size={12} /> : <ChevronRight size={12} className="rtl:rotate-180" />}
          onClick={() => setOpen((v) => !v)}
          data-testid="consoles-wake-setup"
        >
          {canWake ? tr("cs_reach_ts_details", undefined, "Details") : tr("cs_reach_ts_set_up", undefined, "Set up")}
        </Button>
      }
    >
      {open ? (
        <WakeSetup
          host={host}
          addr={mgmtAddr(host)}
          profileId={profile?.id ?? null}
          credential={credential}
          power={state}
          ui={wakeUi(state, !!credential, hasSessionKeys)}
        />
      ) : null}
    </ReachRow>
  );
}
