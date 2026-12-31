// "Restore to another PS5…" and, for a backup made on another PS5, "Restore to this PS5…" (#1101):
// pick the PS5 and the user there; the PS5 the backup is from can be off. The steps are Copy to
// another console's, with a backup for the save.
import { useCallback, useEffect, useState } from "react";

import { Button, Modal } from "../../components";
import { restoreBackupToConsole, SaveCopyError } from "../../api/saveShare";
import { hostOf } from "../../lib/addr";
import { humanizeCaught } from "../../lib/humanizeError";
import { useTr } from "../../state/lang";
import { useRosterStore } from "../../state/roster";
import type { ListedBackup } from "../GameHub/readBackups";
import { useOtherConsoles } from "./backupConsoles";
import { AskingConsole, ConsoleChoice, targetsThere, type PickedConsole } from "./CopyToConsoleDialog";
import CopyToUserDialog, { targetName } from "./CopyToUserDialog";
import type { CopyTarget } from "./copyTargets";
import { partMissingText } from "./partMissing";

export function RestoreToConsoleDialog({
  backup,
  when,
  game,
  host,
  here = false,
  onClose,
  onDone,
}: {
  backup: ListedBackup;
  /** When it was made, as the list shows it. */
  when: string;
  game: string;
  /** The PS5 looked at. */
  host: string;
  /** The backup goes to it; otherwise to one of the others, picked first. */
  here?: boolean;
  onClose: () => void;
  onDone?: () => void;
}) {
  const tr = useTr();
  const others = useOtherConsoles(host);
  const hereName = useRosterStore((s) => s.profiles.find((p) => hostOf(p.host) === hostOf(host))?.name) ?? "PS5";
  const [to, setTo] = useState<PickedConsole | null>(null);
  const [targets, setTargets] = useState<CopyTarget[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const titleId = backup.title_id;
  const pick = useCallback(
    async (c: PickedConsole) => {
      setTo(c);
      setError(null);
      try {
        setTargets(await targetsThere(c.host, titleId));
      } catch (e) {
        setTo(null);
        setError(humanizeCaught(e));
      }
    },
    [titleId],
  );
  useEffect(() => {
    if (here) void pick({ host: hostOf(host), name: hereName });
  }, [here, host, hereName, pick]);

  const title = here
    ? tr("saves_missing_restore_title", { game }, "Restore {game}")
    : to
      ? tr("save_backup_restore_console_title_to", { console: to.name }, "Restore to {console}")
      : tr("save_backup_restore_to_console_title", undefined, "Restore to another PS5");

  if (to && targets) {
    return (
      <CopyToUserDialog
        title={title}
        game={game}
        source={{ kind: "backup", when }}
        note={tr(
          "save_backup_elsewhere_note",
          undefined,
          "The PS5 first tries to open the backup. If it can't, the backup's copy for other PS5s is used; without one, nothing is changed. Between two PS5s with different firmware, the game may still not accept the save: we haven't tried that.",
        )}
        targets={targets}
        onClose={onClose}
        onDone={onDone}
        run={async (t) => {
          try {
            await restoreBackupToConsole(to.host, {
              title_id: titleId,
              file: backup.file,
              to_user: t.uid,
              server: backup.server ?? false,
              ...(backup.console ? { on_console: true } : {}),
            });
          } catch (e) {
            if (e instanceof SaveCopyError && e.missing.length > 0) {
              e.message = partMissingText(tr, e.missing, game, targetName(t, tr), "copy");
            }
            throw e;
          }
        }}
      />
    );
  }
  return (
    <Modal open onClose={onClose} title={title} size="md" bodyClassName="p-4 sm:p-5">
      <div className="flex flex-col gap-3" data-testid="restore-console-picker">
        {to ? (
          <AskingConsole name={to.name} />
        ) : (
          !here && (
            <>
              <p className="text-sm">
                {tr("save_backup_restore_console_pick", { when, game }, "Put the backup of {game} from {when} on:")}
              </p>
              <ConsoleChoice consoles={others} onPick={(c) => void pick(c)} />
            </>
          )
        )}
        {error && (
          <p className="text-xs text-[var(--color-bad)]" role="alert">
            {error}
          </p>
        )}
        <div className="flex justify-end">
          <Button variant="ghost" size="sm" onClick={onClose}>
            {tr("saves_copy_cancel", undefined, "Cancel")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
