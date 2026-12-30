import { useEffect, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { Link } from "react-router";

import type { InstalledTitle } from "../../api/ps5";
import { GameIcon, Spinner } from "../../components";
import { mgmtAddr, transferAddr } from "../../lib/addr";
import { formatBytes } from "../../lib/format";
import { gamePath } from "../../lib/gamePage";
import { gamesWithCopy } from "../../lib/spacePlan";
import { playFor, useTrackedPlay } from "../../lib/trackedPlay";
import { loadCollection, useCollectionStore } from "../../state/collection";
import { useLangStore, useTr } from "../../state/lang";
import { libraryForHost, useLibraryStore } from "../../state/library";
import { formatLastSeen, usePlayTimeStore } from "../../state/playTime";
import { saveGames } from "../Saves/gameNames";
import {
  PART_ORDER,
  programParts,
  readUserFiles,
  totalOf,
  userParts,
  type Part,
  type PartKind,
  type Parts,
  type UserFiles,
} from "./gameParts";
import {
  bySize,
  consoleSizeSources,
  installedSize,
  isOnDrive,
  type InstalledSize,
  type SizedTitle,
  type SizeSources,
} from "./installedSizes";
import { MeasureFolder } from "./MeasureFolder";

/** Games read at a time: the console answers one title's files in a moment, not a hundred's. */
const READERS = 2;

/** One game as read: its size for the list, and what it is made of (`whole` only). */
interface Read {
  size: InstalledSize | null;
  parts?: Parts;
  /** The folder it runs from, when nobody measured that yet. */
  unmeasured?: string;
}

/** Each game's size, read one after another while this is on screen: undefined until read. */
function useInstalledSizes(host: string, titles: readonly InstalledTitle[], whole: boolean) {
  const [sizes, setSizes] = useState<ReadonlyMap<string, Read>>(() => new Map());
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
        const read = await readGame(t, from, whole);
        if (live) setSizes((m) => new Map(m).set(titleId, read));
      }
    };
    for (let i = 0; i < READERS; i++) void read();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, ids, whole]);
  /** One game again, once its folder was measured. */
  const again = (t: InstalledTitle) => {
    const from = consoleSizeSources(host, libraryForHost(useLibraryStore.getState(), host).entries ?? []);
    void readGame(t, from, whole).then((read) => setSizes((m) => new Map(m).set(t.titleId, read)));
  };
  return { sizes, again };
}

async function readGame(t: InstalledTitle, from: SizeSources, whole: boolean): Promise<Read> {
  if (!whole) return { size: await installedSize(t, from).catch(() => null) };
  const folder = t.origin === "pkg" ? null : await installedSize(t, from).catch(() => null);
  const path = t.source.replace(/\/+$/, "");
  // A mounted image is no room taken where it is mounted: its image is what counts.
  const measurable = t.origin === "registered" && !t.imageBacked && path && !/^\/mnt\/(ps5upload|shadowmnt)\//.test(path);
  return {
    size: null,
    parts: await programParts(t, folder, from.inventory),
    ...(measurable && !folder ? { unmeasured: path } : {}),
  };
}

/** Every user's saves and captures, read once while the list is on screen; null until then. */
function useUserFiles(host: string, on: boolean): UserFiles | null {
  const [files, setFiles] = useState<UserFiles | null>(null);
  useEffect(() => {
    setFiles(null);
    if (!on) return;
    let live = true;
    void readUserFiles(mgmtAddr(host)).then((f) => live && setFiles(f));
    return () => {
      live = false;
    };
  }, [host, on]);
  return files;
}

const PART_LABEL: Record<PartKind, [key: string, fallback: string]> = {
  game: ["library_row_kind_game", "Game"],
  update: ["queue_kind_update", "Update"],
  addons: ["game_hub_addons", "Add-ons"],
  saves: ["game_hub_saves", "Saves"],
  screenshots: ["screenshots", "Screenshots"],
  clips: ["videos", "Video clips"],
};

