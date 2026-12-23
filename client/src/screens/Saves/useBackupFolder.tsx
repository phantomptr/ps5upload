import { useCallback, useState, type ReactNode } from "react";
import { FolderOpen, Save } from "lucide-react";

import { Button, Modal } from "../../components";
import { pickPath } from "../../lib/pickPath";
import { isTauriEnv } from "../../lib/tauriEnv";
import { useAutoSaveBackupStore } from "../../state/autoSaveBackup";
import { useServerBackupStore } from "../../state/serverSaveBackup";
import { useTr } from "../../state/lang";

/** Whether a backup asked for now has somewhere to go. The network share alone is enough for an
 *  engine that offers a folder (`suggested` is null with an older one: it wants a folder). */
export function hasBackupPlace(dir: string, target: string, suggested: string | null): boolean {
  return !!dir.trim() || (!!target.trim() && suggested !== null);
}

/** The first backup ever made: where to keep it is asked once, with a folder to accept, and the
 *  same press then makes the backup. `ensureFolder` answers whether to go on; `folderDialog` goes
 *  in the page. */
export function useBackupFolder(): { ensureFolder: () => Promise<boolean>; folderDialog: ReactNode } {
  const [asking, setAsking] = useState<{ suggested: string; answer: (ok: boolean) => void } | null>(null);
  const ensureFolder = useCallback(async () => {
    const auto = useAutoSaveBackupStore;
    const share = useServerBackupStore;
    // Asked fresh: another window or browser may have set a folder since.
    await Promise.all([auto.getState().refresh(), share.getState().settings ? undefined : share.getState().refresh()]);
    const { settings, suggestedDir } = auto.getState();
    // Settings that can't be read are the engine's to complain about.
    if (!settings || hasBackupPlace(settings.dir, share.getState().settings?.target ?? "", suggestedDir)) return true;
    return new Promise<boolean>((answer) => setAsking({ suggested: suggestedDir ?? "", answer }));
  }, []);
  const folderDialog = asking && (
    <FirstBackupFolder
      suggested={asking.suggested}
      onDone={(ok) => {
        setAsking(null);
        asking.answer(ok);
      }}
    />
  );
  return { ensureFolder, folderDialog };
}

function FirstBackupFolder({ suggested, onDone }: { suggested: string; onDone: (ok: boolean) => void }) {
  const tr = useTr();
  const [dir, setDir] = useState(suggested);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const choose = async () => {
    const picked = await pickPath({
      purpose: "saves",
      mode: "folder",
      title: tr("saves_auto_pick", undefined, "Folder for automatic save backups"),
    });
    if (picked) {
      setDir(picked);
      setError(null);
    }
  };
  const use = async () => {
    setBusy(true);
    await useAutoSaveBackupStore.getState().set({ dir });
    const why = useAutoSaveBackupStore.getState().error;
    setBusy(false);
    if (why) setError(why);
    else onDone(true);
  };
  return (
    <Modal
      open
      onClose={() => !busy && onDone(false)}
      title={tr("saves_first_folder_title", undefined, "Where should save backups go?")}
      size="md"
      bodyClassName="p-4 sm:p-5"
    >
      <div className="flex flex-col gap-3 text-sm" data-testid="first-backup-folder">
        <p>
          {isTauriEnv()
            ? tr(
                "saves_first_folder_body",
                undefined,
                "Backups are kept in this folder on your computer, away from the PS5. You can change it later in Backup settings.",
              )
            : tr(
                "saves_first_folder_body_engine",
                undefined,
                "Backups are kept in this folder on the computer PS5Upload runs on, away from the PS5. You can change it later in Backup settings.",
              )}
        </p>
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-field)] border border-[var(--color-border)] px-3 py-2">
          <span className="min-w-0 flex-1 basis-[12rem] break-all font-mono text-xs" data-testid="first-backup-folder-path">
            {dir || tr("saves_first_folder_none", undefined, "No folder chosen yet")}
          </span>
          <Button variant="secondary" size="sm" leftIcon={<FolderOpen size={12} />} disabled={busy} onClick={() => void choose()}>
            {dir
              ? tr("saves_first_folder_change", undefined, "Change…")
              : tr("saves_auto_folder", undefined, "Choose folder")}
          </Button>
        </div>
        {error && (
          <p className="text-xs text-[var(--color-bad)]" role="alert">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => onDone(false)}>
            {tr("cancel", undefined, "Cancel")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            leftIcon={<Save size={12} />}
            loading={busy}
            disabled={busy || !dir}
            onClick={() => void use()}
          >
            {tr("saves_first_folder_use", undefined, "Use this folder and back up")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
