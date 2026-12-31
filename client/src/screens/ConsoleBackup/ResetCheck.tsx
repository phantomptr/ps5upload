// "Before you reset this PS5" in Backup & Restore: which saves a reset would lose, and which have
// no copy for other PS5s. The engine looks (save_reset_check.rs); nothing is changed.
import { useState, type ReactNode } from "react";
import { ShieldCheck } from "lucide-react";

import { Button, Card, ErrorCard, SuccessCard, WarningCard } from "../../components";
import { profileInfo, type ProfileUser } from "../../api/ps5";
import { saveBackupApi, type ResetCheck as Check, type ResetSave } from "../../api/saveBackup";
import { formatDate } from "../../lib/formatDate";
import { humanizeCaught } from "../../lib/humanizeError";
import { pickerStartFolder } from "../../lib/pickerLastFolder";
import { useTr } from "../../state/lang";
import { getSavePath } from "../../state/saveSettings";
import { userHex, userName } from "../Saves/saveUsers";

/** What the check found, the saves that would be lost first. */
export function ResetCheckResult({
  check,
  users,
  game,
}: {
  check: Check;
  users: readonly ProfileUser[];
  /** A game by its name. */
  game: (titleId: string) => ReactNode;
}) {
  const tr = useTr();
  const of = (state: ResetSave["state"]) => check.saves.filter((s) => s.state === state);
  const [none, old, sealed] = [of("none"), of("old"), of("sealed")];
  const notCounted = check.not_counted ?? [];
  const fix = tr("cb_reset_fix", undefined, "Back these saves up below or in Save Data, then check again.");
  const list = (saves: ResetSave[], hint: string) => (
    <>
      <ul className="space-y-1">
        {saves.map((s) => (
          <li key={`${s.title_id}-${s.user_id}`} className="break-words">
            {game(s.title_id)} · {userName(s.user_id, users) ?? userHex(s.user_id)}
            {s.backup_at !== null && ` · ${formatDate(new Date(s.backup_at * 1000))}`}
          </li>
        ))}
      </ul>
      <span className="mt-1 block">{hint}</span>
    </>
  );
  return (
    <div className="mt-3 space-y-2" data-testid="cb-reset-result">
      {none.length > 0 && (
        <ErrorCard
          title={tr("cb_reset_none", { n: none.length }, "No backup found outside this PS5: {n}")}
          detail={list(none, fix)}
        />
      )}
      {old.length > 0 && (
        <ErrorCard
          title={tr("cb_reset_old", { n: old.length }, "The last backup may be older than the save: {n}")}
          detail={list(old, fix)}
        />
      )}
      {sealed.length > 0 && (
        <WarningCard
          title={tr("cb_reset_sealed", { n: sealed.length }, "Backed up, but without a copy for other PS5s: {n}")}
          detail={list(
            sealed,
            sealed.some((s) => s.title_id.startsWith("CUSA"))
              ? `${fix} ${tr("cb_reset_ps4", undefined, "PS4 saves can't have such a copy.")}`
              : fix,
          )}
        />
      )}
      {notCounted.length > 0 && (
        <WarningCard
          title={tr(
            "cb_reset_m2",
            { drive: notCounted.join(", ") },
            "Backups on the PS5's M.2 drive ({drive}) aren't counted",
          )}
          detail={tr(
            "cb_reset_m2_why",
            undefined,
            "A reset can erase that drive too. Sony's advice is to take it out first. Keep a backup on a USB drive or on this computer as well.",
          )}
        />
      )}
      {check.clock_unread && (
        <WarningCard
          title={tr(
            "cb_reset_clock",
            undefined,
            "The PS5's clock couldn't be read, so the times of older backups couldn't be checked against it. If you aren't sure of a save, back it up again.",
          )}
          detail={<span className="break-words">{check.clock_unread}</span>}
        />
      )}
      {check.unread.length > 0 && (
        <WarningCard
          title={tr("cb_reset_unread", undefined, "Couldn't look here, so backups there aren't counted")}
          detail={
            <ul className="space-y-1">
              {check.unread.map((u) => (
                <li key={u.place} className="break-all">
                  {u.place}: {u.why}
                </li>
              ))}
            </ul>
          }
        />
      )}
      {none.length + old.length + sealed.length === 0 && (
        <SuccessCard
          title={
            check.saves.length === 0
              ? tr("saves_none_title", undefined, "No saves on this PS5.")
              : tr("cb_reset_ok", { n: check.saves.length }, "All {n} saves are backed up as they are now, with a copy for other PS5s.")
          }
          detail={
            check.saves.length === 0
              ? undefined
              : tr(
                  "saves_openable_note",
                  undefined,
                  "The copy for other PS5s holds the save's own files. On another PS5 it can only go into a save of the same game that the user there already has. Games that give every save a name of its own can't take it. Not tried on a real PS5 yet.",
                )
          }
        />
      )}
    </div>
  );
}

export function ResetCheck({
  addr,
  disabled,
  game,
}: {
  addr: string;
  disabled: boolean;
  game: (titleId: string) => ReactNode;
}) {
  const tr = useTr();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [found, setFound] = useState<{ check: Check; users: ProfileUser[] } | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const [check, users] = await Promise.all([
        saveBackupApi.resetCheck({
          addr,
          usb: getSavePath(),
          utc_offset_min: -new Date().getTimezoneOffset(),
          folder: pickerStartFolder("console-backup"),
        }),
        // Names are a nicety: without them the ids show.
        profileInfo(addr)
          .then((p) => p.users ?? [])
          .catch(() => []),
      ]);
      setFound({ check, users });
    } catch (e) {
      setFound(null);
      setError(humanizeCaught(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold">{tr("cb_reset_title", undefined, "Before you reset this PS5")}</h2>
          <p className="text-xs text-[var(--color-muted)]">
            {tr("cb_reset_hint", undefined, "A reset wipes the internal drive. See which saves would be lost.")}
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          leftIcon={<ShieldCheck size={14} />}
          loading={busy}
          disabled={disabled || busy}
          onClick={() => void run()}
          data-testid="cb-reset-check"
        >
          {tr("cb_reset_check", undefined, "Check the saves")}
        </Button>
      </div>
      {error && <p className="mt-2 text-xs text-[var(--color-bad)]">{error}</p>}
      {found && <ResetCheckResult check={found.check} users={found.users} game={game} />}
    </Card>
  );
}
