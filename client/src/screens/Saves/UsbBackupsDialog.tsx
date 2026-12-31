// Saves › Restore from a USB backup: every backup on the USB drive, of every game and every user,
// including users this console no longer has. After a factory reset the same person signs in as
// a new user with a new account, so their backups are "from another account"; any of them can be
// restored to a user here, and the engine makes it that user's save (save_backup.rs
// `must_make_theirs`, the same path as Restore to another user).
import { useEffect, useState } from "react";
import { HardDrive, RotateCcw } from "lucide-react";

import { Button, Modal, Spinner } from "../../components";
import type { ProfileUser, SaveEntry } from "../../api/ps5";
import { useTr, type Translator } from "../../state/lang";
import { humanizeCaught } from "../../lib/humanizeError";
import CopyToUserDialog from "./CopyToUserDialog";
import LooseSaves, { type LooseFound, type LoosePick, type LooseWhere } from "./LooseSaveFiles";
import { looseGames } from "./looseSaves";
import { usbBackupOwner, usbRestoreTargets, type UsbBackup, type UsbRestoreTarget } from "./saveUsers";

/** `2026-11-01_101500` as `2026-11-01 10:15:00`; anything else as it is. */
export function usbStampLabel(stamp: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})(\d{2})$/.exec(stamp);
  return m ? `${m[1]} ${m[2]}:${m[3]}:${m[4]}` : stamp;
}

/** Whose a backup is, in words. */
export function usbOwnerLabel(b: UsbBackup, users: readonly ProfileUser[], tr: Translator): string {
  const o = usbBackupOwner(b, users);
  if (o.kind === "unknown") return tr("saves_usb_owner_unknown", undefined, "Owner not known");
  if (o.kind === "here") return o.name ?? tr("saves_user_other", { id: b.ownerHex ?? "" }, "Other user ({id})");
  return o.name
    ? tr("saves_usb_owner_other_named", { name: o.name, id: o.hex }, "From another account ({name}, {id})")
    : tr("saves_usb_owner_other", { id: o.hex }, "From another account ({id})");
}

const keyOf = (b: UsbBackup) => `${b.titleId}/${b.rel}`;

/** One backup in the list. `cutShort`: it was picked, and there is no save in it. */
export function UsbBackupRow({
  b,
  users,
  gameName,
  cutShort,
  checking,
  disabled,
  onPick,
}: {
  b: UsbBackup;
  users: readonly ProfileUser[];
  gameName: (titleId: string) => string;
  cutShort: boolean;
  checking: boolean;
  disabled: boolean;
  onPick: () => void;
}) {
  const tr = useTr();
  const owner = usbBackupOwner(b, users);
  return (
    <li
      data-testid="usb-backup"
      data-owner={owner.kind}
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-[var(--radius-field)] border border-[var(--color-border)] px-3 py-2 text-sm"
    >
      <span className="min-w-0 flex-1">
        <span className="block break-words font-medium">
          {gameName(b.titleId)}
          {gameName(b.titleId) !== b.titleId && (
            <span className="ms-1 text-xs font-normal text-[var(--color-muted)]">{b.titleId}</span>
          )}
        </span>
        <span className="block text-xs tabular-nums text-[var(--color-muted)]">
          {usbStampLabel(b.stamp)}
          <span
            className={
              "ms-2 rounded-full px-2 py-0.5 text-[11px] " +
              (owner.kind === "here"
                ? "bg-[var(--color-surface-2)] text-[var(--color-muted)]"
                : "bg-[var(--color-warn)]/10 text-[var(--color-warn)]")
            }
          >
            {usbOwnerLabel(b, users, tr)}
          </span>
        </span>
        {cutShort && (
          <span className="block text-xs text-[var(--color-bad)]" role="alert">
            {tr("saves_usb_cut_short", undefined, "This backup was cut short and has no save in it. Pick another one.")}
          </span>
        )}
      </span>
      <Button
        variant="secondary"
        size="sm"
        leftIcon={<RotateCcw size={12} />}
        disabled={disabled || cutShort}
        loading={checking}
        onClick={onPick}
        data-testid="usb-backup-restore"
      >
        {tr("saves_usb_restore_to", undefined, "Restore to…")}
      </Button>
    </li>
  );
}

