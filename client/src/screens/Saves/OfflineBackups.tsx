import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, History, MonitorSmartphone, RotateCcw } from "lucide-react";

import type { ProfileUser, SaveEntry } from "../../api/ps5";
import { saveBackupApi, serverBackupApi, type SaveBackupFile } from "../../api/saveBackup";
import { Button, GameIcon, Spinner } from "../../components";
import { hostOf } from "../../lib/addr";
import { formatBytes } from "../../lib/format";
import { useConnectionStore } from "../../state/connection";
import { useLangStore, useTr } from "../../state/lang";
import { fromConsoleText, useMadeOn, useOtherConsoles } from "./backupConsoles";
import { RestoreToConsoleDialog } from "./RestoreToConsoleDialog";
import CopyToUserDialog from "./CopyToUserDialog";
import { stampLabel, UnreadPlaces } from "../GameHub/SaveBackupsList";
import { readBackups, type BackupsRead, type ListedBackup } from "../GameHub/readBackups";
import { MomentPicture, MomentWords } from "../GameHub/SaveMoment";
import { backupAgo, backupKey } from "./backupStatus";
import { useSaveGameName, useSaveNames } from "./gameNames";
import { backupRestoreTargets, isConsoleSaveTitle, isPs4, type RestoreRefusal } from "./missingBackups";
import { matchesQuery } from "./saveList";
import { newSavePath, userName, type UsbRestoreTarget } from "./saveUsers";

export interface LatestBackup {
  title_id: string;
  user_id: number;
  stamp: string;
  /** The PS5 it was made on, when the engine can tell. */
  made_on?: string;
}

/** A PS5 user as the save folders name it, for telling two users' backups apart with no PS5 to
 *  ask for their names. */
export const userHex = (id: number) => (id >>> 0).toString(16).padStart(8, "0");

/** The games with a backup, the newest first, that match the search. */
export function offlineRows(
  latest: readonly LatestBackup[],
  query: string,
  nameOf: (id: string) => string | undefined,
): LatestBackup[] {
  return latest
    .filter((b) => matchesQuery([nameOf(b.title_id), b.title_id, userHex(b.user_id)], query))
    .sort((a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : a.title_id.localeCompare(b.title_id)));
}

const NO_NAMES: ReadonlyMap<string, string> = new Map();

/** The connected PS5 a backup can be put back on, to a user picked there. */
export interface RestoreInto {
  host: string;
  users: readonly ProfileUser[];
  saves: readonly SaveEntry[];
  onDone: () => void;
}

/** What is backed up, with no PS5 connected: read from this computer's backup folder and the
 *  network share alone. Only to look at: restoring needs the console. Nothing while there is no
 *  backup at all. */
export default function OfflineBackups() {
  const tr = useTr();
  const others = useOtherConsoles(useConnectionStore((s) => s.host));
  const [latest, setLatest] = useState<LatestBackup[]>([]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let live = true;
    saveBackupApi
      .latest()
      .then((r) => {
        if (!live) return;
        setLatest(r.latest);
        setNow(Date.now());
      })
      .catch(() => {
        // No engine, or one without backups: nothing to show.
      });
    return () => {
      live = false;
    };
  }, []);
  if (latest.length === 0) return null;
  return (
    <section className="mt-6" aria-labelledby="saves-offline" data-testid="saves-offline">
      <h2 id="saves-offline" className="flex items-center gap-2 text-sm font-semibold">
        <History size={14} aria-hidden />
        {tr("saves_offline_title", { n: latest.length }, "Backed-up saves ({n})")}
      </h2>
      <p className="mt-1 text-xs text-[var(--color-muted)]">
        {others.length > 0
          ? tr(
              "saves_offline_hint_others",
              undefined,
              "What's in your backup folder and on your network share. Connect the PS5 to restore one there, or restore a PS5 save to another PS5.",
            )
          : tr(
              "saves_offline_hint",
              undefined,
              "What's in your backup folder and on your network share. Connect the PS5 to restore one.",
            )}
      </p>
      <BackupRows latest={latest} now={now} />
    </section>
  );
}

/** One row per game and user with a backup, with a search once there are many. `into`: each can be
 *  restored to a user of the connected PS5. */
export function BackupRows({
  latest,
  now,
  into,
}: {
  latest: readonly LatestBackup[];
  now: number;
  into?: RestoreInto;
}) {
  const tr = useTr();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const folders = useMemo(() => latest.map((b) => b.title_id), [latest]);
  const names = useSaveNames(folders, NO_NAMES, NO_NAMES);
  const rows = useMemo(() => offlineRows(latest, query, (id) => names.get(id)), [latest, query, names]);
  const manyUsers = new Set(latest.map((b) => b.user_id >>> 0)).size > 1;
  return (
    <>
      {latest.length > 8 && (
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={tr("saves_search_placeholder", undefined, "Search by game, ID or user")}
          aria-label={tr("saves_search_label", undefined, "Search saves")}
          className="mt-3 w-full rounded-[var(--radius-control)] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm"
        />
      )}
      {rows.length === 0 && (
        <p className="mt-3 text-sm text-[var(--color-muted)]">
          {tr("saves_search_none", { query }, "No save matches “{query}”.")}
        </p>
      )}
      <ul className="mt-3 space-y-2">
        {rows.map((b) => {
          const key = backupKey(b.title_id, b.user_id);
          return (
            <Row
              key={key}
              b={b}
              now={now}
              showUser={manyUsers || !!into}
              into={into}
              open={open === key}
              onToggle={() => setOpen((o) => (o === key ? null : key))}
            />
          );
        })}
      </ul>
    </>
  );
}

