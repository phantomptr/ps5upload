import type { ReactNode } from "react";

import { useConfirm } from "../components/ConfirmDialog";
import { useRosterStore } from "../state/roster";
import { useTr } from "../state/lang";

/**
 * Removing a console from the app: the one question and the one removal, for every place that
 * offers it (the console's card on the Consoles page, its tab at the top of the window).
 *
 * `askRemove` always asks first and removes only on a yes; it resolves to whether the console
 * was removed. Render `dialog` somewhere in the caller.
 */
export function useRemoveConsole(): {
  askRemove: (profile: { id: string; name: string }) => Promise<boolean>;
  dialog: ReactNode;
} {
  const tr = useTr();
  const remove = useRosterStore((s) => s.remove);
  const { confirm, dialog } = useConfirm();
  const askRemove = async (profile: { id: string; name: string }) => {
    const ok = await confirm({
      title: tr("roster_remove_title", { name: profile.name }, `Remove "${profile.name}"?`),
      message: tr(
        "roster_remove_body",
        undefined,
        "Profile and notes are deleted from this app. The PS5 itself isn't touched.",
      ),
      destructive: true,
      confirmLabel: tr("remove", undefined, "Remove"),
    });
    if (ok) remove(profile.id);
    return ok;
  };
  return { askRemove, dialog };
}
