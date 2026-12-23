// "After a restart" on the console's card: what brings the helper back when the PS5 restarts, and
// one press to have the PS5 start it itself. Nothing is asked of the PS5 until that press.

import { useState } from "react";
import { useNavigate } from "react-router";
import { RotateCw } from "lucide-react";

import { Button } from "../../../components";
import { useConfirm } from "../../../components/ConfirmDialog";
import { pmOverview } from "../../../api/payloadManager";
import { loadBootRecord } from "../../../lib/helperAtBoot";
import { humanizeCaught } from "../../../lib/humanizeError";
import { isTauriEnv } from "../../../lib/tauriEnv";
import { useConsoleSettingForHost } from "../../../state/consoleSettings";
import { useTr, type Translator } from "../../../state/lang";
import { payloadCardLink } from "../../Payloads/payloadTabs";
import { turnOnHelperAtBootAsking } from "../../Payloads/turnOnHelperAtBootAsking";
import { ReachRow } from "./ReachRow";

export type AfterRestart = "itself" | "app" | "you";

/** Who starts the helper after a restart: the PS5 (Payload Manager's boot list), this app (only
 *  where that was switched on), or the person. */
export function afterRestart(i: { atBoot: boolean; tauri: boolean; reconnect: boolean; bringUp: boolean }): AfterRestart {
  if (i.atBoot) return "itself";
  return i.tauri && (i.reconnect || i.bringUp) ? "app" : "you";
}

function words(tr: Translator, who: AfterRestart): { value: string; note: string } {
  switch (who) {
    case "itself":
      return {
        value: tr("cs_restart_itself", undefined, "The helper starts by itself"),
        note: tr("cs_restart_itself_note", undefined, "Payload Manager on the PS5 starts it."),
      };
    case "app":
      return {
        value: tr("cs_restart_app", undefined, "This app sends the helper"),
        note: tr("cs_restart_app_note", undefined, "While it is open. You switched that on in Settings for this PS5."),
      };
    default:
      return {
        value: tr("cs_restart_you", undefined, "You send the helper"),
        note: tr("cs_restart_you_note", undefined, "With Payload Manager on the PS5, it can start by itself instead."),
      };
  }
}

export function AfterRestartRow({ host }: { host: string }) {
  const tr = useTr();
  const navigate = useNavigate();
  const { confirm, dialog } = useConfirm();
  const reconnect = useConsoleSettingForHost(host, "reconnect_after_rest");
  const bringUp = useConsoleSettingForHost(host, "auto_bring_up");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; library?: boolean } | null>(null);
  const who = afterRestart({ atBoot: !!loadBootRecord(host), tauri: isTauriEnv(), reconnect, bringUp });
  const { value, note } = words(tr, who);

  const turnOn = async () => {
    setBusy(true);
    setSaid(null);
    try {
      if (!(await pmOverview(host)).present) {
        setSaid({
          library: true,
          text: tr(
            "cs_restart_no_pm",
            undefined,
            "Payload Manager isn't running on this PS5. Get it in Payloads › Library, start it on the PS5, then press this again.",
          ),
        });
        return;
      }
      await turnOnHelperAtBootAsking(host, tr, confirm);
    } catch (e) {
      setSaid({
        text: `${tr("helper_boot_failed", undefined, "Couldn't change whether the helper loads at boot")}: ${humanizeCaught(e)}`,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {dialog}
      <ReachRow
        icon={<RotateCw size={15} />}
        label={tr("cs_restart_label", undefined, "After a restart")}
        testId="consoles-restart-row"
        value={value}
        note={note}
        control={
          who === "itself" ? (
            <Button size="sm" variant="ghost" onClick={() => navigate(payloadCardLink("payload-manager"))}>
              {tr("cs_reach_ts_details", undefined, "Details")}
            </Button>
          ) : (
            <Button size="sm" variant="ghost" loading={busy} onClick={() => void turnOn()} data-testid="consoles-start-at-boot">
              {tr("cs_restart_turn_on", undefined, "Start it by itself")}
            </Button>
          )
        }
      >
        {said ? (
          <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-[var(--color-muted)]" data-testid="consoles-restart-said">
            <span>{said.text}</span>
            {said.library ? (
              <Button size="sm" variant="secondary" onClick={() => navigate("/payloads?tab=catalog")}>
                {tr("cs_restart_open_library", undefined, "Open Payloads")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </ReachRow>
    </>
  );
}