/** "5.00 GiB", or "at least 5.00 GiB" when some of it could not be read. */
function PartSize({ part }: { part: Part | null }) {
  const tr = useTr();
  if (!part) return tr("cleanup_games_size_unknown", undefined, "Size not known");
  const size = formatBytes(part.bytes);
  return part.atLeast ? tr("installed_uninstall_size_at_least", { size }, "at least {size}") : size;
}

/**
 * The installed games with the room each takes and when it was last played, largest first. Only a
 * way to each game's page, where its own Uninstall asks: nothing is ticked or removed here.
 * `drive`: only those on it, once their place is known, with what goes when they are uninstalled.
 * Without it, each game shows all it takes: update, add-ons, saves and captures too.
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
  const whole = !drive;
  const { sizes, again } = useInstalledSizes(host, titles, whole);
  const userFiles = useUserFiles(host, whole);
  // Null until the collection was read: "no copy" is not said on a guess.
  const games = useCollectionStore((s) => s.library?.games);
  useEffect(() => {
    if (!useCollectionStore.getState().library) void loadCollection();
  }, []);
  const copies = useMemo(() => (games ? gamesWithCopy(games) : null), [games]);
  // Once per list read, not per row drawn: there can be thousands of captures.
  const users = useMemo(() => {
    const out = new Map<string, Parts>();
    if (!userFiles) return out;
    const shared = [...saveGames(titles)];
    for (const t of titles) {
      const own = t.titleId.toUpperCase();
      const saveIds = new Set([own, ...shared.filter(([, id]) => id === own).map(([folder]) => folder)]);
      out.set(t.titleId, userParts(t, saveIds, userFiles));
    }
    return out;
  }, [titles, userFiles]);
  const rows = titles
    .map((title): SizedTitle & { parts?: Parts; unmeasured?: string } => {
      const read = sizes.get(title.titleId);
      const parts = read?.parts && { ...read.parts, ...users.get(title.titleId) };
      const total = parts && totalOf(parts);
      return {
        title,
        parts,
        unmeasured: read?.unmeasured,
        size: parts ? total && { bytes: total.bytes, path: "" } : read?.size,
        lastPlayedMs: playFor(tracked, { byHost, lastSeenByHost }, host, title.titleId).lastSeenMs || null,
      };
    })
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
        {rows.map(({ title: t, size, parts, unmeasured, lastPlayedMs }) => (
          <li key={t.titleId} data-testid="installed-game-row">
            <Link
              to={gamePath(t.titleId)}
              className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-1 py-2 hover:bg-[var(--color-surface-3)]"
              data-testid="installed-game"
            >
              <GameIcon host={host} titleId={t.titleId} label={t.titleName} size={32} rounded="rounded" />
              <span className="min-w-0 flex-1 basis-[9rem]">
                <span className="block break-words text-sm font-medium text-[var(--color-text)]">{t.titleName || t.titleId}</span>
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
              <span className="ms-auto shrink-0 text-end text-sm tabular-nums text-[var(--color-text)]">
                {size
                  ? <PartSize part={(parts && totalOf(parts)) ?? size} />
                  : size === null && (
                      <span className="text-xs text-[var(--color-muted)]">
                        {tr("cleanup_games_size_unknown", undefined, "Size not known")}
                      </span>
                    )}
              </span>
              <ChevronRight size={14} aria-hidden className="shrink-0 text-[var(--color-muted)] rtl:rotate-180" />
            </Link>
            {parts && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pb-3 ps-1 text-xs text-[var(--color-muted)] sm:ps-12">
                {PART_ORDER.map((kind) => {
                  const part = parts[kind];
                  return part === undefined ? null : (
                    <span key={kind} data-part={kind} className="tabular-nums">
                      {tr(PART_LABEL[kind][0], undefined, PART_LABEL[kind][1])}{" "}
                      <span className="text-[var(--color-text)]">
                        <PartSize part={part} />
                      </span>
                    </span>
                  );
                })}
                {unmeasured && (
                  <MeasureFolder
                    addr={transferAddr(host)}
                    path={unmeasured}
                    name={t.titleName || t.titleId}
                    onKnown={() => again(t)}
                  />
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
