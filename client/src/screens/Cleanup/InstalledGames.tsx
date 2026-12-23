import { useEffect, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { Link } from "react-router";

import type { InstalledTitle } from "../../api/ps5";
import { GameIcon, Spinner } from "../../components";
import { formatBytes } from "../../lib/format";
import { gamePath } from "../../lib/gamePage";
import { gamesWithCopy } from "../../lib/spacePlan";
import { playFor, useTrackedPlay } from "../../lib/trackedPlay";
import { loadCollection, useCollectionStore } from "../../state/collection";
import { useLangStore, useTr } from "../../state/lang";
import { libraryForHost, useLibraryStore } from "../../state/library";
import { formatLastSeen, usePlayTimeStore } from "../../state/playTime";
import { bySize, consoleSizeSources, installedSize, isOnDrive, type InstalledSize, type SizedTitle } from "./installedSizes";

/** Games read at a time: the console answers one title's files in a moment, not a hundred's. */
const READERS = 2;

/** Each game's size, read one after another while this is on screen: undefined until read. */
function useInstalledSizes(host: string, titles: readonly InstalledTitle[]) {
  const [sizes, setSizes] = useState<ReadonlyMap<string, InstalledSize | null>>(() => new Map());
  // By value: the same list read again must not start over.
  const ids = titles.map((t) => t.titleId).join(",");
  useEffect(() => {
    setSizes(new Map());
    const from = consoleSizeSources(host, libraryForHost(useLibraryStore.getState(), host).entries ?? []);
    const queue = [...titles];
    let live = true;
    const read = async () => {
      for (let t = queue.shift(); t && live; t = queue.shift()) {
        const { titleId } = t;
        const size = await installedSize(t, from).catch(() => null);
        if (live) setSizes((m) => new Map(m).set(titleId, size));
      }
    };
    for (let i = 0; i < READERS; i++) void read();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, ids]);
  return sizes;
}

/**
 * The installed games with the room each takes and when it was last played, largest first. Only a
 * way to each game's page, where its own Uninstall asks: nothing is ticked or removed here.
 * `drive`: only those on it, once their place is known.
 */
export function InstalledGames({
  host,
  titles,
  drive,
  volumes = [],
}: {
  host: string;
  titles: readonly InstalledTitle[];
  drive?: string;
  volumes?: string[];
}) {
  const tr = useTr();
  const lang = useLangStore((s) => s.lang);
  const byHost = usePlayTimeStore((s) => s.byHost);
  const lastSeenByHost = usePlayTimeStore((s) => s.lastSeenByHost);
  const tracked = useTrackedPlay(host);
  const sizes = useInstalledSizes(host, titles);
  // Null until the collection was read: "no copy" is not said on a guess.
  const games = useCollectionStore((s) => s.library?.games);
  useEffect(() => {
    if (!useCollectionStore.getState().library) void loadCollection();
  }, []);
  const copies = useMemo(() => (games ? gamesWithCopy(games) : null), [games]);
  const rows = titles
    .map((title): SizedTitle => ({
      title,
      size: sizes.get(title.titleId),
      lastPlayedMs: playFor(tracked, { byHost, lastSeenByHost }, host, title.titleId).lastSeenMs || null,
    }))
    .filter((r) => !drive || isOnDrive(r.size, drive, volumes))
    .sort(bySize);
  const reading = sizes.size < titles.length;
  return (
    <div data-testid="installed-games">
      {reading && (
        <p className="mb-2 flex items-center gap-2 text-xs text-[var(--color-muted)]" role="status">
          <Spinner size={12} />
          <span className="tabular-nums">
            {tr("cleanup_games_reading", { done: sizes.size, total: titles.length }, "Reading sizes: {done} of {total}")}
          </span>
        </p>
      )}
      {!reading && rows.length === 0 && (
        <p className="text-xs text-[var(--color-muted)]">
          {tr("cleanup_games_none", undefined, "No installed game of a known size on this drive.")}
        </p>
      )}
      <ul className="max-h-[50vh] divide-y divide-[var(--color-border)] overflow-y-auto">
        {rows.map(({ title: t, size, lastPlayedMs }) => (
          <li key={t.titleId}>
            <Link
              to={gamePath(t.titleId)}
              className="flex min-h-11 items-center gap-3 px-1 py-2 hover:bg-[var(--color-surface-3)]"
              data-testid="installed-game"
            >
              <GameIcon host={host} titleId={t.titleId} label={t.titleName} size={32} rounded="rounded" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-[var(--color-text)]">{t.titleName || t.titleId}</span>
                <span className="block text-xs text-[var(--color-muted)]">
                  {lastPlayedMs === null
                    ? tr("cleanup_plan_played_unknown", undefined, "Last played: unknown")
                    : tr("cleanup_plan_played", { when: formatLastSeen(lastPlayedMs, undefined, lang) }, "Last played {when}")}
                  {t.origin === "pkg" && copies && !copies.has(t.titleId.toUpperCase()) && (
                    <span className="text-[var(--color-warn)]">
                      {" · "}
                      {tr("cleanup_games_no_copy", undefined, "You have no copy to install again")}
                    </span>
                  )}
                </span>
              </span>
              <span className="shrink-0 text-end text-sm tabular-nums text-[var(--color-text)]">
                {size
                  ? formatBytes(size.bytes)
                  : size === null && (
                      <span className="text-xs text-[var(--color-muted)]">
                        {tr("cleanup_games_size_unknown", undefined, "Size not known")}
                      </span>
                    )}
              </span>
              <ChevronRight size={14} aria-hidden className="shrink-0 text-[var(--color-muted)] rtl:rotate-180" />
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
