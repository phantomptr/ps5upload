// "Turn on Remote Play on the PS5?": asked when the helper's pairing finds Remote Play off. Turning
// it on is a setting on the console, so it is never done without the user's yes.

import type { RemotePlayOffError } from "../api/ps5";
import { useConfirm } from "../components/ConfirmDialog";
import { useTr } from "../state/lang";
import type { AskTurnOnRemotePlay } from "./pairConsole";

/** `ask` for pairConsole, and the dialog to render with it. */
export function useAskTurnOnRemotePlay(): { ask: AskTurnOnRemotePlay; dialog: React.ReactNode } {
  const tr = useTr();
  const { confirm, dialog } = useConfirm();
  const ask = (off: RemotePlayOffError) =>
    confirm({
      title: tr("rp_turn_on_ask_title", undefined, "Turn on Remote Play on the PS5?"),
      message: off.serviceOff
        ? tr(
            "rp_turn_on_ask_body",
            undefined,
            "Remote Play is off on this PS5, and pairing needs it on. PS5Upload can switch on Settings › System › Remote Play › Enable Remote Play for you, then pair.",
          )
        : tr(
            "rp_turn_on_ask_body_user",
            undefined,
            "This PS5 user is not allowed to use Remote Play, and pairing needs it. PS5Upload can allow it for this user (Settings › System › Remote Play), then pair.",
          ),
      confirmLabel: tr("rp_turn_on_ask_yes", undefined, "Turn on and pair"),
    });
  return { ask, dialog };
}
