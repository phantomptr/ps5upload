import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { MonitorSmartphone, RotateCcw, Users } from "lucide-react";

import { Button, Spinner } from "../../components";
import { useConfirm } from "../../components/ConfirmDialog";
import { saveBackupApi, serverBackupApi, type SaveBackupFile } from "../../api/saveBackup";
import type { ProfileUser, SaveEntry } from "../../api/ps5";
import { restoreBackupToUser, SaveCopyError } from "../../api/saveShare";
import CopyToUserDialog, { targetName } from "../Saves/CopyToUserDialog";
import { fromConsoleText, useMadeOn, useOtherConsoles } from "../Saves/backupConsoles";
import { RestoreToConsoleDialog } from "../Saves/RestoreToConsoleDialog";
import { partMissingText } from "../Saves/partMissing";
import { copyTargets, type CopyTarget } from "../Saves/copyTargets";
import { formatBytes } from "../../lib/format";
import { formatDate } from "../../lib/formatDate";
import { stampMs } from "../Saves/backupStatus";
import { hostOf } from "../../lib/addr";
import { pushNotification } from "../../state/notifications";
import { useAutoSaveBackupStore } from "../../state/autoSaveBackup";
import { useServerBackupStore } from "../../state/serverSaveBackup";
import { useTr } from "../../state/lang";
import { MomentPicture, MomentWords } from "./SaveMoment";
import { backupPlace, readBackups, type BackupsRead, type ListedBackup } from "./readBackups";

/** How many versions a save shows before "show all". */
const SHOWN = 3;

/** A backup stamp (`2026-10-24_101500`, UTC as the engine names it; a snapshot's `_snap` is
 *  ignored) as a date and time in this device's time zone and the app's language (#928).
 *  The stamp itself is the backup's name and is never changed; anything else shows as is. */
export function stampLabel(stamp: string, lang?: string): string {
  if (!/^\d{4}-\d{2}-\d{2}_\d{6}(?:_[a-z]+)?$/.test(stamp)) return stamp;
  const ms = stampMs(stamp);
  return ms === null ? stamp : formatDate(ms, "datetime", lang) || stamp;
}

/** Whether a backup of `user` shows under `save`: its own user's, or (a PS5 save) a user this
 *  console no longer has, which a reset (or signing an account in again) leaves behind under an
 *  old ID; Restore puts one into this save as Restore to another user does. */
export function shownUnder(
  save: Pick<SaveEntry, "user_id" | "kind">,
  users: readonly Pick<ProfileUser, "uid">[],
  user: number,
): boolean {
  const own = save.user_id >>> 0;
  if (user >>> 0 === own) return true;
  return save.kind === "ps5" && users.length > 0 && !users.some((u) => u.uid >>> 0 === user >>> 0);
}

/** The automatic backups of one save, newest first, each with Restore: those in the backup
 *  folder and those on the network share. The engine puts the backup back after keeping what is
 *  there now, so a restore can itself be undone. */
