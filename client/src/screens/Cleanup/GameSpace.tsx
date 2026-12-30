import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderOpen, RotateCw, Square, Trash2 } from "lucide-react";
import { useNavigate } from "react-router";

import { consoleCanUninstallAddon } from "../../api/addonUninstall";
import type { CleanupItem } from "../../api/cleanup";
import {
  appUninstallSource,
  fsPathPresent,
  pkgInstalledInventory,
  type InstalledPkgArtifact,
  type InstalledTitle,
} from "../../api/ps5";
import { Button, Spinner } from "../../components";
import { useConfirm } from "../../components/ConfirmDialog";
import { hostOf, mgmtAddr, transferAddr } from "../../lib/addr";
import { parentDir } from "../../lib/cleanupModel";
import { reasonText, refusalText } from "../../lib/cleanupText";
import { formatBytes } from "../../lib/format";
import { heldDriveName } from "../../lib/heldSpace";
import { krakenGuard, krakenSnapshot } from "../../lib/krakenGuard";
import { isSmpMountSource } from "../../lib/mountPaths";
import { playFor, useTrackedPlay } from "../../lib/trackedPlay";
import { useOnChange } from "../../lib/useOnChange";
import { useTitleInfo } from "../../lib/useTitleInfo";
import { useTr } from "../../state/lang";
import { libraryForHost, useLibraryStore } from "../../state/library";
import {
  clearPartsRun,
  consolePartsDeps,
  runParts,
  stopPartsRun,
  usePartsRun,
  type PartJob,
  type PartResult,
  type PartsRunState,
  type Why,
} from "../../state/partsRun";
import { usePlayTimeStore } from "../../state/playTime";
import {
  notInstalledIds,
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
import { saveGames } from "../Saves/gameNames";
import { GameRowLink, useCollectionCopies } from "./InstalledGames";
import { bySize, consoleSizeSources, installedSize, type SizedTitle } from "./installedSizes";
import { MeasureFolder } from "./MeasureFolder";
import { gameJob, partId, partJob, updateAgain, whereToRemove, type GameRow, type PartsContext, type PreparedPart } from "./partJobs";

type Tr = ReturnType<typeof useTr>;

/** Games read at a time: the console answers one title's files in a moment, not a hundred's. */
const READERS = 2;

const PART_LABEL: Record<PartKind, [key: string, fallback: string]> = {
  game: ["library_row_kind_game", "Game"],
  update: ["queue_kind_update", "Update"],
  addons: ["game_hub_addons", "Add-ons"],
  saves: ["game_hub_saves", "Saves"],
  screenshots: ["screenshots", "Screenshots"],
  clips: ["videos", "Video clips"],
};
const partLabel = (tr: Tr, k: PartKind) => tr(PART_LABEL[k][0], undefined, PART_LABEL[k][1]);

/** "5.00 GiB", or "at least 5.00 GiB" when some of it could not be read. */
function sizeText(tr: Tr, part: Part | null): string {
  if (!part) return tr("cleanup_games_size_unknown", undefined, "Size not known");
  const size = formatBytes(part.bytes);
  return part.atLeast ? tr("installed_uninstall_size_at_least", { size }, "at least {size}") : size;
}

/** One game's own files as read. */
interface Read {
  parts: Parts;
  files: readonly InstalledPkgArtifact[];
  /** The folder it runs from, when nobody measured that yet. */
  unmeasured?: string;
}

async function readGame(host: string, t: InstalledTitle): Promise<Read> {
  const from = consoleSizeSources(host, libraryForHost(useLibraryStore.getState(), host).entries ?? []);
  const [files, folder] = await Promise.all([
    pkgInstalledInventory(transferAddr(host), t.titleId).catch(() => null),
    t.origin === "pkg" ? null : installedSize(t, from).catch(() => null),
  ]);
  const path = t.source.replace(/\/+$/, "");
  // A mounted image is no room taken where it is mounted: its image is what counts.
  const measurable =
    t.origin === "registered" && !t.imageBacked && path && !isSmpMountSource(path) && !path.startsWith("/mnt/ps5upload/");
  return {
    parts: programParts(t, folder, files),
    files: files ?? [],
    ...(measurable && !folder ? { unmeasured: path } : {}),
  };
}

/** Each game read one after another while this is on screen. A list read again (a game was removed)
 *  keeps what is known of the others. */
function useReads(host: string, titles: readonly InstalledTitle[]) {
  const [reads, setReads] = useState<ReadonlyMap<string, Read>>(() => new Map());
  const known = useRef({ host, ids: new Set<string>() });
  const put = useCallback((id: string, r: Read) => {
    known.current.ids.add(id);
    setReads((m) => new Map(m).set(id, r));
  }, []);
  const ids = titles.map((t) => t.titleId).join(",");
  useEffect(() => {
    if (known.current.host !== host) {
      known.current = { host, ids: new Set() };
      setReads(new Map());
    }
    const queue = titles.filter((t) => !known.current.ids.has(t.titleId));
    let live = true;
    const read = async () => {
      for (let t = queue.shift(); t && live; t = queue.shift()) {
        const id = t.titleId;
        const r = await readGame(host, t);
        if (live) put(id, r);
      }
    };
    for (let i = 0; i < READERS; i++) void read();
    return () => {
      live = false;
    };
    // By value: the same list read again must not start over.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, ids]);
  /** One game again: its folder was measured, or a part of it removed. */
  const again = useCallback(
    (t: InstalledTitle) =>
      void readGame(host, t).then((r) => {
        if (known.current.host === host) put(t.titleId, r);
      }),
    [host, put],
  );
  return { reads, again };
}

/** Every user's saves and captures; null until read. */
function useUserFiles(host: string, tick: number): UserFiles | null {
  const [files, setFiles] = useState<{ host: string; files: UserFiles } | null>(null);
  useEffect(() => {
    let live = true;
    void readUserFiles(mgmtAddr(host)).then((f) => live && setFiles({ host, files: f }));
    return () => {
      live = false;
    };
  }, [host, tick]);
  return files?.host === host ? files.files : null;
}

/** What can remove a part on this console: its helper's add-on uninstall, and Kraken Mount's titles. */
function useCans(host: string) {
  const [cans, setCans] = useState<{ host: string; addons: boolean | null; kraken: ReadonlySet<string> | null }>({
    host,
    addons: null,
    kraken: null,
  });
  useEffect(() => {
    let live = true;
    setCans({ host, addons: null, kraken: null });
    void consoleCanUninstallAddon(host).then((addons) => live && setCans((c) => ({ ...c, addons })));
    void krakenSnapshot(host).then(
      (k) => live && setCans((c) => ({ ...c, kraken: new Set((k?.title_ids ?? []).map((id) => id.toUpperCase())) })),
    );
    return () => {
      live = false;
    };
  }, [host]);
  return cans;
}

/**
 * The installed games by all the room each takes, largest first, and the saves and captures of games
 * that aren't installed: tick parts to remove them. Nothing is ticked beforehand, each part goes
 * through the call its own screen uses (state/partsRun.ts), and a part without one says where it can
 * be removed instead.
 */
export function GameSpace({
  host,
  titles,
  allKnown,
  scan,
  disabled,
  onChanged,
}: {
  host: string;
  /** Every installed title, system ones too. */
  titles: readonly InstalledTitle[];
  /** The list of titles is whole: only then can a game be called not installed. */
  allKnown: boolean;
  /** Clean up's finished scan; null while it runs. `cut`: there was more than its list holds. */
  scan: { id: number; items: readonly CleanupItem[]; cut?: boolean } | null;
  /** Clean up itself is removing something. */
  disabled: boolean;
  /** Something was removed: read the console again. */
  onChanged: () => void;
}) {
  const tr = useTr();
  const navigate = useNavigate();
  const { confirm, dialog } = useConfirm();
  const byHost = usePlayTimeStore((s) => s.byHost);
  const lastSeenByHost = usePlayTimeStore((s) => s.lastSeenByHost);
  const tracked = useTrackedPlay(host);
  const copies = useCollectionCopies();
  const games = useMemo(() => titles.filter((t) => !t.system), [titles]);
  const { reads, again } = useReads(host, games);
  const [tick, setTick] = useState(0);
  const userFiles = useUserFiles(host, tick);
  const cans = useCans(host);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [preparing, setPreparing] = useState(false);
  /** Parts the question found no way for: their page has to do it. */
  const [onPage, setOnPage] = useState<string[]>([]);
  const [names, setNames] = useState<ReadonlyMap<string, string>>(() => new Map());
  const run = usePartsRun();
  const mine = run.host === hostOf(host);
  /** The PS5 this list shows now; "" once it is gone. What comes back for another one is dropped. */
  const shown = useRef(host);
  useEffect(() => {
    shown.current = host;
    return () => {
      shown.current = "";
    };
  }, [host]);
  const ctx: PartsContext = { scan, canAddons: cans.addons, kraken: cans.kraken, userFiles };

  // A game removed just now keeps its name in the list of those that aren't installed.
  useEffect(() => {
    setNames((m) => new Map([...m, ...games.filter((t) => t.titleName).map((t): [string, string] => [t.titleId, t.titleName])]));
  }, [games]);

  // Another console's ticks mean nothing here.
  useOnChange(host, () => {
    setPicked(new Set());
    setOnPage([]);
  });
  // A result that was seen goes when the list does.
  useEffect(() => clearPartsRun, []);

  // Once per list read, not per row drawn: there can be thousands of captures.
  const users = useMemo(() => {
    const out = new Map<string, Parts>();
    if (!userFiles) return out;
    const shared = [...saveGames(games)];
    for (const t of games) {
      const own = t.titleId.toUpperCase();
      const saveIds = new Set([own, ...shared.filter(([, id]) => id === own).map(([folder]) => folder)]);
      out.set(t.titleId, userParts(t, saveIds, userFiles));
    }
    return out;
  }, [games, userFiles]);
  const rows = games
    .map((title): SizedTitle & { row: GameRow | null; unmeasured?: string } => {
      const read = reads.get(title.titleId);
      const parts = read && { ...read.parts, ...users.get(title.titleId) };
      const total = parts && totalOf(parts);
      return {
        title,
        row: read && parts ? { titleId: title.titleId, name: title.titleName || title.titleId, title, parts, files: read.files } : null,
        unmeasured: read?.unmeasured,
        size: parts ? total && { bytes: total.bytes, path: "" } : undefined,
        lastPlayedMs: playFor(tracked, { byHost, lastSeenByHost }, host, title.titleId).lastSeenMs || null,
      };
    })
    .sort(bySize);
  const gone = useMemo((): GameRow[] => {
    if (!userFiles || !allKnown) return [];
    return notInstalledIds(titles, userFiles)
      .map((titleId) => {
        const saveIds = new Set([titleId]);
        const own = userFiles.saves && { ...userFiles, saves: userFiles.saves.map((s) => ({ ...s, title_id: s.title_id.slice(0, 9) })) };
        const parts = userParts({ titleId, titleName: "" }, saveIds, own ?? userFiles);
        // A list that couldn't be read says nothing about this game.
        const known = Object.fromEntries(Object.entries(parts).filter(([, p]) => p)) as Parts;
        return { titleId, name: titleId, title: null, parts: known, files: [] };
      })
      .filter((r) => Object.keys(r.parts).length > 0)
      .sort((a, b) => partsSum(b.parts) - partsSum(a.parts));
  }, [userFiles, allKnown, titles]);

  const all = [...rows.flatMap((r) => (r.row ? [r.row] : [])), ...gone];
  /** The ticks that still stand for something that can be removed. */
  const ticked = all.flatMap((row) =>
    PART_ORDER.filter(
      (k) => row.parts[k] !== undefined && picked.has(partId(row.titleId, k)) && whereToRemove(row, k, ctx) === "tick",
    ).map((kind) => ({ row, kind })),
  );
  const freed: Part = {
    bytes: ticked.reduce((n, p) => n + (p.row.parts[p.kind]?.bytes ?? 0), 0),
    ...(ticked.some((p) => !p.row.parts[p.kind] || p.row.parts[p.kind]?.atLeast) ? { atLeast: true } : {}),
  };
  const busy = disabled || preparing || run.running;
  const toggle = (id: string) =>
    setPicked((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const deps = useMemo(() => consolePartsDeps(host), [host]);
  const start = async (jobs: PartJob[], retry = false) => {
    await runParts(host, jobs, deps, retry);
    // Another PS5 is shown by now, or this list was closed: nothing of it is read again here.
    if (shown.current === host) {
      const st = usePartsRun.getState();
      const done = jobs.filter((j) => st.results[j.id]?.state === "done");
      setPicked((s) => new Set([...s].filter((id) => !done.some((j) => j.id === id))));
      // Each game touched is read again, also where a part stayed.
      for (const id of new Set(jobs.map((j) => j.titleId))) {
        const t = games.find((g) => g.titleId === id);
        if (t) again(t);
      }
      setTick((n) => n + 1);
    }
    // Clean up reads the PS5 again, also when this list was closed meanwhile; a read asked for
    // another PS5 than the one it shows is dropped there.
    onChanged();
  };

  /** What the ticked game itself needs asked first: what it runs from. */
  const prepareGame = async (row: GameRow): Promise<PreparedPart | null> => {
    const [source, keeps] = await Promise.all([
      row.title?.origin === "registered" ? appUninstallSource(transferAddr(host), row.titleId) : null,
      krakenGuard(host),
    ]);
    return gameJob(row, source, keeps);
  };
  const named = (row: GameRow): GameRow => ({ ...row, name: names.get(row.titleId) ?? row.name });

  const remove = async () => {
    setPreparing(true);
    setOnPage([]);
    const ready: PreparedPart[] = [];
    const page: string[] = [];
    try {
      for (const p of ticked) {
        const row = named(p.row);
        if (p.kind === "game") {
          const g = await prepareGame(row);
          if (g) ready.push(g);
          else page.push(row.name);
        } else if (p.kind !== "saves") {
          const job = partJob(row, p.kind, ctx);
          if (job) ready.push({ job });
        }
      }
    } finally {
      setPreparing(false);
    }
    if (shown.current !== host) return;
    setOnPage(page);
    if (ready.length === 0) return;
    const jobs = ready.map((r) => r.job);
    const has = (id: string, k: PartKind) => jobs.some((j) => j.titleId === id && j.kind === k);
    const lines = [
      tr("cw_cleanup_confirm_body", undefined, "Deleted files can't be recovered."),
      jobs.some((j) => j.kind === "update" && !has(j.titleId, "game"))
        ? tr(
            "cw_cleanup_downgrade_body",
            undefined,
            "These games go back to their base version. Online play may ask for the update again. Saves stay, but a save made with the newer version may not load on the older one. You can install the update again later.",
          )
        : "",
      ...jobs
        .filter((j) => j.kind === "game" && j.action.do === "uninstall" && !j.action.deleteSource && copies && !copies.has(j.titleId.toUpperCase()))
        .map((j) => `${j.name}: ${tr("cleanup_games_no_copy", undefined, "You have no copy to install again")}`),
      jobs.some((j) => j.kind === "game" && takesMore(ticked.find((p) => p.row.titleId === j.titleId)?.row, has))
        ? takesLine(tr)
        : "",
      jobs.some((j) => j.kind === "game") ? stayLine(tr) : "",
    ];
    const total = jobs.reduce((n, j) => n + j.bytes, 0);
    const ok = await confirm({
      title: tr("cw_cleanup_confirm_title_v2", { count: jobs.length }, "Remove from the PS5? Items: {count}"),
      message: lines.filter(Boolean).join("\n\n"),
      details: ready.flatMap(({ job, path }) => [
        `${job.name} · ${partLabel(tr, job.kind)}: ${job.bytes > 0 ? formatBytes(job.bytes) : sizeText(tr, null)}`,
        ...(path?.goes ? [path.goes] : []),
        ...(path?.stays ? [tr("installed_uninstall_keep_detail", { path: path.stays }, "Keep {path}")] : []),
      ]),
      confirmLabel: tr("cw_cleanup_remove_size", { size: formatBytes(total) }, "Remove {size}"),
      destructive: true,
    });
    // Asked about one PS5, answered while another is shown: nothing is removed.
    if (ok && shown.current === host) await start(jobs);
  };

  /** "Try again" of one part: only what is left of it, and only what was confirmed. */
  const retry = async (job: PartJob) => {
    let next: PartJob | null = job;
    const end = (r: PartResult) => {
      if (shown.current === host) usePartsRun.setState((s) => ({ results: { ...s.results, [job.id]: r } }));
    };
    if (job.action.do === "update") {
      next = scan && updateAgain(job, scan);
      if (scan && !next) {
        // No longer an update that can be removed here. Gone only when a whole scan has none of its
        // files: after its game went, an update that stayed is listed under another heading.
        const was = new Set(job.action.items.map((i) => i.path));
        if (scan.items.some((i) => was.has(i.path))) return end({ state: "failed", why: { why: "listed" } });
        if (scan.cut) return end({ state: "failed", why: { why: "unverified" } });
      }
    }
    if (job.action.do === "uninstall") {
      const row = rows.find((r) => r.row?.titleId === job.titleId)?.row;
      if (row) {
        const g = await prepareGame(row);
        const same =
          g?.job.action.do === "uninstall" && (g.job.action.deleteSource ?? "") === (job.action.deleteSource ?? "");
        // Something else there now than was confirmed: its page.
        if (!same) return end({ state: "failed", why: { why: "open_page" } });
      } else {
        // Out of the PS5's list of games, which is not the same as gone: its package can outlive
        // the title (#1416). The PS5 is asked; "Done" only when no package of the game is left.
        const left = await gamePackageLeft(host, job.titleId);
        if (left === null) return end({ state: "failed", why: { why: "unverified" } });
        if (!left) {
          // The folder or image the question named has to be gone as well: an uninstall the PS5
          // had not finished leaves it where it is.
          const source = job.action.deleteSource;
          // The read that says when it could not look: a "no" here ends as Done.
          const there = source ? await fsPathPresent(transferAddr(host), source).catch(() => null) : false;
          if (there === null) return end({ state: "failed", why: { why: "unverified" } });
          if (there && source) {
            const reason = tr("installed_uninstall_not_finished", undefined, "the PS5 still lists the game");
            return end({ state: "failed", why: { why: "source_kept", path: source, reason } });
          }
          next = null;
        }
      }
    }
    if (!next) return end({ state: "done" });
    if (shown.current !== host) return;
    await start([next], true);
  };

  const partsLine = (row: GameRow, extra?: React.ReactNode) => (
    <div className="pb-3 ps-1 sm:ps-12">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--color-muted)]">
        {PART_ORDER.map((kind) => {
          const part = row.parts[kind];
          if (part === undefined) return null;
          const where = whereToRemove(row, kind, ctx);
          const id = partId(row.titleId, kind);
          const label = (
            <span className="tabular-nums">
              {partLabel(tr, kind)} <span className="text-[var(--color-text)]">{sizeText(tr, part)}</span>
              {where === "page" && ` (${tr("cleanup_parts_on_page", undefined, "remove it on its page")})`}
              {where === "ps5" && ` (${tr("cleanup_parts_on_ps5", undefined, "remove it on the PS5, in Settings › Storage")})`}
            </span>
          );
          return where === "tick" ? (
            <label
              key={kind}
              data-part={kind}
              className="flex min-h-9 cursor-pointer items-center gap-2 [@media(pointer:coarse)]:min-h-11"
            >
              <input
                type="checkbox"
                className="checkbox h-5 w-5 shrink-0"
                checked={picked.has(id)}
                disabled={busy}
                onChange={() => toggle(id)}
                aria-label={`${row.name}: ${partLabel(tr, kind)}`}
              />
              {label}
            </label>
          ) : (
            <span key={kind} data-part={kind}>
              {label}
            </span>
          );
        })}
        {extra}
      </div>
      {picked.has(partId(row.titleId, "game")) && takesMore(row, (id, k) => picked.has(partId(id, k))) && (
        <p className="mt-1 text-xs text-[var(--color-muted)]" data-testid="parts-takes">
          {takesLine(tr)}
        </p>
      )}
      {picked.has(partId(row.titleId, "game")) && (row.parts.saves || row.parts.screenshots || row.parts.clips) && (
        <p className="mt-1 text-xs text-[var(--color-muted)]" data-testid="parts-stay">
          {stayLine(tr)}
        </p>
      )}
    </div>
  );

  const reading = reads.size < games.length;
  return (
    <div data-testid="installed-games">
      {dialog}
      {reading && (
        <p className="mb-2 flex items-center gap-2 text-xs text-[var(--color-muted)]" role="status">
          <Spinner size={12} />
          <span className="tabular-nums">
            {tr("cleanup_games_reading", { done: reads.size, total: games.length }, "Reading sizes: {done} of {total}")}
          </span>
        </p>
      )}
      {all.some((r) => r.parts.saves) && (
        <p className="mb-2 text-xs text-[var(--color-muted)]" data-testid="saves-where">
          {tr(
            "cleanup_parts_saves_where",
            undefined,
            "The app doesn't delete saves from the PS5. You can do that on the PS5, in Settings › Saved Data and Game/App Settings.",
          )}
        </p>
      )}
      <ul className="max-h-[50vh] divide-y divide-[var(--color-border)] overflow-y-auto">
        {rows.map(({ title: t, row, size, unmeasured, lastPlayedMs }) => (
          <li key={t.titleId} data-testid="installed-game-row">
            <GameRowLink
              host={host}
              title={t}
              lastPlayedMs={lastPlayedMs}
              noCopy={t.origin === "pkg" && !!copies && !copies.has(t.titleId.toUpperCase())}
              size={
                row &&
                (size ? (
                  sizeText(tr, totalOf(row.parts))
                ) : (
                  <span className="text-xs text-[var(--color-muted)]">{sizeText(tr, null)}</span>
                ))
              }
            />
            {row &&
              partsLine(
                row,
                unmeasured && (
                  <MeasureFolder
                    addr={transferAddr(host)}
                    path={unmeasured}
                    name={t.titleName || t.titleId}
                    onKnown={() => again(t)}
                  />
                ),
              )}
          </li>
        ))}
        {gone.length > 0 && (
          <li className="px-1 pb-1 pt-4" data-testid="not-installed">
            <h3 className="text-sm font-semibold text-[var(--color-text)]">
              {tr("cleanup_parts_gone_title", undefined, "Saves and captures of games that aren't installed")}
            </h3>
            <p className="text-xs text-[var(--color-muted)]">
              {tr("cleanup_parts_gone_hint", undefined, "Keep them if you may play the game again.")}
            </p>
          </li>
        )}
        {gone.map((row) => (
          <li key={row.titleId} data-testid="not-installed-row">
            <NotInstalledLink host={host} row={named(row)} onName={(n) => setNames((m) => new Map(m).set(row.titleId, n))} />
            {partsLine(row)}
          </li>
        ))}
      </ul>
      <div className="mt-2 flex flex-wrap items-center gap-3 border-t border-[var(--color-border)] pt-3">
        <span className="min-w-0 flex-1 basis-[9rem] text-sm tabular-nums" data-testid="parts-selected" aria-live="polite">
          {ticked.length === 0
            ? tr("cw_cleanup_selected_none", undefined, "Nothing selected")
            : tr("cw_cleanup_selected", { count: ticked.length, where: sizeText(tr, freed) }, "Selected {count}: {where}")}
        </span>
        {ticked.length > 0 && (
          <Button
            variant="danger"
            size="sm"
            leftIcon={preparing ? <Spinner size={12} /> : <Trash2 size={14} />}
            disabled={busy}
            onClick={() => void remove()}
            data-testid="parts-remove"
          >
            {tr("cw_cleanup_remove_size", { size: formatBytes(freed.bytes) }, "Remove {size}")}
          </Button>
        )}
      </div>
      {onPage.map((name) => (
        <p key={name} role="alert" className="mt-2 text-xs text-[var(--color-warn)]">
          {name}: {tr("cleanup_parts_open_page", undefined, "Its files can't be removed from this list. Open the game's page to uninstall it.")}
        </p>
      ))}
      {mine && run.jobs.length > 0 && (
        <PartResults
          run={run}
          canRetry={(j) => !busy && (j.action.do !== "update" || !!scan)}
          onRetry={(j) => void retry(j)}
          onFiles={(path) => navigate(`/files?path=${encodeURIComponent(parentDir(path))}`)}
        />
      )}
    </div>
  );
}

const partsSum = (p: Parts) => Object.values(p).reduce((n, x) => n + (x?.bytes ?? 0), 0);

/** Whether the game's own package is still on the PS5; null when that could not be read. */
async function gamePackageLeft(host: string, titleId: string): Promise<boolean | null> {
  try {
    return (await pkgInstalledInventory(transferAddr(host), titleId)).some((f) => f.kind === "base");
  } catch {
    return null;
  }
}

/** The game is ticked and has an update or add-ons that are not: the uninstall takes them along. */
function takesMore(row: GameRow | undefined, ticked: (titleId: string, kind: PartKind) => boolean): boolean {
  if (!row) return false;
  return (["update", "addons"] as const).some((k) => row.parts[k] !== undefined && !ticked(row.titleId, k));
}

function takesLine(tr: Tr): string {
  return tr("cleanup_parts_game_takes", undefined, "Uninstalling a game also removes its update, and may remove its add-ons.");
}

function stayLine(tr: Tr): string {
  return tr("cleanup_parts_stay", undefined, "The game's saves stay on the PS5. Its screenshots and clips stay too unless you tick them.");
}

/** A game that isn't installed: by its name when that is known, else its title ID. */
function NotInstalledLink({ host, row, onName }: { host: string; row: GameRow; onName: (name: string) => void }) {
  const tr = useTr();
  const online = useTitleInfo(row.titleId)?.title?.trim() || "";
  const title = online || (row.name === row.titleId ? "" : row.name);
  useEffect(() => {
    if (title) onName(title);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [title]);
  const known = Object.values(row.parts).some((p) => p?.atLeast);
  return (
    <GameRowLink
      host={host}
      title={{ titleId: row.titleId, titleName: title }}
      size={sizeText(tr, { bytes: partsSum(row.parts), ...(known ? { atLeast: true } : {}) })}
    />
  );
}

export function whyText(tr: Tr, w: Why): string {
  switch (w.why) {
    case "busy":
      return tr("cw_cleanup_err_busy", undefined, "An install, transfer or another clean-up is running on this PS5. Try again when it is done.");
    case "game_running":
      return tr("cw_cleanup_reason_game_running", undefined, "the game is running");
    case "running_unknown":
      return tr("cleanup_parts_running_unknown", undefined, "couldn't check whether the game is running");
    case "still_present":
      return tr("cleanup_plan_detail_still_present", undefined, "The PS5 accepted the uninstall but the game is still there. A large game can take a few minutes.");
    case "unverified":
      return tr("cleanup_parts_unverified", undefined, "the PS5 accepted it, but the app couldn't check that it is gone");
    case "open_page":
      return tr("cleanup_parts_open_page", undefined, "Its files can't be removed from this list. Open the game's page to uninstall it.");
    case "listed":
      return tr("cleanup_parts_listed", undefined, "it is still on the PS5, and the list above now has it under another heading. Remove it there.");
    case "cleanup":
      return refusalText(tr, w.reason) ?? reasonText(tr, w.reason, w.code);
    case "addon":
      return tr("game_addon_uninstall_failed", { name: w.name, reason: w.reason }, "Couldn't delete {name} from the PS5: {reason}");
    case "source_kept":
      return tr("cleanup_parts_source_kept", { path: w.path, reason: w.reason }, "uninstalled, but {path} is still there ({reason}). Delete it in Files.");
    case "some_left":
      return tr("cleanup_parts_some_left", { left: w.left, total: w.total, reason: w.reason }, "{left} of {total} files are still there: {reason}");
    case "error":
      return w.text;
  }
}

/** What became of each part, and the drives' free space read again. */
function PartResults({
  run,
  canRetry,
  onRetry,
  onFiles,
}: {
  run: PartsRunState;
  canRetry: (j: PartJob) => boolean;
  onRetry: (j: PartJob) => void;
  onFiles: (path: string) => void;
}) {
  const tr = useTr();
  const drives = (run.after ?? []).flatMap((a) => {
    const b = run.before?.find((v) => v.path === a.path);
    const path = a.path === "/data" ? "internal" : a.path;
    if (!b || a.is_placeholder || !/^(internal|\/mnt\/(ext|usb)\d+)$/.test(path)) return [];
    return b.free_bytes === a.free_bytes && path !== "internal" ? [] : [{ path, before: b.free_bytes, after: a.free_bytes }];
  });
  return (
    <section className="mt-3 border-t border-[var(--color-border)] pt-3 text-xs" data-testid="parts-results">
      {run.running && (
        <Button variant="ghost" size="sm" leftIcon={<Square size={10} />} onClick={stopPartsRun} disabled={run.stopRequested}>
          {tr("cleanup_plan_stop", undefined, "Stop after this step")}
        </Button>
      )}
      <ul className="space-y-2">
        {run.jobs.map((j) => {
          const r = run.results[j.id];
          const failed = r?.state === "failed" ? r.why : null;
          return (
            <li key={j.id} data-testid="part-result" data-state={r?.state} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="min-w-0 flex-1 basis-[12rem] break-words">
                <span className="font-medium text-[var(--color-text)]">
                  {j.name} · {partLabel(tr, j.kind)}
                </span>{" "}
                {failed ? (
                  <span role="alert" className="text-[var(--color-bad)]">
                    {tr("cw_cleanup_result_failed", undefined, "Not removed:")} {whyText(tr, failed)}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-[var(--color-muted)]">
                    {r?.state === "running" && <Spinner size={12} />}
                    {r?.state === "done"
                      ? tr("cleanup_plan_state_done", undefined, "Done")
                      : r?.state === "running"
                        ? tr("cleanup_plan_state_running", undefined, "Working…")
                        : r?.state === "stopped"
                          ? tr("cleanup_plan_state_stopped", undefined, "Not run")
                          : tr("cleanup_plan_state_waiting", undefined, "Waiting")}
                  </span>
                )}
              </span>
              {failed?.why === "source_kept" ? (
                <Button variant="secondary" size="sm" leftIcon={<FolderOpen size={12} />} onClick={() => onFiles(failed.path)}>
                  {tr("cw_cleanup_show_in_files", undefined, "Show in Files")}
                </Button>
              ) : (
                failed &&
                failed.why !== "open_page" &&
                failed.why !== "listed" && (
                  <Button variant="secondary" size="sm" leftIcon={<RotateCw size={12} />} disabled={!canRetry(j)} onClick={() => onRetry(j)}>
                    {tr("games_retry", undefined, "Try again")}
                  </Button>
                )
              )}
            </li>
          );
        })}
      </ul>
      {drives.map((d) => (
        <p key={d.path} className="mt-2 text-[var(--color-muted)]" data-testid="parts-free">
          {tr(
            "cleanup_parts_free",
            { drive: heldDriveName(tr, d.path), before: formatBytes(d.before), after: formatBytes(d.after) },
            "Free on {drive}: {before} → {after}. It can take a minute to show.",
          )}
        </p>
      ))}
    </section>
  );
}
