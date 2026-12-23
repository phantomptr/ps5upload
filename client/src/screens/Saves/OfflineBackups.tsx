import { useEffect, useMemo, useState } from "react";
import { ChevronDown, History } from "lucide-react";

import { saveBackupApi } from "../../api/saveBackup";
import { GameIcon, Spinner } from "../../components";
import { formatBytes } from "../../lib/format";
import { useLangStore, useTr } from "../../state/lang";
import { stampLabel, UnreadPlaces } from "../GameHub/SaveBackupsList";
import { readBackups, type BackupsRead } from "../GameHub/readBackups";
import { MomentPicture, MomentWords } from "../GameHub/SaveMoment";
import { backupAgo, backupKey } from "./backupStatus";
import { useSaveGameName, useSaveNames } from "./gameNames";
import { matchesQuery } from "./saveList";

export interface LatestBackup {
  title_id: string;
  user_id: number;
  stamp: string;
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

/** What is backed up, with no PS5 connected: read from this computer's backup folder and the
 *  network share alone. Only to look at: restoring needs the console. Nothing while there is no
 *  backup at all. */
export default function OfflineBackups() {
  const tr = useTr();
  const [latest, setLatest] = useState<LatestBackup[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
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
  const folders = useMemo(() => latest.map((b) => b.title_id), [latest]);
  const names = useSaveNames(folders, NO_NAMES, NO_NAMES);
  const rows = useMemo(() => offlineRows(latest, query, (id) => names.get(id)), [latest, query, names]);
  const manyUsers = new Set(latest.map((b) => b.user_id >>> 0)).size > 1;
  if (latest.length === 0) return null;
  return (
    <section className="mt-6" aria-labelledby="saves-offline" data-testid="saves-offline">
      <h2 id="saves-offline" className="flex items-center gap-2 text-sm font-semibold">
        <History size={14} aria-hidden />
        {tr("saves_offline_title", { n: latest.length }, "Backed-up saves ({n})")}
      </h2>
      <p className="mt-1 text-xs text-[var(--color-muted)]">
        {tr(
          "saves_offline_hint",
          undefined,
          "What's in your backup folder and on your network share. Connect the PS5 to restore one.",
        )}
      </p>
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
              user={manyUsers ? userHex(b.user_id) : null}
              open={open === key}
              onToggle={() => setOpen((o) => (o === key ? null : key))}
            />
          );
        })}
      </ul>
    </section>
  );
}

function Row({
  b,
  now,
  user,
  open,
  onToggle,
}: {
  b: LatestBackup;
  now: number;
  user: string | null;
  open: boolean;
  onToggle: () => void;
}) {
  const tr = useTr();
  const lang = useLangStore((s) => s.lang);
  const { name, coverUrl, gameId } = useSaveGameName(b.title_id);
  const ago = backupAgo(b.stamp, now, lang);
  return (
    <li className="rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)]">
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
              user ? tr("saves_offline_user", { id: user }, "User {id}") : null,
              ago ? tr("saves_backed_up_ago", { when: ago }, "Backed up {when}") : stampLabel(b.stamp, lang),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </span>
        <ChevronDown size={14} aria-hidden className={`shrink-0 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && <Versions b={b} />}
    </li>
  );
}

/** Every version of one save, read when its row is opened (a share may be slow to list). */
function Versions({ b }: { b: LatestBackup }) {
  const tr = useTr();
  const lang = useLangStore((s) => s.lang);
  const [read, setRead] = useState<BackupsRead | null>(null);
  const [again, setAgain] = useState(0);
  const list = read?.backups ?? null;
  useEffect(() => {
    let live = true;
    const mine = (x: { user_id: number }) => x.user_id >>> 0 === b.user_id >>> 0;
    // The engine lists nothing for a share that isn't set up.
    void readBackups(b.title_id, { folder: true, server: true }, mine).then((r) => {
      if (live) setRead(r);
    });
    return () => {
      live = false;
    };
  }, [b.title_id, b.user_id, again]);
  return (
    <div className="border-t border-[var(--color-border)] px-3 py-2 text-xs">
      {list === null ? (
        <Spinner size={12} />
      ) : (
        <ul className="space-y-1">
          {list.map((v) => (
            <li key={`${v.server ? "s" : "l"}:${v.file}`} className="flex items-center gap-2 tabular-nums">
              <MomentPicture moment={v.moment} when={stampLabel(v.stamp, lang)} />
              <span className="min-w-0">
                <MomentWords moment={v.moment} />
                {stampLabel(v.stamp, lang)} · {formatBytes(v.size)}
                {v.server && (
                  <span className="ms-2 rounded-full bg-[var(--color-surface-2)] px-2 py-0.5 text-[11px] text-[var(--color-muted)]">
                    {tr("save_backup_on_server", undefined, "On the server")}
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      {read && read.unread.length > 0 && (
        <UnreadPlaces
          unread={read.unread}
          onRetry={() => {
            setRead(null);
            setAgain((n) => n + 1);
          }}
        />
      )}
    </div>
  );
}