export function SaveBackupsList({
  host,
  save,
  reload = 0,
  empty = null,
  users = [],
  saves = [],
  game,
}: {
  host: string;
  save: SaveEntry;
  /** The console's local users and every save on it: with another user, a PS5 save's backups
   *  can be restored into that user's save of the game (#612). */
  users?: readonly ProfileUser[];
  saves?: readonly SaveEntry[];
  /** The game's name, for the dialog. */
  game?: string;
  /** Changed to look again (a backup was just made). */
  reload?: number;
  /** Shown when every place was read and the save has no backup in any. */
  empty?: ReactNode;
}) {
  const tr = useTr();
  const { confirm, dialog } = useConfirm();
  const settings = useAutoSaveBackupStore((s) => s.settings);
  const settingsFailed = useAutoSaveBackupStore((s) => s.error !== null);
  const refreshSettings = useAutoSaveBackupStore((s) => s.refresh);
  const serverSettings = useServerBackupStore((s) => s.settings);
  const serverFailed = useServerBackupStore((s) => s.error !== null);
  const refreshServer = useServerBackupStore((s) => s.refresh);
  // null while the first read is on its way.
  const [read, setRead] = useState<BackupsRead | null>(null);
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  // Why the last restore was refused (the game is running, say), shown under the list too.
  const [failed, setFailed] = useState<string | null>(null);
  // Restore to another user: the backup being put in.
  const [toUser, setToUser] = useState<ListedBackup | null>(null);
  // A backup from another PS5 into this one, or any into another PS5 (#1101).
  const [toConsole, setToConsole] = useState<{ b: ListedBackup; here: boolean } | null>(null);
  const where = useMadeOn(host);
  const others = useOtherConsoles(host);
  const targets: CopyTarget[] =
    save.kind === "ps5" ? copyTargets(users, saves, save.title_id, save.user_id) : [];

  useEffect(() => {
    if (!settings) void refreshSettings();
  }, [settings, refreshSettings]);
  useEffect(() => {
    if (!serverSettings) void refreshServer();
  }, [serverSettings, refreshServer]);
  // Where the backups are is known once both settings were read (or could not be: an older engine
  // has no server backups).
  const ready = (!!settings || settingsFailed) && (!!serverSettings || serverFailed);
  const settingsUnread = !settings && settingsFailed;
  // Backups in a folder used before the current one still list (the engine reads them all).
  const readsLocal = !!settings?.dir.trim() || (settings?.old_dirs?.length ?? 0) > 0;
  const target = serverSettings?.target ?? "";
  // The copies on the PS5's own drive, when one is chosen (for the automatic backups or the
  // network-share backups: the engine lists both).
  const consoleDrive = settings?.console_drive || serverSettings?.console_drive || "";
  const addr = hostOf(host);
  // By value: a new array of the same users each render must not list again.
  const userIds = users.map((u) => u.uid >>> 0).join(",");
  const { title_id: titleId, user_id: userId, kind } = save;
  // Only the latest read is shown (a share that answers late must not replace a newer list).
  const run = useRef(0);
  const load = useCallback(async () => {
    if (!ready) return;
    const mineRun = ++run.current;
    const known = userIds ? userIds.split(",").map((u) => ({ uid: Number(u) })) : [];
    const mine = (b: SaveBackupFile) => shownUnder({ user_id: userId, kind }, known, b.user_id);
    const r = await readBackups(
      titleId,
      { folder: readsLocal, server: !!target, drive: consoleDrive ? addr : undefined },
      mine,
    );
    if (run.current === mineRun) setRead(settingsUnread ? { ...r, unread: ["folder", ...r.unread] } : r);
  }, [ready, settingsUnread, readsLocal, target, consoleDrive, addr, titleId, userId, kind, userIds]);
  useEffect(() => {
    void load();
  }, [load, reload]);

  if (!read) {
    return (
      <p className="mt-1 flex items-center gap-2 text-xs text-[var(--color-muted)]" role="status">
        <Spinner size={12} tone="inherit" />
        {tr("save_backup_reading", undefined, "Looking for backups…")}
      </p>
    );
  }
  const { backups, unread } = read;
  const retry = () => {
    setRead(null);
    if (settingsUnread) void refreshSettings();
    void load();
  };
  const unreadNote = unread.length > 0 && <UnreadPlaces unread={unread} onRetry={retry} />;
  if (backups.length === 0) return <>{unreadNote || empty}</>;
  const shown = all ? backups : backups.slice(0, SHOWN);

  const key = (b: ListedBackup) => `${backupPlace(b)}:${b.file}`;
  // An emulator's save is plain files: put back as it is, wherever it was made.
  const foreign = (b: ListedBackup) => save.kind === "ps5" && where(b).elsewhere;

  async function restore(b: ListedBackup) {
    const ok = await confirm({
      title: tr("save_backup_restore_title", { when: stampLabel(b.stamp) }, "Restore the backup from {when}?"),
      message:
        (b.moment?.words ? `“${b.moment.words}” ` : "") +
        tr(
          "save_backup_restore_body",
          undefined,
          "Close the game first. The save on the PS5 is backed up, then replaced with this backup.",
        ) +
        (b.tag === "snap"
          ? " " +
            tr(
              "save_backup_snap_note",
              undefined,
              "This one was taken while the game was running: it was copied while the save sat still, but if the game misbehaves, restore an automatic backup instead.",
            )
          : ""),
      confirmLabel: tr("save_backup_restore", undefined, "Restore"),
      destructive: true,
    });
    if (!ok) return;
    setBusy(key(b));
    setFailed(null);
    try {
      const req = {
        addr: hostOf(host),
        title_id: save.title_id,
        file: b.file,
        save_path: save.path,
        user_id: save.user_id >>> 0,
      };
      await (b.console
        ? saveBackupApi.consoleRestore(req)
        : (b.server ? serverBackupApi : saveBackupApi).restore(req));
      pushNotification(
        "success",
        tr("save_backup_restored", { title: save.title_id, when: stampLabel(b.stamp) }, "Restored {title} from {when}"),
      );
      await load();
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      setFailed(why);
      pushNotification("error", tr("save_backup_restore_failed", undefined, "Couldn't restore the save"), {
        body: why,
      });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mt-2 rounded-[var(--radius-card)] border border-[var(--color-border)] p-2">
      <div className="mb-1 text-xs font-medium text-[var(--color-muted)]">
        {tr("save_backup_versions", { n: backups.length }, "Automatic backups ({n})")}
      </div>
      <ul className="space-y-1">
        {shown.map((b) => (
          <li key={key(b)} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
            <span className="flex min-w-0 flex-1 basis-56 items-center gap-2">
              <MomentPicture moment={b.moment} when={stampLabel(b.stamp)} />
              <span className="min-w-0 tabular-nums">
              <MomentWords moment={b.moment} />
              {stampLabel(b.stamp)} · {formatBytes(b.size)}
              {b.tag === "beforeps" && (
                <span className="ms-2 rounded-full bg-[var(--color-surface-2)] px-2 py-0.5 text-[11px] text-[var(--color-muted)]">
                  {tr("save_backup_before_ps4", undefined, "Before a PS4 save")}
                </span>
              )}
              {b.server && (
                <span className="ms-2 rounded-full bg-[var(--color-surface-2)] px-2 py-0.5 text-[11px] text-[var(--color-muted)]" data-testid="save-backup-server">
                  {tr("save_backup_on_server", undefined, "On the server")}
                </span>
              )}
              {b.console && (
                <span className="ms-2 rounded-full bg-[var(--color-surface-2)] px-2 py-0.5 text-[11px] text-[var(--color-muted)]" data-testid="save-backup-console">
                  {b.console === "usb"
                    ? tr("save_backup_on_console_usb", undefined, "On the PS5 (USB)")
                    : b.console === "internal"
                      ? tr("save_backup_on_console_internal", undefined, "On the PS5 (internal storage)")
                      : tr("save_backup_on_console_ext", undefined, "On the PS5 (M.2)")}
                </span>
              )}
              {b.tag === "beforerestore" && (
                <span className="ms-2 rounded-full bg-[var(--color-surface-2)] px-2 py-0.5 text-[11px] text-[var(--color-muted)]">
                  {tr("save_backup_before_restore", undefined, "Before a restore")}
                </span>
              )}
              {b.tag === "beforecopy" && (
                <span className="ms-2 rounded-full bg-[var(--color-surface-2)] px-2 py-0.5 text-[11px] text-[var(--color-muted)]">
                  {tr("save_backup_before_copy", undefined, "Before a copy")}
                </span>
              )}
              {b.tag === "beforeconvert" && (
                <span className="ms-2 rounded-full bg-[var(--color-surface-2)] px-2 py-0.5 text-[11px] text-[var(--color-muted)]">
                  {tr("save_backup_before_convert", undefined, "Before a save from another version")}
                </span>
              )}
              {b.tag === "beforeshare" && (
                <span className="ms-2 rounded-full bg-[var(--color-surface-2)] px-2 py-0.5 text-[11px] text-[var(--color-muted)]">
                  {tr("save_backup_before_share", undefined, "Before a shared save")}
                </span>
              )}
              {where(b).elsewhere && (
                <span className="ms-2 inline-block max-w-full rounded-full bg-[var(--color-surface-2)] px-2 py-0.5 text-[11px] text-[var(--color-muted)]" data-testid="save-backup-from-console">
                  {fromConsoleText(where(b), tr)}
                </span>
              )}
              {b.user_id >>> 0 !== save.user_id >>> 0 && !where(b).elsewhere && (
                <span className="ms-2 rounded-full bg-[var(--color-surface-2)] px-2 py-0.5 text-[11px] text-[var(--color-muted)]" data-testid="save-backup-gone-user">
                  {tr("save_backup_gone_user", undefined, "From a user no longer on this PS5")}
                </span>
              )}
              {b.tag === "snap" && (
                <span className="ms-2 rounded-full bg-[var(--color-surface-2)] px-2 py-0.5 text-[11px] text-[var(--color-muted)]" data-testid="save-backup-snap">
                  {tr("save_backup_snap_label", undefined, "Taken while playing")}
                </span>
              )}
              </span>
            </span>
            {/* Never wider than the window: the longer label ran past a phone's edge. */}
            <span className="flex max-w-full shrink-0 flex-wrap justify-end gap-1">
              <Button
                variant="ghost"
                size="sm"
                className="phone:px-2!"
                leftIcon={<RotateCcw size={12} className="phone:hidden" />}
                loading={busy === key(b)}
                disabled={busy !== null}
                onClick={() => (foreign(b) ? setToConsole({ b, here: true }) : void restore(b))}
                data-testid={foreign(b) ? "save-backup-restore-here" : undefined}
              >
                {foreign(b)
                  ? tr("save_backup_restore_here", undefined, "Restore to this PS5…")
                  : tr("save_backup_restore", undefined, "Restore")}
              </Button>
              {targets.length > 0 && !foreign(b) && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="max-w-full phone:shrink phone:px-2!"
                  leftIcon={<Users size={12} className="phone:hidden" />}
                  disabled={busy !== null}
                  onClick={() => setToUser(b)}
                  data-testid="save-backup-restore-to-user"
                >
                  {tr("save_backup_restore_to_user", undefined, "Restore to another user…")}
                </Button>
              )}
              {/* A copy on this PS5's own drive can't be read by another. One from another PS5 has
                  its way into this one above: a phone's row has no room for a third. */}
              {save.kind === "ps5" && !b.console && !foreign(b) && others.length > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="max-w-full phone:shrink phone:px-2!"
                  leftIcon={<MonitorSmartphone size={12} className="phone:hidden" />}
                  disabled={busy !== null}
                  onClick={() => setToConsole({ b, here: false })}
                  data-testid="save-backup-restore-to-console"
                >
                  {tr("save_backup_restore_to_console", undefined, "Restore to another PS5…")}
                </Button>
              )}
            </span>
          </li>
        ))}
      </ul>
      {backups.length > SHOWN && (
        <button
          type="button"
          onClick={() => setAll((v) => !v)}
          className="mt-1 text-xs text-[var(--color-accent)]"
        >
          {all
            ? tr("save_backup_show_fewer", undefined, "Show fewer")
            : tr("save_backup_show_all", { n: backups.length }, "Show all {n}")}
        </button>
      )}
      {unreadNote}
      {failed && (
        <p className="mt-1 text-xs text-[var(--color-bad)]" role="alert" data-testid="save-backup-restore-error">
          {tr("save_backup_restore_failed", undefined, "Couldn't restore the save")}: {failed}
        </p>
      )}
      {toUser && (
        <CopyToUserDialog
          game={game ?? save.title_id}
          source={{ kind: "backup", when: stampLabel(toUser.stamp) }}
          targets={targets}
          onClose={() => setToUser(null)}
          run={async (t) => {
            try {
              await restoreBackupToUser(hostOf(host), {
                title_id: save.title_id,
                file: toUser.file,
                to_user: t.uid,
                server: toUser.server ?? false,
                // Only for a copy on a PS5 drive: an older engine has no such field.
                ...(toUser.console ? { on_console: true } : {}),
              });
            } catch (e) {
              if (e instanceof SaveCopyError && e.missing.length > 0) {
                // The same error, said plainly (the parts the target is missing).
                e.message = partMissingText(tr, e.missing, game ?? save.title_id, targetName(t, tr), "copy");
              }
              throw e;
            }
          }}
        />
      )}
      {toConsole && (
        <RestoreToConsoleDialog
          backup={toConsole.b}
          when={stampLabel(toConsole.b.stamp)}
          game={game ?? save.title_id}
          host={host}
          here={toConsole.here}
          onClose={() => setToConsole(null)}
          onDone={() => toConsole.here && void load()}
        />
      )}
      {dialog}
    </div>
  );
}

/** Which backups could not be looked at: some may be missing from the list. */
export function UnreadPlaces({ unread, onRetry }: { unread: BackupsRead["unread"]; onRetry: () => void }) {
  const tr = useTr();
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs" role="alert" data-testid="save-backup-unread">
      <span className="min-w-0 text-[var(--color-warn)]">
        {unread.includes("server")
          ? tr("saves_offline_unread", undefined, "The network share isn't answering, so its versions can't be listed.")
          : unread.includes("folder")
            ? tr("save_backup_unread_folder", undefined, "The backup folder can't be read right now.")
            : tr("save_backup_unread_drive", undefined, "The copies on the PS5's drive can't be read right now.")}
      </span>
      <Button variant="ghost" size="sm" onClick={onRetry}>
        {tr("saves_auto_retry", undefined, "Try again")}
      </Button>
    </div>
  );
}