/** Whose a backup is: the user's name on the connected PS5, or that they are not on it; with no
 *  PS5 to ask, the number its folders use. */
function useWhose(users: readonly ProfileUser[] | undefined): (userId: number) => string {
  const tr = useTr();
  return (id) =>
    !users?.length
      ? tr("saves_offline_user", { id: userHex(id) }, "User {id}")
      : (userName(id, users) ?? tr("saves_missing_user", undefined, "From a user not on this PS5"));
}

function Row({
  b,
  now,
  showUser,
  into,
  open,
  onToggle,
}: {
  b: LatestBackup;
  now: number;
  showUser: boolean;
  into?: RestoreInto;
  open: boolean;
  onToggle: () => void;
}) {
  const tr = useTr();
  const lang = useLangStore((s) => s.lang);
  const ref = useRef<HTMLLIElement>(null);
  const { name, coverUrl, gameId } = useSaveGameName(b.title_id, ref);
  const whose = useWhose(into?.users);
  const host = useConnectionStore((s) => s.host);
  const from = useMadeOn(into?.host ?? host)(b);
  const ago = backupAgo(b.stamp, now, lang);
  return (
    <li ref={ref} className="rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)]">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-start"
      >
        <GameIcon host="" titleId={gameId} fallbackSrc={coverUrl} label={name} size={32} rounded="rounded" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{name ?? b.title_id}</span>
          <span className="block truncate text-xs text-[var(--color-muted)]">
            {[
              name ? b.title_id : null,
              // With a PS5 connected, "not on this PS5" says less than which one it is from.
              showUser && !(into && from.elsewhere) ? whose(b.user_id) : null,
              from.elsewhere || (!into && from.name) ? fromConsoleText(from, tr) : null,
              ago ? tr("saves_backed_up_ago", { when: ago }, "Backed up {when}") : stampLabel(b.stamp, lang),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </span>
        <ChevronDown size={14} aria-hidden className={`shrink-0 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div className="border-t border-[var(--color-border)] px-3 py-2">
          <GameBackupVersions titleId={b.title_id} user={b.user_id} game={name ?? b.title_id} into={into} />
        </div>
      )}
    </li>
  );
}

const REFUSED: Record<RestoreRefusal, [key: string, text: string]> = {
  "ps4-no-save": [
    "saves_missing_ps4_no_save",
    "This is a PS4 save. Start the game once on this PS5 as that user and save, then it can be restored here.",
  ],
  "ps4-other-user": [
    "saves_missing_ps4_other_user",
    "This is a PS4 save of a user who isn't on this PS5. A PS4 save can't be given to another user.",
  ],
  "no-users": [
    "saves_usb_restore_no_users",
    "This PS5 lists no users yet. Sign in on the PS5, start any game once and save, then look again.",
  ],
};

/** A game's backups, newest first, read when shown (a share may be slow to list): `user`'s, or
 *  those `mine` picks. With `into`, each can be restored to a user of that PS5. */
export function GameBackupVersions({
  titleId,
  user,
  mine,
  game,
  into,
  showUser = false,
  heading,
  empty = null,
}: {
  titleId: string;
  user?: number;
  mine?: (b: SaveBackupFile) => boolean;
  game: string;
  into?: RestoreInto;
  showUser?: boolean;
  /** Said above the list, when there is one. */
  heading?: string;
  /** Shown when every place was read and none has one. */
  empty?: ReactNode;
}) {
  const tr = useTr();
  const lang = useLangStore((s) => s.lang);
  const whose = useWhose(into?.users);
  const selected = useConnectionStore((s) => s.host);
  const host = into?.host ?? selected;
  const where = useMadeOn(host);
  const others = useOtherConsoles(host);
  const ps4 = isPs4(titleId);
  const [elsewhere, setElsewhere] = useState<{ v: ListedBackup; here: boolean } | null>(null);
  const [read, setRead] = useState<BackupsRead | null>(null);
  const [again, setAgain] = useState(0);
  const [picked, setPicked] = useState<ListedBackup | null>(null);
  const restored = useRef(false);
  useEffect(() => {
    let live = true;
    // The engine lists nothing for a share that isn't set up.
    void readBackups(
      titleId,
      { folder: true, server: true },
      (x) => user === undefined || x.user_id >>> 0 === user >>> 0,
    ).then((r) => {
      if (live) setRead(r);
    });
    return () => {
      live = false;
    };
  }, [titleId, user, again]);
  if (!read) return <Spinner size={12} />;
  const list = mine ? read.backups.filter(mine) : read.backups;
  const targetsOf = (v: ListedBackup) =>
    into ? backupRestoreTargets(v, into.users, into.saves) : { targets: [], refused: null };
  const refused = [...new Set(list.map((v) => targetsOf(v).refused))].filter((r) => r !== null);
  return (
    <div className="text-xs" data-testid="game-backup-versions">
      {list.length === 0 && read.unread.length === 0 && empty}
      {list.length > 0 && heading && <p className="mb-2 mt-3 text-sm">{heading}</p>}
      <ul className="space-y-1">
        {list.map((v) => (
          <li key={`${v.server ? "s" : "l"}:${v.file}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
            <MomentPicture moment={v.moment} when={stampLabel(v.stamp, lang)} />
            <span className="min-w-0 flex-1 basis-56">
              <MomentWords moment={v.moment} />
              {stampLabel(v.stamp, lang)} · {formatBytes(v.size)}
              {showUser && !(into && where(v).elsewhere) && ` · ${whose(v.user_id)}`}
              {(where(v).elsewhere || (!into && where(v).name)) && ` · ${fromConsoleText(where(v), tr)}`}
              {v.server && (
                <span className="ms-2 rounded-full bg-[var(--color-surface-2)] px-2 py-0.5 text-[11px] text-[var(--color-muted)]">
                  {tr("save_backup_on_server", undefined, "On the server")}
                </span>
              )}
            </span>
            {into && !ps4 && where(v).elsewhere && targetsOf(v).targets.length > 0 && (
              <Button
                variant="secondary"
                size="sm"
                leftIcon={<RotateCcw size={12} />}
                onClick={() => setElsewhere({ v, here: true })}
                data-testid="missing-backup-restore-here"
              >
                {tr("save_backup_restore_here", undefined, "Restore to this PS5…")}
              </Button>
            )}
            {(ps4 || !where(v).elsewhere) && targetsOf(v).targets.length > 0 && (
              <Button
                variant="secondary"
                size="sm"
                leftIcon={<RotateCcw size={12} />}
                onClick={() => setPicked(v)}
                data-testid="missing-backup-restore"
              >
                {tr("saves_usb_restore_to", undefined, "Restore to…")}
              </Button>
            )}
            {!ps4 && !(into && where(v).elsewhere) && isConsoleSaveTitle(titleId) && others.length > 0 && (
              <Button
                variant="ghost"
                size="sm"
                className="max-w-full"
                leftIcon={<MonitorSmartphone size={12} />}
                onClick={() => setElsewhere({ v, here: false })}
                data-testid="backup-restore-to-console"
              >
                {tr("save_backup_restore_to_console", undefined, "Restore to another PS5…")}
              </Button>
            )}
          </li>
        ))}
      </ul>
      {refused.map((r) => (
        <p key={r} className="mt-1 text-[var(--color-muted)]" data-testid="missing-backup-refused">
          {tr(REFUSED[r][0], undefined, REFUSED[r][1])}
        </p>
      ))}
      {ps4 && isConsoleSaveTitle(titleId) && list.length > 0 && others.length > 0 && (
        <p className="mt-1 text-[var(--color-muted)]" data-testid="backup-ps4-other-ps5">
          {tr("saves_backup_ps4_other_ps5", undefined, "This is a PS4 save. It can't be restored to another PS5 yet.")}
        </p>
      )}
      {read.unread.length > 0 && (
        <UnreadPlaces
          unread={read.unread}
          onRetry={() => {
            setRead(null);
            setAgain((n) => n + 1);
          }}
        />
      )}
      {elsewhere && (
        <RestoreToConsoleDialog
          backup={elsewhere.v}
          when={stampLabel(elsewhere.v.stamp, lang)}
          game={game}
          host={host}
          here={elsewhere.here}
          onClose={() => {
            setElsewhere(null);
            if (restored.current) into?.onDone();
          }}
          onDone={() => {
            restored.current = elsewhere.here;
          }}
        />
      )}
      {picked && into && (
        <CopyToUserDialog
          title={tr("saves_missing_restore_title", { game }, "Restore {game}")}
          game={game}
          source={{ kind: "backup", when: stampLabel(picked.stamp, lang) }}
          targets={targetsOf(picked).targets}
          run={(t) => restoreTo(into.host, picked, t)}
          onClose={() => {
            setPicked(null);
            // Once closed: a restored save leaves this list, and its "done" would go with the row.
            if (restored.current) into.onDone();
          }}
          onDone={() => {
            restored.current = true;
          }}
        />
      )}
    </div>
  );
}

/** Puts `b` into `t`'s save of the game, or makes it their save when they have none: the engine
 *  keeps the save there first, refuses while the game runs, and makes it theirs when it must. */
async function restoreTo(host: string, b: ListedBackup, t: UsbRestoreTarget): Promise<void> {
  await (b.server ? serverBackupApi : saveBackupApi).restore({
    addr: hostOf(host),
    title_id: b.title_id,
    file: b.file,
    save_path: t.save?.path ?? newSavePath(t.uid, b.title_id),
    user_id: t.uid >>> 0,
  });
}