export default function UsbBackupsDialog({
  base,
  titleId,
  users,
  saves,
  gameName,
  load,
  isWhole,
  restore,
  gameIds,
  findLoose,
  restoreLoose,
  onShowAll,
  onClose,
  onDone,
}: {
  /** The save path on the PS5 (Settings), shown to say where was looked. */
  base: string;
  /** Only this game's backups (Restore from USB on a save that has none of its own). */
  titleId?: string;
  users: readonly ProfileUser[];
  saves: readonly SaveEntry[];
  gameName: (titleId: string) => string;
  load: (titleId?: string) => Promise<UsbBackup[]>;
  /** Whether `b` holds a save (one that was cut short holds none). */
  isWhole: (b: UsbBackup) => Promise<boolean>;
  /** Puts `b` into `t`'s save; throws with the reason when it can't. */
  restore: (b: UsbBackup, t: UsbRestoreTarget) => Promise<void>;
  /** The games on the PS5, to say which one save files are from. */
  gameIds: readonly string[];
  /** Looks for save files that are in no backup. */
  findLoose: (where: LooseWhere) => Promise<LooseFound | null>;
  /** Puts them into `t`'s save; throws with the reason when it can't. */
  restoreLoose: (p: LoosePick, t: UsbRestoreTarget) => Promise<void>;
  onShowAll?: () => void;
  onClose: () => void;
  onDone?: () => void;
}) {
  const tr = useTr();
  const [backups, setBackups] = useState<UsbBackup[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<UsbBackup | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const [cutShort, setCutShort] = useState<ReadonlySet<string>>(new Set());
  const [loose, setLoose] = useState<LoosePick | null>(null);

  useEffect(() => {
    let live = true;
    setBackups(null);
    setError(null);
    load(titleId)
      .then((b) => live && setBackups(b))
      .catch((e) => live && setError(humanizeCaught(e)));
    return () => {
      live = false;
    };
  }, [load, titleId]);

  /** Looks into `b` before it asks for whom: one without a save stays in the list and says so. */
  async function pick(b: UsbBackup) {
    const key = keyOf(b);
    setChecking(key);
    // Not readable now: the restore says why.
    const whole = await isWhole(b).catch(() => true);
    setChecking(null);
    if (whole) setPicked(b);
    else setCutShort((s) => new Set(s).add(key));
  }

  if (picked) {
    const targets = usbRestoreTargets(users, saves, picked.titleId);
    return (
      <CopyToUserDialog
        title={tr("saves_usb_restore_title", undefined, "Restore from a USB backup")}
        game={gameName(picked.titleId)}
        source={{ kind: "backup", when: usbStampLabel(picked.stamp) }}
        targets={targets}
        run={(t) => restore(picked, t)}
        onClose={() => setPicked(null)}
        onDone={onDone}
      />
    );
  }

  if (loose) {
    return (
      <CopyToUserDialog
        title={tr("saves_usb_restore_title", undefined, "Restore from a USB backup")}
        game={gameName(loose.titleId)}
        source={{ kind: "backup", when: loose.file.path }}
        targets={usbRestoreTargets(users, saves, loose.titleId)}
        run={(t) => restoreLoose(loose, t)}
        onClose={() => setLoose(null)}
        onDone={onDone}
      />
    );
  }

  const noTargets = usbRestoreTargets(users, saves, titleId ?? "").length === 0;
  return (
    <Modal
      open
      onClose={onClose}
      title={tr("saves_usb_restore_title", undefined, "Restore from a USB backup")}
      titleIcon={<HardDrive size={16} />}
      size="md"
      bodyClassName="p-4 sm:p-5"
    >
      <div className="flex flex-col gap-3" data-testid="usb-backups">
        <p className="text-sm">
          {tr(
            "saves_usb_restore_intro",
            { path: base },
            "Backups on the drive at {path}. One from another account, such as a backup made before a factory reset, can go to any user here: it becomes that user's save.",
          )}
        </p>
        {noTargets && (
          <p className="text-xs text-[var(--color-warn)]" role="status" data-testid="usb-backups-no-users">
            {tr(
              "saves_usb_restore_no_users",
              undefined,
              "This PS5 lists no users yet. Sign in on the PS5, start any game once and save, then look again.",
            )}
          </p>
        )}
        {error ? (
          <p className="text-sm text-[var(--color-bad)]" role="alert">
            {tr("saves_usb_restore_list_failed", { error }, "Couldn't read the drive: {error}")}
          </p>
        ) : backups === null ? (
          <p className="flex items-center gap-2 text-sm" role="status">
            <Spinner size={12} tone="inherit" />
            {tr("saves_usb_restore_loading", undefined, "Looking for backups on the drive…")}
          </p>
        ) : backups.length === 0 ? (
          <p className="text-sm text-[var(--color-muted)]" data-testid="usb-backups-none">
            {tr("saves_usb_restore_none", { path: base }, "No backups found at {path}.")}
          </p>
        ) : (
          <ul className="flex max-h-[50vh] flex-col gap-1 overflow-y-auto">
            {backups.map((b) => {
              const key = keyOf(b);
              return (
                <UsbBackupRow
                  key={key}
                  b={b}
                  users={users}
                  gameName={gameName}
                  cutShort={cutShort.has(key)}
                  checking={checking === key}
                  disabled={noTargets || checking !== null}
                  onPick={() => void pick(b)}
                />
              );
            })}
          </ul>
        )}
        <LooseSaves
          titleId={titleId}
          games={looseGames([...gameIds, ...saves.map((s) => s.title_id)], gameName)}
          gameName={gameName}
          find={findLoose}
          onRestore={setLoose}
          disabled={noTargets}
        />
        <div className="flex flex-wrap justify-end gap-2">
          {titleId && onShowAll && (
            <Button variant="ghost" size="sm" onClick={onShowAll}>
              {tr("saves_usb_restore_show_all", undefined, "Show every game")}
            </Button>
          )}
          <Button variant="secondary" size="sm" onClick={onClose}>
            {tr("saves_copy_close", undefined, "Close")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
